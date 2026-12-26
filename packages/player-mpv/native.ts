import { playbackError } from '../core/playbackErrors';
import koffi from 'koffi';
import type { AudioDevice, AudioPath } from '../core/contracts';
import { libmpvCandidates, libmpvMissing } from './libraries';

// All FFI calls run in the dedicated player process. No audio samples enter JS.
// Uses libmpv's public client API, not an mpv executable or a browser audio element.
const MpvEvent = koffi.struct('squiggly_mpv_event', {
  event_id: 'int', error: 'int', reply_userdata: 'uint64_t', data: 'void *',
});
const EndFile = koffi.struct('squiggly_mpv_end_file', {
  // This prefix is also safe on client API 1.107, before playlist fields existed.
  reason: 'int', error: 'int',
});
// Client API 1.108 (mpv 0.33, the same version as stop keep-playlist) added the id of the
// playlist entry that ended.
const EndFileEntry = koffi.struct('squiggly_mpv_end_file_entry', {
  reason: 'int', error: 'int', playlist_entry_id: 'int64_t',
});
// MPV_ERROR_AO_INIT_FAILED: the audio output wouldn't open (a device unplugged, or in a bad state).
const AO_INIT_FAILED = -14;

export class NativePlayer {
  readonly clientApiVersion: string | null;
  readonly supportsStopKeepPlaylist: boolean;
  private library;
  private handle: unknown;
  private create;
  private initialize;
  private option;
  private setProperty;
  private getProperty;
  private free;
  private commandNative;
  private waitEvent;
  private destroy;

  constructor(libraryPath?: string, logFile?: string) {
    const candidates = libmpvCandidates(libraryPath);
    let library: ReturnType<typeof koffi.load> | undefined;
    for (const candidate of candidates) {
      try { library = koffi.load(candidate); break; } catch { /* Try the next platform path. */ }
    }
    if (!library) throw new Error(libmpvMissing(libraryPath));
    this.library = library;
    this.clientApiVersion = null;
    this.supportsStopKeepPlaylist = false;
    try {
      const version = BigInt(library.func('unsigned long mpv_client_api_version(void)')());
      const major = version >> 16n;
      const minor = version & 0xffffn;
      this.clientApiVersion = `${major}.${minor}`;
      // The stop keep-playlist flag was added with client API 1.108 (mpv 0.33).
      this.supportsStopKeepPlaylist = major > 1n || (major === 1n && minor >= 108n);
    } catch { /* Unknown runtimes use the compatible legacy stop path. */ }
    this.create = library.func('void *mpv_create(void)');
    this.initialize = library.func('int mpv_initialize(void *ctx)');
    this.option = library.func('int mpv_set_option_string(void *ctx, const char *name, const char *value)');
    this.setProperty = library.func('int mpv_set_property_string(void *ctx, const char *name, const char *value)');
    this.getProperty = library.func('void *mpv_get_property_string(void *ctx, const char *name)');
    this.free = library.func('void mpv_free(void *data)');
    this.commandNative = library.func('int mpv_command(void *ctx, const char **args)');
    this.waitEvent = library.func('void *mpv_wait_event(void *ctx, double timeout)');
    this.destroy = library.func('void mpv_terminate_destroy(void *ctx)');
    this.handle = this.create();
    if (!this.handle) throw new Error('libmpv could not create a player.');
    try {
      // Ignore user mpv configuration so no hidden DSP or scripts change the path.
      // access-references=no: a local file, a kept song included, is trusted, so a playlist, EDL, or
      // cue sheet inside one could open any other file on this computer. Songs never need to.
      // Gapless: 'weak' keeps the output open from one song to the next while their formats
      // match (an album, usually), and reopens it in the new format when they don't. ('yes'
      // would hold the first song's format and resample the rest.) prefetch-playlist opens the
      // next song's stream before this one ends, so a network fetch doesn't open a gap. The host
      // turns it off while a station is queued (host.ts, followPrefetch).
      // Stream URLs carry the Subsonic token, and mpv leaves tls-verify off by default, so HTTPS
      // certificates are checked (FFmpeg uses the system's CAs: Schannel on Windows, GnuTLS or
      // OpenSSL trust on Linux). access-references=no also keeps a playlist or reference inside a
      // stream from sending mpv to other URLs or paths.
      const options: Record<string, string> = {
        config: 'no', 'load-scripts': 'no', 'access-references': 'no', terminal: 'no', video: 'no',
        idle: 'yes', 'keep-open': 'no', 'gapless-audio': 'weak', 'prefetch-playlist': 'yes',
        replaygain: 'no', volume: '100', 'volume-max': '100',
        'audio-display': 'no', 'tls-verify': 'yes',
        // An MP3 without a seek index (one Navidrome converted, through the stream relay) is
        // sought by its bitrate, one request, rather than read through to the position.
        'demuxer-lavf-o': 'fflags=+fastseek',
        // mpv defaults to a 150 MiB forward + 50 MiB backward demuxer cache sized for video.
        // Audio-only playback (with streamRelay already caching whole songs on local disk) needs
        // only a fraction of that: 16 MiB + 4 MiB still holds ~2 min of lossless FLAC in RAM.
        'demuxer-max-bytes': '16MiB',
        'demuxer-max-back-bytes': '4MiB',
      };
      for (const [name, value] of Object.entries(options)) {
        if (this.option(this.handle, name, value) < 0) throw new Error(`libmpv rejected required option: ${name}`);
      }
      // Diagnostics builds only (main's remote.mpvLog): libmpv's own verbose log, written from its
      // own thread, so it still shows what libmpv was doing if a call into it never returns.
      // Optional: a refused path costs only the log.
      if (logFile) this.option(this.handle, 'log-file', logFile);
      // No youtube-dl lookups for URLs. The option exists only in builds with Lua, so a build
      // without it (the Windows one) rejects the name and has no ytdl hook to turn off.
      this.option(this.handle, 'ytdl', 'no');
      // Only the packaged smoke checks (scripts/smoke-runtime.mjs, packaged-smoke.mjs) request a
      // null output. Never used as an app fallback.
      if (process.env.SQUIGGLY_TEST_NULL_AUDIO === '1') {
        this.option(this.handle, 'ao', 'null');
        // The null output otherwise simulates a large device buffer.
        this.option(this.handle, 'ao-null-buffer', '0.01');
      }
      if (this.initialize(this.handle) < 0) throw new Error('libmpv initialization failed. Check audio-device availability.');
    } catch (error) { this.close(); throw error; }
  }

  property(name: string): string | null {
    const pointer = this.getProperty(this.handle, name);
    if (!pointer) return null;
    try { return koffi.decode(pointer, 'char', -1) as string; }
    finally { this.free(pointer); }
  }
  number(name: string): number | null {
    const value = this.property(name);
    if (value === null || value.trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  set(name: string, value: string) {
    if (this.setProperty(this.handle, name, value) < 0) throw new Error(`Audio engine rejected ${name}.`);
  }
  command(...args: string[]) {
    if (this.commandNative(this.handle, [...args, null]) < 0) throw new Error(`Audio engine rejected ${args[0]}.`);
  }
  // The entry just told to play, by mpv's playlist entry id, until it starts. A song mpv was still
  // trying may fail after that; it says nothing of this one. (None before client API 1.108.)
  private awaiting: number | null = null;
  expect(index: number | null) {
    this.awaiting = index === null || !this.supportsStopKeepPlaylist ? null : this.number(`playlist/${index}/id`);
  }
  // starts: entries mpv began loading (start-file). seeks: seeks mpv carried out, the host's own
  // and loop-file's, which goes back to the start of a repeating song by seeking. outputFailed:
  // the entries that ended because the audio output wouldn't open, by mpv's playlist entry id
  // (null before client API 1.108).
  drainEvents(): { error: string | null; shutdown: boolean; starts: number; seeks: number; outputFailed: { entry: number | null }[]; more: boolean } {
    let error: string | null = null;
    let starts = 0, seeks = 0, more = true;
    const outputFailed: { entry: number | null }[] = [];
    // Limit work per tick even if a backend floods its event queue.
    for (let i = 0; i < 100; i++) {
      const pointer = this.waitEvent(this.handle, 0);
      if (!pointer) { more = false; break; }
      const event = koffi.decode(pointer, MpvEvent) as { event_id: number; data: unknown };
      if (event.event_id === 0) { more = false; break; }
      if (event.event_id === 1) return { error, shutdown: true, starts, seeks, outputFailed, more };
      if (event.event_id === 6) {
        starts++;
        if (this.awaiting !== null && event.data && Number(koffi.decode(event.data, 'int64_t')) === this.awaiting) this.awaiting = null;
      }
      // The queue overflowed, so its start may be among the events lost.
      if (event.event_id === 24) this.awaiting = null;
      if (event.event_id === 20) seeks++;
      if (event.event_id === 7 && event.data) {
        const end = koffi.decode(event.data, this.supportsStopKeepPlaylist ? EndFileEntry : EndFile) as { reason: number; error: number; playlist_entry_id?: number | bigint };
        if (this.awaiting !== null) {
          if (Number(end.playlist_entry_id) !== this.awaiting) continue;
          this.awaiting = null;
        }
        if (end.reason === 4) error = playbackError(end.error);
        if (end.reason === 4 && end.error === AO_INIT_FAILED) {
          outputFailed.push({ entry: end.playlist_entry_id === undefined ? null : Number(end.playlist_entry_id) });
        }
      }
    }
    return { error, shutdown: false, starts, seeks, outputFailed, more };
  }
  devices(): AudioDevice[] {
    const count = Math.min(this.number('audio-device-list/count') ?? 0, 128);
    const devices: AudioDevice[] = [];
    for (let i = 0; i < count; i++) {
      const name = this.property(`audio-device-list/${i}/name`);
      if (name) devices.push({ name, description: this.property(`audio-device-list/${i}/description`) ?? name });
    }
    return devices;
  }
  audio(): AudioPath {
    return {
      codec: this.property('audio-codec-name'),
      decoderRate: this.number('audio-params/samplerate'),
      decoderFormat: this.property('audio-params/format'),
      decoderChannels: this.property('audio-params/hr-channels'),
      outputRate: this.number('audio-out-params/samplerate'),
      outputFormat: this.property('audio-out-params/format'),
      outputChannels: this.property('audio-out-params/hr-channels'),
      outputBackend: this.property('current-ao'),
      requestedDevice: this.property('audio-device') ?? 'auto',
      replayGain: this.property('options/replaygain'),
      exclusiveRequested: ({ yes: true, no: false } as Record<string, boolean>)[this.property('options/audio-exclusive') ?? ''] ?? null,
      filters: this.property('af'),
      bufferSeconds: this.number('demuxer-cache-duration'),
      streamBytesPerSecond: this.number('cache-speed'),
      buffering: this.property('paused-for-cache') === 'yes',
      // The sound server's view of the sink. The main process asks the server and fills it in.
      sink: null,
    };
  }
  close() {
    if (this.handle) { this.destroy(this.handle); this.handle = null; }
    // The dedicated process owns the library for its lifetime. Avoid dlclose while
    // native backend thread-local destructors may still reference library code.
    void this.library;
  }
}
