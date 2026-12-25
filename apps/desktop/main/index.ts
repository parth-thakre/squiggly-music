/// <reference types="electron-vite/node" />
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell, Tray } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { rm, stat, statfs, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Effect, Either, Schema } from 'effect';
import iconPath from './assets/icon.png?asset';
import { emptyPlayer, emptyDiagnostics, listedDevice, ONLINE } from '../../../packages/core/contracts';
import { LAUNCH_WAIT, OUT_OF_REACH, PROBE_TIMEOUT, Reach, type ProbeOutcome } from '../../../packages/core/reach';
import { PlayReports, type SendOutcome } from '../../../packages/core/plays';
import { reducedKbps } from '../../../packages/core/streamQuality';
import { KEPT_MESSAGES, keyOf, MB } from '../../../packages/core/kept';
import { CommandSchema, ConnectionSchema, IdSchema, LibraryRequestSchemas, PlayTracksSchema, SaveM3uSchema } from '../../../packages/core/validation';
import {
  defaultSettings, QUEUE_LIMIT, QueueAddSchema, QueueJumpSchema, QueueMoveSchema, QueueRemoveSchema, RadioSeedSchema,
  SettingsFileSchema, SettingsPatchSchema, WindowStateSchema,
} from '../../../packages/core/desktopValidation';
import { defaultPlayModes, OpenPathsSchema, PlayModesSchema, PlaysFileSchema } from '../../../packages/core/desktopValidation';
import { buildM3u, m3uFileName } from '../../../packages/core/m3u';
import { stationIdOf } from '../../../packages/core/stations';
import { NOT_STORED, storedKey } from '../../../packages/core/stored';
import type { AppSnapshot, Connection, Lyrics, PlayReported, Result, PlayerCommand, PlayerSnapshot, SavedQueue, Settings, SystemMediaState, Track } from '../../../packages/core/contracts';
import type { HostMessage, HostRequest, PlayableTrack } from '../../../packages/player-mpv/protocol';
import { Metrics } from '../../../packages/core/metrics';
import { SubsonicClient, isLibraryMethod, libraryCall, libraryMethods, libraryTracks, reachOf, resolveServerAddress, ServerError, Unreachable, type LibraryMethod } from '../../../packages/adapter-opensubsonic/client';
import { JsonStore } from './store';
import { PlayTracker, type PlayEvent } from './plays';
import { QueueSync } from './queueSync';
import { SavedQueueCopy } from './savedQueue';
import { Radio } from './radio';
import { readSink, SinkWatch } from './sinks';
import { startMpris, type MediaSession } from './mpris';
import { Account } from './account';
import { initialUpdateState, Updates } from './updates';
import { AUDIO_EXTENSIONS, checkAudioPaths, isLocalCover, readLocalCover } from './localFiles';
import { localLocation, openLocalFiles, withLocalPaths } from './localPaths';
import { withAdds } from './restoreQueue';
import { configDirectory } from './config';
import { artistPicture, artistPictureFiles } from './artistPictures';
import { startConfigFolder } from './configBridge';
import { extensionScheme, startExtensions } from './extensions/electron';
import { KeptStore } from './keptStore';
import { LyricsCache } from './lyricsCache';
import { CoverCache } from './coverCache';
import { AnswerStore } from './answerStore';
import { paintFrame, roundCorners, windowRect } from './windowFrame';
import { choosePlayable, KeepManager, pickLocation } from './keepManager';
import { startKept } from './keptBridge';
import { remote } from './remoteDiagnostics';
import { startStreamRelay, type StreamRelay } from './streamRelay';

// Betas with remote diagnostics compiled in (remoteDiagnostics.ts); otherwise does nothing.
remote.installEarly();

// Native Wayland where the session offers it (Fedora's default), XWayland otherwise. Must precede ready.
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
// Skip Chromium's idle spare renderer process (~40–60 MB) and multi-document BFCache (unused by
// this SPA). On Windows, also disable CalculateNativeWinOcclusion so Alt+Tab previews stay live.
const disabledFeatures = ['SpareRendererForSitePerProcess', 'BackForwardCache'];
if (process.platform === 'win32') disabledFeatures.push('CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));
// Windows names the app in the media flyout and notifications by finding a Start menu shortcut
// with this id (appId in electron-builder.yml; the installer's shortcuts carry it). Without one it
// says "Unknown app". Set before Chromium creates its windows, which take the id they start with.
const APP_ID = 'dev.squiggly.music';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
// The portable exe has no installer, so it adds that shortcut itself, once, unless one exists.
function ensurePortableShortcut() {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE;
  if (process.platform !== 'win32' || !exe) return;
  const link = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Squiggly Music.lnk');
  try {
    // An installed copy's shortcut, or one for a portable exe that still exists, already names the app.
    const existing = existsSync(link) ? shell.readShortcutLink(link) : null;
    if (existing?.appUserModelId === APP_ID && existsSync(existing.target)) return;
    shell.writeShortcutLink(link, existing ? 'replace' : 'create', { target: exe, appUserModelId: APP_ID, icon: exe, iconIndex: 0, description: 'Squiggly Music' });
  } catch { metrics.record('shell.shortcut-unavailable', 0, true); }
}
// One instance owns the audio host, tray, and media keys. Launching again shows the existing window.
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

const directory = dirname(fileURLToPath(import.meta.url));
const started = performance.now();
const metrics = new Metrics();
const loop = monitorEventLoopDelay({ resolution: 20 });
const state: AppSnapshot = {
  player: emptyPlayer(), diagnostics: emptyDiagnostics(), update: initialUpdateState(),
  server: { connected: false, name: null, sessionId: null, account: null, saved: null, canRemember: false, reconnecting: false, reconnectError: null, reach: ONLINE, queuedPlays: 0 },
};
const windows: { main: BrowserWindow | null; mini: BrowserWindow | null } = { main: null, mini: null };
let tray: Tray | null = null;
let media: MediaSession | null = null;
let host: ChildProcess | null = null;
const retiredHosts = new WeakSet<ChildProcess>();
const unresponsiveHosts = new WeakSet<ChildProcess>();
// Hosts given a station: its address goes to libmpv as the server lists it, so their libmpv log
// may hold a key, and none of it is sent (remote.hostStuck). Songs reach libmpv through the relay.
const stationHosts = new WeakSet<ChildProcess>();
const terminations = new WeakMap<ChildProcess, Promise<void>>();
const unresponsiveError = 'Audio engine is not responding. Restart the engine.';
// A ready host polls mpv four times a second and sends a snapshot each time (host.ts), so one
// that's said nothing for this long is stuck inside a libmpv call, which no command can reach. On
// Windows libmpv once stopped answering just after a skip and never came back, and the music
// stopped until the app was restarted. Now the host is replaced and the queue put back (recoverHost).
const HOST_SILENT_MS = 6000;
// Automatic replacements allowed in RECOVERY_WINDOW_MS. A song that stalls libmpv every time it
// opens would otherwise restart the engine forever; past this, the error asks for a restart.
const MAX_RECOVERIES = 2;
const RECOVERY_WINDOW_MS = 10 * 60_000;
const recoveries: number[] = [];
// When the current host last sent anything (performance.now()).
let heardAt = 0;
// Counts the queues sent to a host, so a replacement (relaunch) doesn't put back an old queue over
// one sent meanwhile from another lane (a record played while it was starting). Songs added
// meanwhile are kept here instead, until a queue goes out, and go into the old queue as it's put
// back: those sent after it reach the host after it, so they're added to it there.
let queuesSent = 0;
let addedDuringRelaunch: Extract<HostRequest['action'], { type: 'queue-add' }>[] | null = null;
// The queue a replacement is to put back, from its launch until it reports it: one stuck before
// then has reported none, and its own replacement takes this one instead (hostStuck). Any other
// queue sent meanwhile supersedes it.
let restoring: { child: ChildProcess; before: PlayerSnapshot } | null = null;
// How late a timer may fire before this process counts as held up too (the computer slept, or
// main was busy): the host then gets a fresh wait instead of the blame.
const LATE_MS = 2500;
let hostResources = { cpuPercent: 0, memoryMB: 0 };
let server: SubsonicClient | null = null;
let sequence = 0;
let ipcCount = 0;
let messages = 0;
let bytes = 0;
let quitting = false;
let config: ReturnType<typeof startConfigFolder> | null = null;
let extensions: ReturnType<typeof startExtensions> | null = null;
const pending = new Map<number, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
const semaphores = {
  audio: Effect.runSync(Effect.makeSemaphore(1)),
  server: Effect.runSync(Effect.makeSemaphore(1)),
  dialog: Effect.runSync(Effect.makeSemaphore(1)),
  // Library reads may overlap each other; session checks guard every result. As many as the
  // Android app's native requests (NativeHttp.kt), so a slow one (popular songs ask Last.fm)
  // doesn't hold up the page's others.
  library: Effect.runSync(Effect.makeSemaphore(6)),
  // Answers kept on this computer, read from disk while the library's requests are out.
  stored: Effect.runSync(Effect.makeSemaphore(8)),
  settings: Effect.runSync(Effect.makeSemaphore(1)),
  window: Effect.runSync(Effect.makeSemaphore(1)),
  // Background play reports and queue saves. They never hold a renderer-facing permit.
  sync: Effect.runSync(Effect.makeSemaphore(2)),
  // Keep on this device: one admission, forget, or read at a time.
  kept: Effect.runSync(Effect.makeSemaphore(1)),
  // Retry while the server is away.
  reach: Effect.runSync(Effect.makeSemaphore(1)),
};
let connectionGeneration = 0;
// Library tracks the renderer may queue by ID. Bounded; re-inserting on use keeps recent entries.
const knownTracks = new Map<string, Track>();
// Created at ready, once userData is final. Reads fall back to defaults until loaded.
let settings = new JsonStore('', SettingsFileSchema, defaultSettings());
let windowState = new JsonStore('', WindowStateSchema, {});
let account = new Account('', safeStorage);
// Repeat and shuffle, as last chosen. The audio host owns them while it runs (they're in its
// snapshots); this copy survives restarts and starts the next host with them.
let playModes = new JsonStore('', PlayModesSchema, defaultPlayModes());
const updates = new Updates(() => state.update, next => { state.update = next; broadcast(); }, () => settings.value.checkForUpdates, (name, data) => remote.update(name, data));
const plays = new PlayTracker();
// What the Linux sound server says the sink mpv plays into runs at (sinks.ts). Nothing elsewhere.
const sinks = new SinkWatch(query => readSink(query), { record: (ms, failed) => metrics.record('sink.probe', ms, failed) });
// Quit clears the session at once, but the final queue save (possibly queued behind a save
// still in flight) belongs to the session that was current when quit began.
let finalSession: { generation: number; client: SubsonicClient } | null = null;
// Songs kept on this computer (<userData>/kept), and their downloads. Created at ready.
let keptStore: KeptStore | null = null;
let lyricsCache: LyricsCache | null = null;
let coverCache: CoverCache | null = null;
// Library answers kept for the account (<userData>/library), shown while they're read again. Created at ready.
let answers: AnswerStore | null = null;
// Makes songs streamed at a lower quality seekable (streamRelay.ts). Null until started, or if it couldn't.
let relay: StreamRelay | null = null;
let keeper: KeepManager | null = null;
let keptPush: () => void = () => {};
// Finished plays waiting for the server (<userData>/plays.json). Created at ready.
let playsStore = new JsonStore('', PlaysFileSchema, { version: 1 as const, account: null, plays: [] });
let reports: PlayReports | null = null;
// A session opened at launch while the server was out of reach: the client never pinged, so its
// extension discovery can't be trusted. Probes use a fresh client until one answers.
let unverified: { connection: Connection } | null = null;
let answered: SubsonicClient | null = null;
const hostName = (client: SubsonicClient, name?: string) => {
  // A plain HTTP server is named with its scheme, since nothing sent to it is encrypted.
  const address = new URL(client.baseUrl);
  const where = `${address.protocol === 'http:' ? 'http://' : ''}${address.host}`;
  return name ? `${name} (${where})` : where;
};
const reach = new Reach({
  probe: probeServer,
  changed: next => {
    state.server = { ...state.server, reach: next };
    // A pause that the confirming probe didn't bear out goes on at once.
    if (!next.away && !next.checking) keeper?.resumePaused();
    broadcast();
  },
  returned: outcome => serverReturned(outcome),
  refused: error => serverRefused(error),
});
// Whether the server answers: a ping within 8 seconds. Unverified sessions ask with a fresh client.
async function probeServer(): Promise<ProbeOutcome> {
  const client = unverified ? new SubsonicClient(unverified.connection, metrics) : server;
  if (!client) return { kind: 'refused', error: 'Connect to a server first.' };
  const result = await Effect.runPromise(Effect.either(metrics.measure('shell.probe', client.ping().pipe(
    Effect.timeoutFail({ duration: PROBE_TIMEOUT, onTimeout: () => new Unreachable(OUT_OF_REACH) })))));
  if (Either.isRight(result)) { answered = client; return { kind: 'answered', name: result.right.name }; }
  return reachOf(result.left) === 'unreachable' ? { kind: 'unreachable' } : { kind: 'refused', error: result.left.message };
}
// Away to online. An unverified session takes the client that answered; stream addresses the
// queue already holds stay valid (each carries its own token).
function serverReturned(outcome: ProbeOutcome) {
  if (unverified && answered && server) {
    server = answered; unverified = null;
    state.server = { ...state.server, name: hostName(answered, outcome.kind === 'answered' ? outcome.name : undefined) };
  }
  updateTray(); updateMedia();
  if (server && !state.player.queue.length) void loadSavedSong(server);
  void reports?.flush();
  keeper?.resumePaused();
  broadcast();
}
// Answered, but refused, while unverified (the password changed, say): back to the connect
// screen with the reason. Kept files stay, since the account is the same.
function serverRefused(error: string) {
  if (!unverified) return;
  unverified = null; server = null; connectionGeneration++; knownTracks.clear(); resetSessionState(); endRadio();
  reach.leave();
  state.server = { ...state.server, connected: false, name: null, sessionId: null, account: null, reconnectError: error, reach: ONLINE };
  broadcast();
}
const away = () => reach.state.away;
// The server's saved queue as read at launch, which Resume shortly after plays without reading it again.
const savedQueues = new SavedQueueCopy<SubsonicClient>();
const queueSync = new QueueSync((saved, generation) => {
  const client = generation === connectionGeneration ? server : generation === finalSession?.generation ? finalSession.client : null;
  if (!client || !settings.value.syncQueue) return Promise.resolve();
  // The server's copy is about to change; the one read earlier no longer describes it.
  savedQueues.clear(); savedQueueRead = null;
  return Effect.runPromise(metrics.measure('sync.save-queue', semaphores.sync.withPermits(1)(client.saveQueue(saved.trackIds, saved.currentIndex, saved.positionSeconds))));
});
function rememberTracks(tracks: readonly Track[]) {
  for (const track of tracks) {
    knownTracks.delete(track.id); knownTracks.set(track.id, track);
    if (knownTracks.size > 20_000) knownTracks.delete(knownTracks.keys().next().value!);
  }
}

// Radio keeps going while every window is hidden: top-ups follow host snapshots, not the renderer.
const radio = new Radio<SubsonicClient>({
  client: () => server, player: () => state.player, known: id => knownTracks.get(id), remember: rememberTracks,
  replace: (client, tracks) => send({ type: 'queue', tracks: tracks.map(track => playable(client, track)), ordered: true }),
  follow: (client, tracks) => send({ type: 'queue-clear' }).pipe(Effect.zipRight(tracks.length ? send({ type: 'queue-add', tracks: tracks.map(track => playable(client, track)), where: 'end' }) : Effect.void)),
  append: (client, tracks) => send({ type: 'queue-add', tracks: tracks.map(track => playable(client, track)), where: 'end' }),
  // Already one request at a time, so it never takes a sync permit from the final queue save.
  background: task => Effect.runPromise(Effect.either(metrics.measure('sync.radio-top-up', task))),
  // The next host snapshot carries the change to the windows (several a second while playing);
  // broadcast now too so starting or stopping radio while paused updates the deck at once.
  changed: () => { state.player = { ...state.player, radio: radio.view, autoplay: radio.autoplayView }; broadcast(); },
  autoplay: () => settings.value.autoplay && !sleepsAfterSong(),
  next: still => transport({ type: 'next' }, still),
}, QUEUE_LIMIT);
// Starting any other playback, or losing the engine or session, ends radio. The queue stays.
const endRadio = () => radio.end();
// A window's sleep timer is waiting for the song playing to end: the only reason a window follows
// the player while hidden (see followingHidden). Autoplay holds off meanwhile.
const sleepsAfterSong = () => appWindows().some(target => followingHidden.has(target.webContents));
// What the audio host loads for a library track. A station's stream address comes from the
// server's station list (the connector keeps it) and, like a song's, never reaches a window.
const playableOf = (client: SubsonicClient, track: Track) => track.source === 'station'
  ? client.stationLocation(stationIdOf(track)).pipe(Effect.map((location): PlayableTrack => ({ track, location })))
  : Effect.succeed(playable(client, track));
// A server song: its kept file when this computer has one (online too, which saves the download),
// otherwise its stream through the relay, which downloads it whole as it plays: the original, or
// an MP3 at a lower quality (Settings › Streaming quality). Songs queued before a keep finished
// stay as they were queued; a change to the setting reaches the queued songs too (update-settings).
function playable(client: SubsonicClient, track: Track): PlayableTrack {
  const picked = pickLocation(track, id => keptStore?.locate(id) ?? null, () => client.streamLocation(track.id));
  if (picked.kept || track.source !== 'navidrome') return picked;
  const kbps = reducedKbps(settings.value.streamQuality);
  const stream = kbps === null ? picked.location : client.streamLocation(track.id, 'mp3', kbps);
  // Without the relay the song streams as it is; an MP3 then seeks only as far as it has downloaded.
  const location = relay ? relay.location(stream, track.duration, streamKey(track.id, kbps)) : stream;
  return kbps === null ? { ...picked, location } : { track, location, kbps };
}
// A song at a quality, as the relay knows its download.
const streamKey = (id: string, kbps: number | null) => kbps === null ? id : `${id}@${kbps}`;
// Songs queued after the one playing download ahead (the relay's want), so a slow or dropped
// connection later doesn't stall them. Kept songs and stations don't download.
const DOWNLOAD_AHEAD = 3;
let lastAhead: { queue: readonly Track[]; key: string } | null = null;
function downloadAhead() {
  if (!relay) return;
  const { queue, currentIndex, repeat, engine } = state.player;
  const kbps = reducedKbps(settings.value.streamQuality);
  const key = `${engine}:${!!server}:${currentIndex}:${repeat}:${kbps ?? ''}:${keptStore?.revision ?? 0}`;
  if (lastAhead && lastAhead.queue === queue && lastAhead.key === key) return;
  lastAhead = { queue, key };
  const keys: string[] = [];
  if (engine === 'ready' && server && currentIndex >= 0 && repeat !== 'one') {
    for (let step = 1; step < queue.length && keys.length < DOWNLOAD_AHEAD; step++) {
      const index = currentIndex + step;
      if (index >= queue.length && repeat !== 'all') break;
      const track = queue[index % queue.length];
      if (track.source === 'navidrome' && !keptStore?.locate(track.id)) keys.push(streamKey(track.id, kbps));
    }
  }
  relay.want(keys);
}
// A song's lyrics, from those kept on this computer when they'll do (lyricsCache.ts). LRCLIB is a
// third party: it's contacted only when both the caller and the stored setting allow it.
function lyricsOf(client: SubsonicClient, value: unknown) {
  return Effect.gen(function* () {
    const [query, asked] = yield* Schema.decodeUnknown(LibraryRequestSchemas.lyrics)(value).pipe(Effect.mapError(() => new Error('Invalid library request.')));
    const lookup = asked && settings.value.lyricsLookup;
    const ask = async () => {
      if (away()) throw new Unreachable(OUT_OF_REACH);
      const result = await Effect.runPromise(Effect.either(libraryCall(client, 'lyrics', [query, lookup])));
      if (Either.isLeft(result)) throw result.left;
      return result.right.value as Lyrics | null;
    };
    if (!lyricsCache) return yield* Effect.tryPromise({ try: ask, catch: error => error });
    const { lyrics, failed } = yield* Effect.tryPromise({ try: () => lyricsCache!.answer(query.id, lookup, ask, away()), catch: error => error });
    // Kept lyrics answered for a server that didn't: still say it's out of reach.
    if (failed instanceof Unreachable) reach.failed();
    if (server !== client) return yield* Effect.fail(new Error('Server session changed. Refresh the library.'));
    return lyrics;
  });
}
// The next song's lyrics, so they show as it starts.
let warmed: string | null = null;
function warmLyrics() {
  const { queue, currentIndex, repeat } = state.player;
  const client = server;
  if (!client || away() || currentIndex < 0 || !queue.length) return;
  const index = repeat === 'one' ? currentIndex : currentIndex + 1;
  if (index >= queue.length && repeat !== 'all') return;
  const track = queue[index % queue.length];
  if (track.source !== 'navidrome' || warmed === track.id) return;
  warmed = track.id;
  const query = { id: track.id, title: track.title.slice(0, 1024), artist: track.artist.slice(0, 1024), album: track.album.slice(0, 1024), duration: track.duration };
  void Effect.runPromise(Effect.either(lyricsOf(client, [query, true])));
}
// A library track by id: one a window was shown this session, or a kept one.
const trackById = (id: string) => knownTracks.get(id) ?? keptStore?.track(id);

// Must precede app ready. Covers are fetched here so server credentials never reach the renderer.
// CORS lets the renderer read cover pixels on a canvas for its palette.
// squiggly-ext serves extension renderer modules (see extensions/electron.ts).
protocol.registerSchemesAsPrivileged([{ scheme: 'squiggly-art', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }, extensionScheme]);
// A picture at the width the Artists wall shows it, made once for each file: the wall would
// otherwise decode a few hundred full-size banners. Formats nativeImage can't read go whole.
const artistThumbnails = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType: string }>();
async function artistThumbnail(dir: string, name: string, width: number) {
  if (width < 64 || width > 1200) return artistPicture(dir, name);
  const [file] = await artistPictureFiles(dir, name);
  if (!file) return null;
  const key = `${file}|${(await stat(file)).mtimeMs}|${Math.round(width)}`;
  const made = artistThumbnails.get(key);
  if (made) return made;
  const picture = await artistPicture(dir, name);
  if (!picture) return null;
  const image = nativeImage.createFromBuffer(Buffer.from(picture.bytes));
  if (image.isEmpty() || image.getSize().width <= width) return picture;
  const small = { bytes: new Uint8Array(image.resize({ width: Math.round(width), quality: 'good' }).toJPEG(86)), contentType: 'image/jpeg' };
  artistThumbnails.set(key, small);
  if (artistThumbnails.size > 400) artistThumbnails.delete(artistThumbnails.keys().next().value!);
  return small;
}
async function serveCover(request: Request): Promise<Response> {
  const cors = { 'access-control-allow-origin': '*' };
  const missing = () => new Response(null, { status: 404, headers: cors });
  try {
    const url = new URL(request.url);
    // An artist's picture from the config folder. Never cached: the file can be changed by hand.
    if (request.method === 'GET' && url.hostname === 'artist') {
      const picture = config ? await artistThumbnail(config.artists, decodeURIComponent(url.pathname.slice(1)), Number(url.searchParams.get('width')) || 0) : null;
      return picture ? new Response(picture.bytes, { headers: { ...cors, 'content-type': picture.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } }) : missing();
    }
    if (request.method !== 'GET' || url.hostname !== 'cover') return missing();
    const id = Schema.decodeUnknownEither(IdSchema)(decodeURIComponent(url.pathname.slice(1)));
    if (Either.isLeft(id)) return missing();
    const cover = await coverBytes(id.right, Number(url.searchParams.get('size') ?? 300));
    if (!cover) return missing();
    return new Response(cover.bytes, { headers: {
      ...cors, 'content-type': cover.contentType, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff',
    } });
  } catch { return missing(); }
}
// A cover's bytes. A local file's (localFiles.ts) is scaled down to the size asked for, since
// embedded pictures are often several thousand pixels across; the server scales its own.
async function coverBytes(id: string, requested: number, priority: 'high' | 'normal' = requested >= 512 || requested <= 64 ? 'high' : 'normal'): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null> {
  const size = Math.min(1200, Math.max(32, Math.round(requested) || 300));
  if (isLocalCover(id)) {
    const cover = await artGate(priority, () => readLocalCover(id));
    if (!cover) return null;
    const image = nativeImage.createFromBuffer(cover.bytes);
    if (image.isEmpty() || image.getSize().width <= size) return { bytes: new Uint8Array(cover.bytes), contentType: cover.contentType };
    return { bytes: new Uint8Array(image.resize({ width: size, quality: 'good' }).toJPEG(90)), contentType: 'image/jpeg' };
  }
  // A kept cover first: it works with the server away, and saves asking. Kept covers are 600 px.
  const kept = keptStore && (size <= 600 || away()) ? await keptStore.cover(id) : null;
  if (kept) return kept;
  if (away()) return null;
  const client = server;
  if (!client) return null;
  return serverCover(client, id, size, priority);
}

// Bounded cover-art concurrency with priority: deck, next-song, hero, palette, and media-session
// covers jump ahead of grid and list thumbnails so playback art never queues behind a full page.
// While the audio engine is actively buffering, normal-priority thumbnails yield briefly so the
// music stream keeps full Navidrome/Tailscale precedence.
const ART_CONCURRENCY = 6;
const ART_BUFFER_YIELD_MS = 2000;
let artRunning = 0;
let artBufferingSince = 0;
let artYieldTimer: ReturnType<typeof setTimeout> | null = null;
const artHigh: (() => void)[] = [];
const artNormal: (() => void)[] = [];
const artNormalPaused = () => {
  if (!state.player.audio.buffering) { artBufferingSince = 0; return false; }
  if (!artBufferingSince) artBufferingSince = Date.now();
  return Date.now() - artBufferingSince < ART_BUFFER_YIELD_MS;
};
function drainArtGate() {
  if (artYieldTimer) { clearTimeout(artYieldTimer); artYieldTimer = null; }
  while (artRunning < ART_CONCURRENCY) {
    const next = artHigh.shift() ?? (!artNormalPaused() ? artNormal.shift() : undefined);
    if (!next) break;
    artRunning++;
    next();
  }
  if (artRunning < ART_CONCURRENCY && artNormal.length && artNormalPaused()) {
    const wait = Math.max(50, ART_BUFFER_YIELD_MS - (Date.now() - artBufferingSince));
    artYieldTimer = setTimeout(() => { artYieldTimer = null; drainArtGate(); }, wait);
    artYieldTimer.unref?.();
  }
}
async function artGate<A>(priority: 'high' | 'normal', task: () => Promise<A>): Promise<A> {
  if (artRunning < ART_CONCURRENCY && (priority === 'high' || !artNormalPaused())) {
    artRunning++;
  } else {
    await new Promise<void>(resolve => {
      (priority === 'high' ? artHigh : artNormal).push(resolve);
      drainArtGate();
    });
  }
  try { return await task(); }
  finally {
    artRunning--;
    drainArtGate();
  }
}

// Server covers this session has fetched, newest last, by id and then size. A window, the mini
// player, the system's media controls, and the next song fetched early all ask for one sleeve at
// different sizes; over a slow connection each crossing costs seconds, and the audio shares it. So
// a size this already has, or is fetching, larger is reused here instead (without synchronous
// main-thread re-encoding when the cached sleeve is already <= 600 px, just as kept covers do).
// A failed fetch isn't kept, so the next ask tries again.
type CoverBytes = { bytes: Uint8Array<ArrayBuffer>; contentType: string };
const MAX_SERVER_COVERS = 80;
const MAX_SERVER_COVER_BYTES = 6 * 1024 * 1024;
const serverCovers = new Map<string, { sizes: Map<number, Promise<CoverBytes | null>>; bytes: number }>();
let serverCoverTotalBytes = 0;
function evictServerCovers() {
  while (serverCovers.size > MAX_SERVER_COVERS || serverCoverTotalBytes > MAX_SERVER_COVER_BYTES) {
    const first = serverCovers.entries().next().value;
    if (!first) break;
    serverCovers.delete(first[0]);
    serverCoverTotalBytes = Math.max(0, serverCoverTotalBytes - first[1].bytes);
  }
}
// Counts a sleeve's bytes against the budget, once (one buffer can serve two sizes), unless its
// cover was evicted meanwhile.
const chargedCovers = new WeakSet<Uint8Array>();
function chargeServerCover(id: string, bucket: { bytes: number }, sleeve: Uint8Array) {
  if (serverCovers.get(id) !== bucket || chargedCovers.has(sleeve)) return;
  chargedCovers.add(sleeve);
  const bytes = sleeve.byteLength;
  bucket.bytes += bytes;
  serverCoverTotalBytes += bytes;
  evictServerCovers();
}
async function serverCover(client: SubsonicClient, id: string, size: number, priority: 'high' | 'normal', interactive = true): Promise<CoverBytes | null> {
  let bucket = serverCovers.get(id);
  if (!bucket) bucket = { sizes: new Map(), bytes: 0 };
  serverCovers.delete(id); serverCovers.set(id, bucket);
  evictServerCovers();
  const { sizes } = bucket;
  const exact = sizes.get(size);
  if (exact) {
    const found = await exact;
    // Checked after the wait: a sign-out while it was fetching keeps it from the next account.
    return server === client ? found : null;
  }
  const larger = [...sizes.keys()].filter(have => have > size).sort((a, b) => a - b)[0];
  if (larger !== undefined) {
    const from = await sizes.get(larger)!;
    if (server !== client) return null;
    if (from) return larger <= 600 ? from : shrinkCover(from, size);
  }
  // Register the promise synchronously so concurrent requests for this cover at <= size share it.
  const wanted: Promise<CoverBytes | null> = (async () => {
    const kept = await coverCache?.readAtLeast(id, size);
    if (kept) {
      if (kept.size > size && !sizes.has(kept.size)) {
        sizes.set(kept.size, Promise.resolve(kept.sleeve));
        chargeServerCover(id, bucket, kept.sleeve.bytes);
      }
      return kept.size <= 600 ? kept.sleeve : shrinkCover(kept.sleeve, size);
    }
    const fetchCover = interactive ? awaited(client.coverArt(id, size)) : client.coverArt(id, size);
    const result = await artGate(priority, () => Effect.runPromise(Effect.either(fetchCover)));
    if (Either.isLeft(result)) return null;
    if (server === client) void coverCache?.write(id, size, result.right);
    return result.right;
  })();
  sizes.set(size, wanted);
  const cover = await wanted;
  if (!cover) {
    if (sizes.get(size) === wanted) sizes.delete(size);
    // A cover with nothing fetched isn't kept, so missing covers don't crowd out real ones.
    if (!sizes.size && serverCovers.get(id) === bucket) serverCovers.delete(id);
  } else chargeServerCover(id, bucket, cover.bytes);
  return server === client ? cover : null;
}
function shrinkCover(cover: CoverBytes, size: number): CoverBytes {
  const image = nativeImage.createFromBuffer(Buffer.from(cover.bytes));
  if (image.isEmpty() || image.getSize().width <= size) return cover;
  return { bytes: new Uint8Array(image.resize({ width: size, quality: 'good' }).toJPEG(90)), contentType: 'image/jpeg' };
}

const alive = (target: BrowserWindow | null): target is BrowserWindow => target !== null && !target.isDestroyed();
const appWindows = () => [windows.main, windows.mini].filter(alive);
// Hidden windows catch up when shown (see createWindow) instead of receiving 4 Hz updates, unless
// they asked to follow while hidden (the sleep timer waiting for the song to end).
const followingHidden = new WeakSet<WebContents>();
// Per-window last-sent references for large snapshot fields. When unchanged, they are omitted over
// IPC and merged back by preload with their exact previous references, avoiding 4 Hz structured
// clones of up to 1,000 tracks. Nothing is pushed (or tracked as sent) until the window's preload
// signals `squiggly:snapshot-ready`, so a newly created window (like the mini player) never misses
// its initial full snapshot and then receives a partial delta. Deltas carry `delta: true`; a page
// that gets one before any full snapshot (it was just reloaded) asks for a full one again.
// Readiness is never cleared on `did-start-loading`: Chromium fires that for every pushState too,
// which would stop all updates to a window after its first in-app navigation.
const snapshotReady = new WeakSet<WebContents>();
const sentSnapshots = new WeakMap<WebContents, { player: AppSnapshot['player']; queue: Track[]; entryIds: string[]; devices: AppSnapshot['player']['devices']; diagnostics: AppSnapshot['diagnostics'] }>();
function sendSnapshot(target: WebContents) {
  if (target.isDestroyed() || !snapshotReady.has(target)) return;
  const prev = sentSnapshots.get(target);
  const p = state.player;
  const payload = prev ? {
    player: p === prev.player ? undefined : {
      ...p,
      ...(p.queue === prev.queue ? { queue: undefined } : {}),
      ...(p.entryIds === prev.entryIds ? { entryIds: undefined } : {}),
      ...(p.devices === prev.devices ? { devices: undefined } : {}),
    },
    diagnostics: state.diagnostics === prev.diagnostics ? undefined : state.diagnostics,
    server: state.server,
    update: state.update,
    delta: true as const,
  } : state;
  sentSnapshots.set(target, { player: p, queue: p.queue, entryIds: p.entryIds, devices: p.devices, diagnostics: state.diagnostics });
  target.send('squiggly:snapshot', payload);
}
function broadcast() {
  for (const target of appWindows()) {
    if ((target.isVisible() || followingHidden.has(target.webContents)) && !target.webContents.isDestroyed()) sendSnapshot(target.webContents);
  }
}
// Background consumers of each native snapshot: tray, OS media controls, play reports, queue sync.
function observePlayer() {
  const player = state.player;
  if (!player.audio.buffering) drainArtGate();
  updateTray(); updateMedia(); updateSystemMedia();
  // Radio and autoplay need the server; they wait while it's away.
  if (!away()) void radio.topUp();
  // While the server is away the queue isn't saved, but a change is remembered and saved once it's back.
  queueSync.observe(player, connectionGeneration, !settings.value.syncQueue || server === null ? false : away() ? 'held' : true);
  sinks.observe(player, host?.pid);
  const events = plays.update(player, performance.now(), settings.value.playCountsAt);
  if (settings.value.reportPlays) for (const event of events) reportPlay(event);
  // Kept files forgotten while queued go once they leave the queue.
  void keeper?.retryPending();
  downloadAhead();
  warmLyrics();
}
// Silent by design: failures appear only in operation metrics. A finished play that gets no
// answer waits in plays.json for the server (PlayReports). Once a finished play is reported (or
// kept) for the account bound now, every window is told, hidden ones too: they get no snapshots,
// but this reaches them. A refused play, or one for an account since left, tells none.
// Each forgets the song's record and any artist's songs, so the next look reads the new count.
function reportPlay({ trackId, albumId, event }: PlayEvent) {
  const reported = reports?.report(trackId, event);
  if (event !== 'finished' || !reported) return;
  void reported.then(counted => {
    if (!counted) return;
    for (const target of appWindows()) if (!target.webContents.isDestroyed()) target.webContents.send('squiggly:play-reported', { trackId, albumId: albumId ?? null } satisfies PlayReported);
  });
}
async function sendReport(trackId: string, event: 'started' | 'finished', at?: number): Promise<SendOutcome> {
  const client = server;
  if (!client) return 'refused';
  const result = await Effect.runPromise(Effect.either(metrics.measure(`sync.play-${event}`, semaphores.sync.withPermits(1)(client.reportPlay(trackId, event, at)))));
  return Either.isRight(result) ? 'sent' : reachOf(result.left);
}
// Per-session state that must not carry across an account switch or disconnect.
function resetSessionState() {
  queueSync.reset(); plays.reset(); savedSong = null; savedQueues.clear(); savedQueueRead = null;
  relay?.forget();
  warmed = null;
  lastAhead = null;
  serverCovers.clear();
  serverCoverTotalBytes = 0;
  artRequest = null;
  if (art) void rm(art.path, { force: true }).catch(() => undefined);
  art = null;
}
function rejectPending(message: string) {
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(message)); }
  pending.clear();
}
function terminateHost(child: ChildProcess): Promise<void> {
  const existing = terminations.get(child);
  if (existing) return existing;
  retiredHosts.add(child);
  const termination = new Promise<void>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) { resolve(); return; }
    let timer: ReturnType<typeof setTimeout>;
    const onExit = () => { clearTimeout(timer); resolve(); };
    const fail = () => {
      clearTimeout(timer); child.off('exit', onExit);
      reject(new Error('Audio process did not exit. Close the app before trying again.'));
    };
    child.once('exit', onExit);
    const kill = () => {
      timer = setTimeout(fail, 2500);
      try { child.kill('SIGKILL'); } catch { fail(); }
    };
    // Native calls can block the host's JavaScript SIGTERM handler. One already stuck in a native
    // call (hostStuck) can't run it at all, so it's killed at once.
    if (unresponsiveHosts.has(child)) { kill(); return; }
    timer = setTimeout(kill, 2500);
    try { child.kill('SIGTERM'); } catch { fail(); }
  }).then(() => {
    if (host === child) host = null;
  }, error => {
    // Keep the child reference and permit another cleanup attempt, never spawn over it.
    terminations.delete(child);
    throw error;
  });
  terminations.set(child, termination);
  return termination;
}
// Packaged builds ship the audio-host runtime under resources/runtime and use only that. The
// SQUIGGLY_NODE_PATH and SQUIGGLY_LIBMPV_PATH overrides are for development builds.
function bundledRuntime(file: string) {
  if (!app.isPackaged) return undefined;
  const path = join(process.resourcesPath, 'runtime', file);
  return existsSync(path) ? path : undefined;
}
async function launchPlayer() {
  const previous = host;
  rejectPending('Audio engine restarted.');
  if (previous) await terminateHost(previous);
  if (quitting) return;
  endRadio(); sinks.reset(); state.player = emptyPlayer();
  // Packaged builds keep the app in app.asar, which the bundled Node can't read; the audio host
  // and its imports are unpacked beside it (see asarUnpack in electron-builder.yml).
  const hostDirectory = directory.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked');
  const packaged = app.isPackaged;
  // The host runs in the app's own data folder, not wherever the app was started from: library
  // loaders search the current directory. Windows loses nothing, since the packaged build names its
  // DLL by full path and that DLL links only system libraries. A development build's relative
  // override is resolved first; a packaged build uses only its own runtime.
  const override = !packaged ? process.env.SQUIGGLY_LIBMPV_PATH : undefined;
  const libmpvPath = override ? resolve(override) : bundledRuntime('libmpv-2.dll');
  const script = join(hostDirectory, 'player.js');
  const execPath = (!packaged && process.env.SQUIGGLY_NODE_PATH) || bundledRuntime(process.platform === 'win32' ? 'node.exe' : 'node') || 'node';
  // A diagnostics build pipes the host's output and forwards it; remote.hostSpawn reads both.
  const output = remote.enabled || process.env.SQUIGGLY_SMOKE_TEST === '1' ? 'pipe' : 'ignore';
  const child = fork(script, [], {
    execPath,
    cwd: app.getPath('userData'),
    env: {
      // An undefined value leaves the variable out, so a packaged host never inherits these.
      // NODE_OPTIONS and NODE_PATH could load other code into it before the app's own.
      ...process.env, SQUIGGLY_LIBMPV_PATH: libmpvPath,
      ...(packaged ? { NODE_OPTIONS: undefined, NODE_PATH: undefined } : {}),
      SQUIGGLY_AUDIO_EXCLUSIVE: settings.value.exclusiveOutput ? '1' : '0',
      SQUIGGLY_AUDIO_DEVICE: settings.value.outputDevice,
      SQUIGGLY_REPEAT: playModes.value.repeat, SQUIGGLY_SHUFFLE: playModes.value.shuffle ? '1' : '0',
      // Diagnostics builds only: libmpv's own log, for when it stops answering (remote.hostStuck).
      // Only with the relay, whose local addresses are all libmpv sees: without it, stream URLs
      // carrying the account's token would go to mpv, and into the log.
      SQUIGGLY_MPV_LOG: relay ? remote.mpvLog() : undefined,
    },
    windowsHide: true,
    stdio: ['ignore', remote.enabled ? 'pipe' : 'ignore', output, 'ipc'],
  });
  if (process.env.SQUIGGLY_SMOKE_TEST === '1') child.stderr?.on('data', data => process.stderr.write(data));
  remote.hostSpawn(child, { execPath, script, libmpv: libmpvPath });
  host = child; heardAt = performance.now();
  let cachedQueueBytes = 2;
  const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item, i) => item === b[i]);
  const sameDevices = (a: AppSnapshot['player']['devices'], b: AppSnapshot['player']['devices']) =>
    a.length === b.length && a.every((item, i) => item.name === b[i].name && item.description === b[i].description);
  child.on('message', (message: HostMessage) => {
    if (host !== child || retiredHosts.has(child) || unresponsiveHosts.has(child)) return;
    heardAt = performance.now();
    messages++;
    if (restoring?.child === child && message.type === 'snapshot' && message.player.queue.length) restoring = null;
    if (message.type === 'snapshot') {
      const prev = state.player;
      const incoming = message.player;
      const queueUnchanged = sameStrings(prev.entryIds, incoming.entryIds);
      const devicesUnchanged = sameDevices(prev.devices, incoming.devices);
      if (!queueUnchanged) cachedQueueBytes = Buffer.byteLength(JSON.stringify(incoming.queue)) + Buffer.byteLength(JSON.stringify(incoming.entryIds));
      bytes += cachedQueueBytes + 400;
      state.player = {
        ...incoming,
        queue: queueUnchanged ? prev.queue : incoming.queue,
        entryIds: queueUnchanged ? prev.entryIds : incoming.entryIds,
        devices: devicesUnchanged ? prev.devices : incoming.devices,
        radio: radio.view, autoplay: radio.observe(incoming), audio: { ...incoming.audio, sink: sinks.view(incoming.audio) },
      };
      hostResources = message.resources; broadcast(); observePlayer();
      remote.hostSnapshot(state.player);
      if (message.player.engine === 'crashed') {
        // The host publishes its reason before native teardown. Enforce a bound
        // here because mpv_terminate_destroy may block inside the child.
        void terminateHost(child).catch(() => undefined);
      }
    } else {
      bytes += Buffer.byteLength(JSON.stringify(message));
      const request = pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer); pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error)); else request.resolve();
    }
  });
  child.on('exit', code => {
    if (process.env.SQUIGGLY_SMOKE_TEST === '1') console.error('Audio process exit code:', code);
    if (host !== child || retiredHosts.has(child) || quitting) return;
    host = null;
    rejectPending('Audio process exited.'); endRadio();
    // A new object, not an edit in place: windows get only a player that changed by reference (sendSnapshot).
    state.player = { ...state.player, engine: 'crashed', playing: false, error: 'The audio process exited. Restart the audio engine to continue.' };
    broadcast(); observePlayer();
  });
  child.on('error', () => {
    if (host !== child || retiredHosts.has(child) || quitting) return;
    retiredHosts.add(child); rejectPending('Audio host could not start.'); endRadio();
    state.player = { ...state.player, engine: 'unavailable', playing: false, error: 'Could not start the Node audio host. Install Node 22.16+ or set SQUIGGLY_NODE_PATH to its executable.' };
    broadcast(); observePlayer();
  });
  broadcast();
}

function send(action: HostRequest['action']) {
  return Effect.tryPromise({
    try: () => new Promise<void>((resolve, reject) => {
      const child = host;
      if (child && unresponsiveHosts.has(child)) return reject(new Error(unresponsiveError));
      if (!child || retiredHosts.has(child) || quitting) return reject(new Error('Audio process is not running. Restart the audio engine.'));
      const id = ++sequence;
      if (action.type === 'queue') { queuesSent++; addedDuringRelaunch = null; if (!action.restore) restoring = null; }
      if ((action.type === 'queue' || action.type === 'queue-add') && action.tracks.some(item => item.track.source === 'station')) stationHosts.add(child);
      if (action.type === 'queue-add') addedDuringRelaunch?.push(action);
      let due = performance.now() + 8000;
      const expire = () => {
        const request = pending.get(id);
        if (!request) return;
        if (performance.now() - due > LATE_MS) { due = performance.now() + 8000; request.timer = setTimeout(expire, 8000); return; }
        hostStuck(child, 'command');
        if (pending.delete(id)) reject(new Error(unresponsiveError));
      };
      const timer = setTimeout(expire, 8000);
      pending.set(id, { resolve, reject, timer });
      const unreachable = () => { clearTimeout(pending.get(id)?.timer); pending.delete(id); reject(new Error('Could not reach the audio process.')); };
      try { child.send({ id, action } satisfies HostRequest, error => { if (error && pending.has(id)) unreachable(); }); }
      catch { unreachable(); }
    }),
    catch: error => error instanceof Error ? error : new Error('Audio command failed.'),
  });
}

// The host stopped answering: a command went unanswered, or a ready host went quiet (watchHost).
// It's set aside, and while automatic restarts are left, replaced with the queue as it was.
function hostStuck(child: ChildProcess, noticed: 'command' | 'silence') {
  if (host !== child || retiredHosts.has(child) || unresponsiveHosts.has(child) || quitting) return;
  unresponsiveHosts.add(child);
  const before = restoring?.child === child && !state.player.queue.length ? restoring.before : state.player;
  if (restoring?.child === child) restoring = null;
  remote.hostStuck({ pid: child.pid ?? null, noticed, silentMs: Math.round(performance.now() - heardAt), player: before, stations: stationHosts.has(child) });
  state.player = { ...state.player, engine: 'unavailable', playing: false, error: unresponsiveError };
  rejectPending(unresponsiveError); broadcast();
  const now = Date.now();
  while (recoveries.length && now - recoveries[0] > RECOVERY_WINDOW_MS) recoveries.shift();
  // No restarts left: the stuck host goes anyway, so it can't hold the output device or play on
  // unheard if libmpv lets go. The queue stays in the deck for Restart audio to put back.
  if (recoveries.length >= MAX_RECOVERIES) { void terminateHost(child).catch(() => undefined); return; }
  recoveries.push(now);
  void recoverHost(before, child);
}
// A new host in place of `replacing` (the host when the restart was asked for), with the queue
// `before` had, at its song and position, playing if it was playing, at its volume. False when
// another host has taken its place meanwhile (a disconnect, or a restart before this one): then
// nothing happens. One that has only exited is replaced. An old queue isn't put over one sent
// since. Songs from this computer come back from where they were opened (localPaths.ts); without
// a server, only those, and a station the server no longer has is left out. When the song that
// was playing doesn't come back, the queue comes back paused. Radio ends, as with any restart.
// The caller holds the audio lane.
function relaunch(before: PlayerSnapshot, replacing: ChildProcess | null) {
  const generation = connectionGeneration;
  return Effect.gen(function* () {
    if ((host !== replacing && host !== null) || quitting) return false;
    const sent = queuesSent;
    const added: NonNullable<typeof addedDuringRelaunch> = addedDuringRelaunch = [];
    yield* Effect.tryPromise({ try: () => launchPlayer(), catch: error => error instanceof Error ? error : new Error('The audio engine could not restart.') });
    if (quitting) return true;
    if (!host) return yield* Effect.fail(new Error('The audio engine could not restart.'));
    const launched = host;
    if (before.queue.length) restoring = { child: launched, before };
    const nothing = () => { if (restoring?.child === launched) restoring = null; return true; };
    // Sent even at 100: its answer is the new engine saying it started.
    yield* send({ type: 'volume', percent: before.volume });
    const client = generation === connectionGeneration ? server : null;
    const items = yield* Effect.forEach(before.queue, (track, index) => track.source === 'local'
      ? Effect.succeed({ index, item: localPlayable(track) })
      : client ? playableOf(client, track).pipe(Effect.map(item => ({ index, item })), Effect.orElseSucceed(() => ({ index, item: null }))) : Effect.succeed({ index, item: null }));
    const kept = items.flatMap(({ index, item }) => item ? [{ index, item }] : []);
    // Another queue was sent, or the session changed while the server's songs were looked up:
    // nothing to put back. A session that had changed before leaves only songs from this computer.
    if (queuesSent !== sent || (client && (server !== client || generation !== connectionGeneration))) return nothing();
    if (!kept.length) return before.queue.length && generation === connectionGeneration ? yield* Effect.fail(new Error('The queue could not be put back.')) : nothing();
    // The song that was playing, or the next one that came back.
    const at = Math.max(0, kept.findIndex(({ index }) => index >= before.currentIndex));
    const same = kept[at].index === before.currentIndex;
    const position = !same || kept[at].item.track.source === 'station' ? 0 : before.position;
    // Songs added while the engine started come along in it (restoreQueue.ts); any added after this
    // goes out reach the engine after it. Those past the queue's limit, the deck names.
    const { queue: tracks, left } = withAdds(kept.map(({ item }) => item), at, added, QUEUE_LIMIT);
    yield* send({ type: 'queue', tracks, startIndex: at, startPosition: position, paused: !before.playing || !same, ordered: true, restore: true });
    if (left) yield* Effect.ignore(send({ type: 'notice', text: 'Songs added while the audio engine restarted could not all be added back.' }));
    return true;
  }).pipe(Effect.ensuring(Effect.sync(() => { addedDuringRelaunch = null; })));
}
const localPlayable = (track: Track): PlayableTrack | null => {
  const location = localLocation(track.id);
  return location ? { track, location } : null;
};
// A new host in place of a stuck one (relaunch), as the old one last reported. Commands that
// come meanwhile wait their turn on the audio lane behind it.
async function recoverHost(before: PlayerSnapshot, stuck: ChildProcess) {
  const result = await Effect.runPromise(Effect.either(metrics.measure('shell.recover-host', semaphores.audio.withPermits(1)(relaunch(before, stuck)))));
  const failure = Either.isLeft(result) ? (result.left instanceof Error ? result.left.message : 'The queue could not be put back.') : null;
  remote.hostRecovered(failure, Either.isRight(result) && !result.right);
  if (!failure || quitting) return;
  // The old process wouldn't exit (launchPlayer's message says to close the app), or the queue
  // couldn't be put back: the deck says which. A new host keeps it shown until the next command;
  // without one, nothing replaces it.
  state.player = { ...state.player, error: failure }; broadcast();
  if (host && state.player.engine !== 'unavailable' && state.player.engine !== 'crashed') await Effect.runPromise(Effect.ignore(send({ type: 'notice', text: failure })));
}
// Every second, whether a ready host has gone quiet (HOST_SILENT_MS). A tick that comes late means
// this process was held up as well (the computer slept, or main was busy), so the host gets a fresh
// window instead of the blame. A host whose engine never started doesn't poll, so it isn't watched.
function watchHost() {
  let tick = performance.now();
  powerMonitor.on('resume', () => { heardAt = performance.now(); });
  setInterval(() => {
    const now = performance.now();
    const late = now - tick > LATE_MS; tick = now;
    if (late) { heardAt = now; return; }
    const child = host;
    if (!child || state.player.engine !== 'ready' || now - heardAt < HOST_SILENT_MS) return;
    hostStuck(child, 'silence');
  }, 1000).unref();
}

// Next on the last song while autoplay finds what follows waits for its songs (Radio.holdNext),
// from a window or the system's controls alike. Any other playback command lets go of a Next held
// that way; the volume, the output device, and the queue's modes leave it be.
function heldNext(type: string) {
  if (type === 'next') return radio.holdNext();
  if (type !== 'volume' && type !== 'device' && type !== 'repeat' && type !== 'shuffle') radio.letGo();
  return false;
}
// Transport from the tray, media keys, and MPRIS. Failures surface through the player snapshot.
// Bounded, so a client dragging an MPRIS position slider cannot queue unlimited seeks. `still`,
// for a held Next autoplay sends, is asked again once the command's turn on the audio lane comes.
// Returns whether the command was taken.
let shellPending = 0;
function transport(action: HostRequest['action'], still?: () => boolean) {
  if (!still && heldNext(action.type)) return true;
  if (shellPending >= 8) return false;
  shellPending++;
  const command = Effect.suspend(() => !still || still() ? send(action) : Effect.void);
  void Effect.runPromise(Effect.either(metrics.measure('shell.command', semaphores.audio.withPermits(1)(command))))
    .then(() => { shellPending--; broadcast(); });
  return true;
}
// Repeat and shuffle, from a window, MPRIS, or radio starting. The host applies the mode, then it
// is saved for the next launch. Radio keeps topping up the queue, which doesn't sit well with
// repeating it, so the two exclude each other: turning repeat on (all or one) stops radio, and
// starting radio turns repeat off (see radio:start).
function setPlayMode(command: Extract<PlayerCommand, { type: 'repeat' | 'shuffle' }>) {
  return Effect.gen(function* () {
    yield* send(command);
    if (command.type === 'repeat' && command.mode !== 'off') endRadio();
    const next = command.type === 'repeat' ? { ...playModes.value, repeat: command.mode } : { ...playModes.value, shuffle: command.on };
    // A mode that couldn't be saved still holds until the app closes.
    yield* Effect.promise(() => playModes.save(next).catch(() => undefined));
  });
}
// MPRIS's LoopStatus and Shuffle, on the audio lane like the window's commands.
function shellPlayMode(command: Extract<PlayerCommand, { type: 'repeat' | 'shuffle' }>) {
  void Effect.runPromise(Effect.either(metrics.measure('shell.play-mode', semaphores.audio.withPermits(1)(setPlayMode(command))))).then(broadcast);
}
// Plays the server-saved queue from its song and position. The host opens the song at the
// position, paused until it's there, so the song never starts from 0:00 first. The copy read at
// launch is used while it's recent (savedQueues), which saves a round trip to the server.
function resumeSaved() {
  return Effect.gen(function* () {
    if (!server) return yield* Effect.fail(new Error('Connect to a server first.'));
    if (away()) return yield* Effect.fail(new Unreachable(OUT_OF_REACH));
    const client = server;
    const saved = savedQueues.take(client) ?? (yield* client.savedQueue());
    if (server !== client) return yield* Effect.fail(new Error('Server session changed. Try again.'));
    if (!saved || !saved.tracks.length) return yield* Effect.fail(new Error('There is no saved queue on this server.'));
    if (saved.tracks.length > QUEUE_LIMIT) return yield* Effect.fail(new Error(`The saved queue has more than ${QUEUE_LIMIT.toLocaleString('en-US')} songs.`));
    rememberTracks(saved.tracks);
    const currentIndex = Math.min(Math.max(0, Math.trunc(saved.currentIndex) || 0), saved.tracks.length - 1);
    const positionSeconds = Number.isFinite(saved.positionSeconds) ? Math.max(0, saved.positionSeconds) : 0;
    endRadio();
    yield* send({ type: 'queue', tracks: saved.tracks.map(track => playable(client, track)), startIndex: currentIndex, startPosition: positionSeconds, paused: false, ordered: true });
    queueSync.markSaved({ trackIds: saved.tracks.map(track => track.id), currentIndex, positionSeconds: Math.floor(positionSeconds) });
  });
}
// Play from a media key, MPRIS, or the tray. With nothing loaded, the queue saved on the server
// (when queue sync is on) starts where it left off, so a play key works right after launch.
const canResume = () => state.player.engine === 'ready' && !state.player.queue.length && server !== null && settings.value.syncQueue && !away();
function shellPlay() {
  if (!canResume()) { transport({ type: 'play' }); return; }
  const generation = connectionGeneration;
  const resume = Effect.suspend(() => generation === connectionGeneration && canResume() ? resumeSaved() : Effect.void);
  void Effect.runPromise(Effect.either(metrics.measure('shell.resume', semaphores.server.withPermits(1)(resume)))).then(broadcast);
}
// Connects to a server, replacing any current one. Stops playback and clears every authenticated
// URL before replacing the account, while keeping the audio engine's volume and output device.
function connectTo(typed: Connection, generation: number) {
  return Effect.gen(function* () {
    // Betas with diagnostics replace the password, and a username long enough not to match
    // everywhere, with *** in everything they send or write.
    remote.addSecret(typed.password);
    if (typed.username.length >= 3) remote.addSecret(typed.username);
    if (generation !== connectionGeneration || quitting) return yield* Effect.fail(new Error('Connection canceled.'));
    const resolved = yield* resolveAddress(typed);
    // Only plain HTTP answered: nothing is signed in until the person agrees (App.tsx's Connect).
    if (resolved.type === 'plain-http') return resolved;
    const { connection } = resolved;
    // The address check's own message (a bad address says how), not Effect's generic one.
    const candidate = yield* Effect.try({ try: () => new SubsonicClient(connection, metrics), catch: error => error instanceof Error ? error : new Error('Check the server address.') });
    const info = yield* candidate.ping();
    if (generation !== connectionGeneration || quitting) return yield* Effect.fail(new Error('Connection canceled.'));
    const session = yield* adopt(candidate, info, connection);
    return { ...resolved, session };
  });
}
// Everything after a ping that answered: the new session replaces the old one. Another account
// forgets what the last one kept, and its waiting plays. Returns the new session's generation.
function adopt(candidate: SubsonicClient, info: { name: string }, connection: Connection) {
  return Effect.gen(function* () {
    endRadio();
    if (server) yield* send({ type: 'clear-session' });
    server = candidate; knownTracks.clear(); unverified = null;
    const key = keyOf(candidate.baseUrl, connection.username);
    // The answers, lyrics, and covers kept switch with the client (each bind takes its new folder at
    // once), so none of the last account's can answer for this one while its kept songs are forgotten.
    void answers?.bind(key);
    const caches = Promise.all([lyricsCache?.bind(key), coverCache?.bind(key)]);
    const session = ++connectionGeneration; resetSessionState();
    reach.leave();
    state.server = { ...state.server, connected: true, name: hostName(candidate, info.name), sessionId: randomUUID(), account: `${candidate.baseUrl}\n${connection.username}`, reconnectError: null };
    if (keptStore && keeper && keptStore.account !== null && keptStore.account !== key) yield* Effect.promise(() => keeper!.forgetAll());
    // Bind independent per-account stores in parallel to cut startup/connect latency.
    yield* Effect.promise(() => Promise.all([keptStore?.bind(key).catch(() => undefined), caches]));
    keptPush();
    reports?.bind(key);
    void reports?.flush();
    // Play in the tray, MPRIS, and the system media controls can now resume the saved queue.
    updateTray(); updateMedia(); void loadSavedSong(candidate);
    return session;
  });
}
// At launch, when the saved server didn't answer in time but songs are kept for it: open as
// connected and away, so Home shows what is kept. Nothing is asked of the server until a probe
// answers.
function adoptAway(candidate: SubsonicClient, connection: Connection, key: string, probeNow: boolean) {
  endRadio();
  server = candidate; knownTracks.clear();
  void answers?.bind(key);
  connectionGeneration++; resetSessionState();
  unverified = { connection };
  state.server = { ...state.server, connected: true, name: hostName(candidate), sessionId: randomUUID(), account: `${candidate.baseUrl}\n${connection.username}`, reconnecting: false, reconnectError: null };
  reports?.bind(key);
  void lyricsCache?.bind(key);
  void coverCache?.bind(key);
  reach.enter({ probeNow });
  updateTray(); updateMedia();
}
// HTTPS, then HTTP with consent, for an address typed without a scheme (resolveServerAddress in the connector).
const resolveAddress = (connection: Connection) => resolveServerAddress(connection, candidate => new SubsonicClient(candidate, metrics));
// At launch, with a saved sign-in. A failure leaves the connect screen filled in, with the reason.
async function reconnect() {
  const connection = account.connection();
  if (!connection) return;
  let candidate: SubsonicClient | null = null;
  try { candidate = new SubsonicClient(connection, metrics); } catch { candidate = null; }
  const key = candidate ? keyOf(candidate.baseUrl, connection.username) : null;
  if (candidate && key && keptStore?.hasSongsFor(key)) return reconnectKept(candidate, connection, key);
  state.server = { ...state.server, reconnecting: true }; broadcast();
  const generation = connectionGeneration;
  const result = await Effect.runPromise(Effect.either(metrics.measure('shell.reconnect', semaphores.server.withPermits(1)(connectTo(connection, generation)))));
  const reconnectError = Either.isLeft(result) && !state.server.connected ? (result.left instanceof Error ? result.left.message : 'Could not connect.') : null;
  state.server = { ...state.server, reconnecting: false, reconnectError };
  broadcast();
}
// With songs kept for the saved account, the server gets four seconds. No answer (or none in
// time) opens the app away; a refusal shows the connect screen with the reason, as always.
async function reconnectKept(candidate: SubsonicClient, connection: Connection, key: string) {
  state.server = { ...state.server, reconnecting: true }; broadcast();
  const generation = connectionGeneration;
  const outcome = await Promise.race([
    Effect.runPromise(Effect.either(metrics.measure('shell.reconnect', candidate.ping()))),
    new Promise<'late'>(resolve => setTimeout(() => resolve('late'), LAUNCH_WAIT)),
  ]);
  if (generation !== connectionGeneration || quitting) return;
  if (outcome !== 'late' && Either.isRight(outcome)) {
    const adopted = await Effect.runPromise(Effect.either(semaphores.server.withPermits(1)(Effect.suspend(() =>
      generation === connectionGeneration ? adopt(candidate, outcome.right, connection) : Effect.fail(new Error('Connection canceled.'))))));
    state.server = { ...state.server, reconnecting: false, reconnectError: Either.isLeft(adopted) && !state.server.connected ? adopted.left.message : null };
  } else if (outcome !== 'late' && reachOf(outcome.left) === 'refused') {
    state.server = { ...state.server, reconnecting: false, reconnectError: outcome.left.message };
  } else adoptAway(candidate, connection, key, outcome === 'late');
  broadcast();
}
function seekTo(seconds: number) {
  const index = state.player.currentIndex; const track = state.player.queue[index];
  const entryId = state.player.entryIds[index];
  if (track && Number.isFinite(seconds)) transport({ type: 'seek', seconds: Math.max(0, seconds), queueIndex: index, trackId: track.id, ...(entryId ? { entryId } : {}) });
}

// Requests someone is waiting on: the library's answers and the server's sleeves. While any is out,
// and for a moment after (pages ask in bursts), song downloads keep to their pace (startStreamRelay).
let waitedOn = 0, lastWaited = 0;
const WAITING_LINGERS_MS = 1500;
const someoneWaits = () => waitedOn > 0 || Date.now() - lastWaited < WAITING_LINGERS_MS;
const awaited = <A, E, R>(task: Effect.Effect<A, E, R>) => Effect.acquireUseRelease(
  Effect.sync(() => { waitedOn++; }), () => task, () => Effect.sync(() => { waitedOn--; lastWaited = Date.now(); }));

function assertSender(event: IpcMainEvent | IpcMainInvokeEvent) {
  const trusted = appWindows().some(target => event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame);
  if (!trusted) throw new Error('Untrusted IPC sender.');
}
// `task` gets the connection generation and the audio host as they were when the request came,
// before it waited for its lane.
function handle<A>(channel: string, task: (value: unknown, generation: number, caller: ChildProcess | null) => Effect.Effect<A, unknown>, lane: keyof typeof semaphores = 'audio') {
  ipcMain.handle(`squiggly:${channel}`, async (event, value): Promise<Result<A>> => {
    assertSender(event);
    remote.ipcCall(channel);
    const began = performance.now();
    ipcCount++;
    if (ipcCount > 32) { ipcCount--; remote.ipcFailed(channel, 'Too many pending operations.', 0); return { ok: false, error: 'Too many pending operations. Try again shortly.' }; }
    state.diagnostics.ipcCommands++;
    const generation = connectionGeneration, caller = host;
    try {
      const program = Effect.suspend(() => {
        // Requests queued before a disconnect or account switch must not run
        // against a later session, even when the album IDs happen to match.
        if ((['connect', 'play-tracks', 'queue:add', 'resume-queue', 'radio:start', 'kept:keep'].includes(channel) || channel.startsWith('library:') || channel === 'library-stored') && generation !== connectionGeneration) {
          return Effect.fail(new Error('Server session changed. Try again.'));
        }
        return task(value, generation, caller);
      });
      const permitted = semaphores[lane].withPermits(1)(program);
      const result = await Effect.runPromise(Effect.either(metrics.measure(`ipc.${channel}`, lane === 'library' ? awaited(permitted) : permitted)));
      if (Either.isLeft(result)) {
        const error = result.left instanceof Error ? result.left.message : 'Operation failed.';
        remote.ipcFailed(channel, error, performance.now() - began);
        // No answer from the server: say so, and ask whether it is gone (packages/core/reach.ts).
        if (result.left instanceof Unreachable) { reach.failed(); return { ok: false, error, unreachable: true }; }
        return { ok: false, error };
      }
      return { ok: true, value: result.right };
    } catch (error) {
      remote.ipcFailed(channel, `Unexpected: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, performance.now() - began);
      return { ok: false, error: 'Invalid request or unexpected desktop error.' };
    }
    finally {
      ipcCount--;
      // Pure reads (library, stored, kept) never mutate AppSnapshot; skip redundant broadcasts.
      if (lane !== 'library' && lane !== 'stored' && lane !== 'kept') broadcast();
    }
  });
}

function installHandlers() {
  ipcMain.handle('squiggly:get-snapshot', event => { assertSender(event); return state; });
  ipcMain.on('squiggly:snapshot-ready', event => {
    try { assertSender(event); } catch { return; }
    snapshotReady.add(event.sender);
    sentSnapshots.delete(event.sender);
    sendSnapshot(event.sender);
  });
  handle('command', (value, _generation, caller) => Effect.gen(function* () {
    const command = yield* Schema.decodeUnknown(CommandSchema)(value).pipe(Effect.mapError(() => new Error('Invalid player command.')));
    if (heldNext(command.type)) return;
    // The queue comes back where it was. After a stuck or crashed engine, that's paused, since
    // neither shows as playing. One asked for before another restart or a recovery replaced the
    // engine does nothing (relaunch).
    if (command.type === 'restart') { yield* relaunch(state.player, caller); return; }
    // Play with nothing loaded (the system media controls after launch) resumes the saved queue.
    if (command.type === 'play' && canResume()) { yield* resumeSaved(); return; }
    if (command.type === 'repeat' || command.type === 'shuffle') { yield* setPlayMode(command); return; }
    // The host checks again against a fresh list; this keeps an unlisted name from leaving main.
    if (command.type === 'device' && !listedDevice(command.id, state.player.devices)) return yield* Effect.fail(new Error('That output device is not connected.'));
    yield* send(command);
  }));
  handle('open-files', () => Effect.gen(function* () {
    const result = yield* Effect.promise(() => dialog.showOpenDialog(dialogParent(), {
      title: 'Add music', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Audio', extensions: [...AUDIO_EXTENSIONS] }],
    }));
    if (result.canceled) return;
    if (result.filePaths.length > QUEUE_LIMIT) return yield* Effect.fail(new Error(`Choose up to ${QUEUE_LIMIT.toLocaleString('en-US')} files at a time.`));
    // Titles, artists, and covers from the files' own tags; their paths kept for saveM3u (localPaths.ts).
    const tracks = yield* Effect.promise(() => openLocalFiles(result.filePaths));
    endRadio();
    yield* send({ type: 'queue', tracks });
  }), 'dialog');
  // Files dropped on the window. The preload sends their paths ('' for one with none), which
  // never reach the page; they are checked here as Open files limits its dialog: audio
  // extensions, regular files, up to a full queue. Folders aren't walked. `queue` adds them to
  // the end when something is loaded.
  handle('open-paths', value => Effect.gen(function* () {
    if (Array.isArray(value) && Array.isArray(value[0]) && value[0].length > QUEUE_LIMIT) return yield* Effect.fail(new Error(`Drop up to ${QUEUE_LIMIT.toLocaleString('en-US')} files at a time.`));
    const [paths, mode] = yield* Schema.decodeUnknown(OpenPathsSchema)(value).pipe(Effect.mapError(() => new Error('Those files could not be opened.')));
    const { files, skipped } = yield* Effect.promise(() => checkAudioPaths(paths));
    if (!files.length) return yield* Effect.fail(new Error('Nothing dropped could be played. Drop audio files, such as FLAC, WAV, or MP3; folders aren’t opened.'));
    const tracks = yield* Effect.promise(() => openLocalFiles(files));
    if (mode === 'queue' && state.player.queue.length) yield* send({ type: 'queue-add', tracks, where: 'end' });
    else { endRadio(); yield* send({ type: 'queue', tracks }); }
    return { opened: files.length, skipped };
  }), 'dialog');
  handle('connect', (value, generation) => Effect.gen(function* () {
    const connection = yield* Schema.decodeUnknown(ConnectionSchema)(value).pipe(Effect.mapError(() => new Error('Enter a valid server address, username, and password.')));
    const resolved = yield* connectTo(connection, generation);
    // Nothing connected or saved: the window asks, then connects to the http:// address.
    if (resolved.type === 'plain-http') return resolved;
    // A sign-in that can't be saved securely stays in memory for this session (account.ts).
    // A disconnect that ran since this session began has already forgotten it, so don't save it back.
    yield* Effect.promise(() => resolved.session === connectionGeneration ? account.remember(resolved.connection).catch(() => undefined) : Promise.resolve());
    state.server = { ...state.server, saved: account.saved };
    return { type: 'connected' as const };
  }), 'server');
  for (const method of libraryMethods) handle(`library:${method}`, value => Effect.gen(function* () {
    if (!server) return yield* Effect.fail(new Error('Connect to a server first.'));
    // Lyrics may come from those kept on this computer, away too.
    if (method === 'lyrics') return yield* lyricsOf(server, value);
    // Away: answered at once, without the server, until a probe finds it again.
    if (away()) return yield* Effect.fail(new Unreachable(OUT_OF_REACH));
    // The main process reports plays and saves the queue itself; renderer calls still honor the settings.
    if (method === 'reportPlay' && !settings.value.reportPlays) return yield* Effect.fail(new Error('Play reporting is turned off in Settings.'));
    if ((method === 'saveQueue' || method === 'savedQueue') && !settings.value.syncQueue) return yield* Effect.fail(new Error('Queue sync is turned off in Settings.'));
    const client = server;
    // The deck's Resume offer reads the saved queue; Resume may play this copy (resumeSaved).
    if (method === 'saveQueue') { savedQueues.clear(); savedQueueRead = null; }
    if (method === 'savedQueue') {
      const saved = yield* Effect.promise(() => fetchSavedQueue(client));
      if (Either.isLeft(saved)) return yield* Effect.fail(saved.left);
      if (server !== client) return yield* Effect.fail(new Error('Server session changed. Refresh the library.'));
      rememberTracks(saved.right?.tracks ?? []);
      return saved.right;
    }
    const result = yield* libraryCall(client, method, value);
    if (server !== client) return yield* Effect.fail(new Error('Server session changed. Refresh the library.'));
    rememberTracks(result.tracks);
    const key = storedKey(method, value as unknown[]);
    if (key) void answers?.write(key, result.value);
    return result.value;
  }), 'library');
  // The last answer to a library request kept for this account, shown while it's asked again.
  // Its songs may be played like those of any answer this process was given.
  handle('library-stored', value => Effect.gen(function* () {
    const [method, args] = Array.isArray(value) ? value : [];
    const key = typeof method === 'string' && isLibraryMethod(method) && Array.isArray(args) ? storedKey(method, args) : null;
    const store = answers, client = server;
    if (!key || !store || !client) return yield* Effect.fail(new Error(NOT_STORED));
    const kept = yield* Effect.promise(() => store.read(key));
    if (kept === undefined || server !== client) return yield* Effect.fail(new Error(NOT_STORED));
    rememberTracks(libraryTracks(method as LibraryMethod, kept));
    return kept;
  }), 'stored');
  handle('play-tracks', value => Effect.gen(function* () {
    const [ids, startIndex] = yield* Schema.decodeUnknown(PlayTracksSchema)(value).pipe(Effect.mapError(() => new Error('Invalid track selection.')));
    if (startIndex >= ids.length) return yield* Effect.fail(new Error('Invalid track selection.'));
    if (!server) return yield* Effect.fail(new Error('Connect to a server first.'));
    const client = server;
    const found: Track[] = [];
    for (const id of ids) {
      const track = trackById(id);
      if (!track) return yield* Effect.fail(new Error('Some tracks are no longer loaded. Refresh the library and try again.'));
      found.push(track);
    }
    // Away, only kept songs play (stations and local files don't need the server).
    const chosen = choosePlayable(found, startIndex, id => keptStore?.has(id) ?? false, away());
    if (!chosen) return yield* Effect.fail(new Error(KEPT_MESSAGES.notKept));
    const tracks: PlayableTrack[] = [];
    for (const track of chosen.items) tracks.push(yield* playableOf(client, track));
    if (server !== client) return yield* Effect.fail(new Error('Server session changed. Try again.'));
    rememberTracks(tracks.map(item => item.track));
    endRadio();
    yield* send({ type: 'queue', tracks, startIndex: chosen.start });
  }), 'server');
  handle('queue:add', value => Effect.gen(function* () {
    const [ids, where] = yield* Schema.decodeUnknown(QueueAddSchema)(value).pipe(Effect.mapError(() => new Error('Invalid track selection.')));
    if (!server) return yield* Effect.fail(new Error('Connect to a server first.'));
    const client = server;
    const found: Track[] = [];
    for (const id of ids) {
      const track = trackById(id);
      if (!track) return yield* Effect.fail(new Error('Some tracks are no longer loaded. Refresh the library and try again.'));
      found.push(track);
    }
    const chosen = choosePlayable(found, 0, id => keptStore?.has(id) ?? false, away());
    if (!chosen) return yield* Effect.fail(new Error(KEPT_MESSAGES.notKept));
    const tracks: PlayableTrack[] = [];
    for (const track of chosen.items) tracks.push(yield* playableOf(client, track));
    if (server !== client) return yield* Effect.fail(new Error('Server session changed. Try again.'));
    rememberTracks(tracks.map(item => item.track));
    yield* send({ type: 'queue-add', tracks, where });
  }), 'server');
  handle('queue:move', value => Effect.gen(function* () {
    const [from, to] = yield* Schema.decodeUnknown(QueueMoveSchema)(value).pipe(Effect.mapError(() => new Error('Invalid queue position.')));
    yield* send({ type: 'queue-move', from, to });
  }));
  handle('queue:remove', value => Effect.gen(function* () {
    const [indexes] = yield* Schema.decodeUnknown(QueueRemoveSchema)(value).pipe(Effect.mapError(() => new Error('Invalid queue position.')));
    yield* send({ type: 'queue-remove', indexes: [...indexes] });
  }));
  handle('queue:clear', () => Effect.suspend(() => { endRadio(); return send({ type: 'queue-clear' }); }));
  handle('queue:jump', value => Effect.gen(function* () {
    const [index, entryId] = yield* Schema.decodeUnknown(QueueJumpSchema)(value).pipe(Effect.mapError(() => new Error('Invalid queue position.')));
    radio.letGo();
    yield* send({ type: 'queue-jump', index, entryId });
  }));
  handle('radio:start', value => Effect.gen(function* () {
    const seed = yield* Schema.decodeUnknown(RadioSeedSchema)(value).pipe(Effect.mapError(() => new Error('Invalid radio request.')));
    if (away()) return yield* Effect.fail(new Unreachable('Radio needs your server.'));
    const began = yield* radio.start(seed);
    // Radio and repeat exclude each other (setPlayMode): a station turns repeat off. A start that
    // other playback overtook began no station, so repeat stays as it is.
    if (began && state.player.repeat !== 'off') yield* semaphores.audio.withPermits(1)(setPlayMode({ type: 'repeat', mode: 'off' }));
  }), 'library');
  handle('radio:stop', () => Effect.sync(endRadio), 'library');
  // Plays the server-saved queue from its song and position (the deck's Resume, the Flip's cover screen).
  handle('resume-queue', () => resumeSaved(), 'server');
  ipcMain.handle('squiggly:get-settings', event => { assertSender(event); return settings.value; });
  handle('update-settings', value => Effect.gen(function* () {
    const changes = yield* Schema.decodeUnknown(SettingsPatchSchema)(value, { onExcessProperty: 'error' }).pipe(Effect.mapError(() => new Error('Invalid settings.')));
    const previous = settings.value;
    const next = { ...previous, ...changes };
    // A new output must be one the engine listed. A saved one that's since gone may stay; the host
    // falls back to the system default for it at start.
    if (next.outputDevice !== previous.outputDevice && !listedDevice(next.outputDevice, state.player.devices)) {
      return yield* Effect.fail(new Error('That output device is not connected.'));
    }
    // A running engine applies exclusive output now; a stopped one reads the saved value at start.
    const exclusiveChanged = next.exclusiveOutput !== previous.exclusiveOutput && host !== null && state.player.engine === 'ready';
    if (exclusiveChanged) yield* send({ type: 'exclusive', on: next.exclusiveOutput });
    // A running engine switches output now; a stopped one reads the saved device at start.
    const deviceChanged = next.outputDevice !== previous.outputDevice && host !== null && state.player.engine === 'ready';
    if (deviceChanged) yield* send({ type: 'device', id: next.outputDevice });
    yield* Effect.tryPromise({ try: () => settings.save(next), catch: () => new Error('Could not save settings. Check that the app data folder is writable.') }).pipe(
      Effect.tapError(() => exclusiveChanged ? Effect.ignore(send({ type: 'exclusive', on: previous.exclusiveOutput })) : Effect.void));
    if (!next.syncQueue) { queueSync.reset(); savedQueues.clear(); savedQueueRead = null; }
    // Songs already queued stream at the new quality from the next one on. The one playing keeps its
    // stream: switching it would start it again.
    if (next.streamQuality !== previous.streamQuality && server && host !== null && state.player.engine === 'ready') {
      const client = server, { queue, entryIds, currentIndex } = state.player;
      const entries = queue.flatMap((track, index) => track.source === 'navidrome' && index !== currentIndex && entryIds[index]
        ? [{ entryId: entryIds[index], item: playable(client, track) }] : []);
      if (entries.length) yield* Effect.ignore(send({ type: 'queue-relocate', entries }));
    }
    // Plays waiting to be reported go when reporting is turned off.
    if (!next.reportPlays) reports?.clear();
    // A new limit shows at once. Lowering it never removes anything kept.
    if (next.keptLimitMb !== previous.keptLimitMb && keptStore) { keptStore.revision++; keptPush(); }
    // Betas with diagnostics: off stops sending and writing at once; on picks up again.
    if (next.diagnostics !== previous.diagnostics) { remote.setActive(next.diagnostics); tray?.setToolTip(`Squiggly Music${remote.titleSuffix}`); }
    // libmpv's log too: the running host stops writing it (the next one starts it again if on).
    // One still starting reads it once libmpv is up.
    if (!next.diagnostics && previous.diagnostics && host) yield* Effect.ignore(send({ type: 'mpv-log-off' }));
    applyMiniOnTop(); applyMediaKeys(); updateTray(); updateMedia(); updateSystemMedia();
    if (next.checkForUpdates && !previous.checkForUpdates) updates.check();
    // Turned on during the last song: that song's turn starts now.
    if (next.autoplay && !previous.autoplay && !away()) void radio.topUp();
    return settings.value;
  }), 'settings');
  handle('window:toggle-mini', () => Effect.sync(toggleMini), 'window');
  // The mini player's pin button. Stored as the miniOnTop setting, on the settings lane so it
  // cannot interleave with another settings write.
  handle('window:always-on-top', value => Effect.gen(function* () {
    const on = yield* Schema.decodeUnknown(Schema.Boolean)(value).pipe(Effect.mapError(() => new Error('Invalid window setting.')));
    const next: Settings = { ...settings.value, miniOnTop: on };
    yield* Effect.tryPromise({ try: () => settings.save(next), catch: () => new Error('Could not save the window setting.') });
    applyMiniOnTop();
  }), 'settings');
  // The mini player's own edge handles on Windows (Mini.tsx), which have no system frame to
  // resize from. Electron holds the window to its minimum and maximum size.
  ipcMain.handle('squiggly:window:resize-mini', (event, value) => {
    assertSender(event);
    const target = BrowserWindow.fromWebContents(event.sender);
    const bounds = Schema.decodeUnknownEither(Schema.Struct({ x: Schema.Int, y: Schema.Int, width: Schema.Int, height: Schema.Int }))(value);
    if (!target || target !== windows.mini || Either.isLeft(bounds)) return { ok: false, error: 'Invalid window size.' };
    target.setBounds(bounds.right);
    return { ok: true, value: undefined };
  });
  // The main window's buttons take the room's ink as the palette changes.
  ipcMain.handle('squiggly:window:tint-controls', (event, value, groundValue) => {
    assertSender(event);
    const target = BrowserWindow.fromWebContents(event.sender);
    const colour = Schema.decodeUnknownEither(Schema.Struct({ ink: HexColour, ground: HexColour }))({ ink: value, ground: groundValue });
    if (!FRAMELESS || !target || target !== windows.main || Either.isLeft(colour)) return { ok: false, error: 'Invalid window colour.' };
    const { ink, ground } = colour.right;
    target.setTitleBarOverlay({ color: '#00000000', symbolColor: ink, height: CONTROLS_HEIGHT });
    // Windows draws a thin strip of its own frame along the left, right, and bottom edges. It takes
    // the room's ground (windowFrame.ts); where Windows can't, it is at least light or dark like the
    // room: dark ink means a light room.
    if (process.platform === 'win32') {
      nativeTheme.themeSource = inkIsDark(ink) ? 'light' : 'dark';
      void paintFrame(target, ground);
    }
    return { ok: true, value: undefined };
  });
  ipcMain.handle('squiggly:window:follow-while-hidden', (event, value) => {
    assertSender(event);
    if (typeof value !== 'boolean') return { ok: false, error: 'Invalid window setting.' };
    if (value) followingHidden.add(event.sender); else followingHidden.delete(event.sender);
    return { ok: true, value: undefined };
  });
  // Updates (updates.ts): check now, restart into a downloaded update, or open the release page.
  handle('update:check', () => Effect.sync(() => updates.check(true)), 'window');
  handle('update:install', () => Effect.suspend(() => updates.installNow() ? Effect.void : Effect.fail(new Error('No update is ready to install.'))), 'window');
  handle('update:open', () => Effect.tryPromise({ try: () => shell.openExternal(updates.releaseUrl()), catch: () => new Error('Could not open the release page.') }), 'window');
  // Retry while away, on its own lane so a slow probe never holds up the library.
  handle('retry-server', value => Effect.gen(function* () {
    const outcome = yield* Effect.promise(() => reach.retry(value === true));
    if (outcome?.kind === 'answered' || !away()) return;
    return yield* Effect.fail(new Unreachable(OUT_OF_REACH));
  }), 'reach');
  handle('disconnect', () => Effect.gen(function* () {
    // Ends the session first, so a sign-in finishing while kept songs are forgotten below sees
    // that and doesn't save itself back (the connect handler's check before remember).
    connectionGeneration++;
    // The answers kept go first, before anything below waits, so none is read for a signed-out account.
    const forgetting = answers?.clear();
    // Nothing on the connect screen can reach kept songs, so they go with the sign-in, and so do
    // plays waiting to be reported.
    reach.leave(); unverified = null;
    if (keeper) yield* Effect.promise(() => keeper!.forgetAll());
    reports?.clear();
    yield* Effect.promise(() => lyricsCache?.clear() ?? Promise.resolve());
    yield* Effect.promise(() => coverCache?.clear() ?? Promise.resolve());
    yield* Effect.promise(() => forgetting ?? Promise.resolve());
    keptPush();
    // Restart also removes authenticated stream URLs from the player's native playlist. Ends the
    // session again: one could have been adopted while the kept songs were forgotten.
    connectionGeneration++;
    server = null; knownTracks.clear(); resetSessionState();
    // Disconnecting also forgets the saved sign-in.
    yield* Effect.promise(() => account.forget().catch(() => undefined));
    state.server = { ...state.server, connected: false, name: null, sessionId: null, account: null, saved: account.saved, reconnectError: null, reach: ONLINE };
    yield* Effect.tryPromise(() => launchPlayer());
  }));
  handle('export-diagnostics', () => Effect.gen(function* () {
    const result = yield* Effect.promise(() => dialog.showSaveDialog(dialogParent(), {
      defaultPath: 'squiggly-diagnostics.json', filters: [{ name: 'JSON', extensions: ['json'] }],
    }));
    if (result.canceled || !result.filePath) return;
    const report = {
      version: app.getVersion(), platform: process.platform, capturedAt: new Date().toISOString(),
      diagnostics: state.diagnostics, engine: state.player.engine, audio: state.player.audio,
      verification: 'OS mixer and physical DAC format are not verified. Bit-perfect output is not established. The sink is what the sound server reports.',
    };
    yield* Effect.tryPromise(() => writeFile(result.filePath!, JSON.stringify(report, null, 2), { mode: 0o600 }));
  }), 'dialog');
  // A playlist file (packages/core/m3u.ts): server paths as the renderer has them, local files by
  // the paths only this process knows. Never stream addresses.
  handle('save-m3u', value => Effect.gen(function* () {
    const [name, entries] = yield* Schema.decodeUnknown(SaveM3uSchema)(value).pipe(Effect.mapError(() => new Error('Invalid playlist file.')));
    const result = yield* Effect.promise(() => dialog.showSaveDialog(dialogParent(), {
      title: 'Export as M3U', defaultPath: m3uFileName(name), filters: [{ name: 'M3U playlist', extensions: ['m3u8', 'm3u'] }],
    }));
    if (result.canceled || !result.filePath) return;
    const text = buildM3u(withLocalPaths(entries), name);
    yield* Effect.tryPromise({ try: () => writeFile(result.filePath!, text, 'utf8'), catch: () => new Error('Could not save the playlist file. Check that the folder is writable.') });
  }), 'dialog');
  // Betas with diagnostics only: the palette's "Send diagnostics now".
  if (remote.enabled) handle('diagnostics:send', () => Effect.gen(function* () {
    if (!remote.live) return yield* Effect.fail(new Error('Diagnostics are off. Turn on "Send diagnostics to the developer" in Settings first.'));
    remote.event('diag.flush-requested', {});
    const result = yield* Effect.promise(() => remote.flush(true));
    if (result.error && result.queued) return yield* Effect.fail(new Error(`Diagnostics not sent: ${result.error}`));
    return `Sent ${result.sent} diagnostic events.`;
  }), 'window');
}

// Both windows load the same renderer with the same sandbox, isolation, and navigation limits.
// The mini player differs only in size, frame, and the argument its preload exposes as isMini.
// Windows and Linux: no title bar on the main window. The system's window buttons are drawn over
// the top of the page (window controls overlay), tinted to the room by tintControls. macOS keeps
// its title bar, since its window buttons would sit on the wordmark.
const FRAMELESS = process.platform !== 'darwin';
const HexColour = Schema.String.pipe(Schema.pattern(/^#[0-9a-f]{6}$/i));
// Relative luminance of a #rrggbb colour, roughly: below half is dark.
function inkIsDark(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! < 0.5;
}
const CONTROLS_HEIGHT = 40;
function createWindow(mini: boolean) {
  const target = new BrowserWindow({
    ...(mini ? {
      ...miniBounds(), minWidth: 320, minHeight: 96, maxWidth: 900, maxHeight: 240,
      // No frame. On Windows not even the system's resizing frame, whose strip along three edges
      // stayed light whatever colour it was given (windowFrame.ts): the window rounds its corners
      // and resizes from handles of its own instead.
      frame: false, ...(process.platform === 'win32' ? { thickFrame: false } : {}),
      maximizable: false, fullscreenable: false, show: false, alwaysOnTop: settings.value.miniOnTop,
    } : {
      width: 1440, height: 940, minWidth: 850, minHeight: 650,
      ...(FRAMELESS ? { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#00000000', symbolColor: '#1c1b18', height: CONTROLS_HEIGHT } } : {}),
    }),
    backgroundColor: '#181d25', title: 'Squiggly Music',
    ...(process.platform === 'linux' ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(directory, '../preload/index.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
      // The preload reads the config folder's path from here, so ConfigApi.dir is ready at once.
      // Only the main window, which lives as long as the app, hosts the system media session.
      additionalArguments: [
        ...(mini ? ['--squiggly-mini'] : process.platform !== 'linux' ? ['--squiggly-media-session'] : []),
        ...(mini && process.platform === 'win32' ? ['--squiggly-own-resize'] : []),
        ...(!mini && FRAMELESS ? ['--squiggly-frameless'] : []),
        ...(remote.enabled ? ['--squiggly-diagnostics'] : []),
        `--squiggly-config=${configDirectory(app.isPackaged)}`,
      ],
    },
  });
  target.setMenuBarVisibility(false);
  remote.watchWindow(target, mini ? 'mini' : 'main');
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  target.webContents.on('will-navigate', event => event.preventDefault());
  target.on('show', () => sendSnapshot(target.webContents));
  // A reloaded page starts with no sleep timer. did-navigate is a new document only; in-app
  // navigation (pushState) fires did-start-loading and did-navigate-in-page instead.
  target.webContents.on('did-navigate', () => followingHidden.delete(target.webContents));
  // electron-vite's dev server. A packaged build only loads its own page, since this one gets the preload bridge.
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void target.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void target.loadFile(join(directory, '../renderer/index.html'));
  return target;
}
function createMainWindow() {
  const main = windows.main = createWindow(false);
  // A freshly loaded window needs the current song for its media session.
  main.webContents.on('did-finish-load', () => { systemMediaKey = null; updateSystemMedia(); });
  main.webContents.once('did-finish-load', () => {
    state.diagnostics.startupMs ??= performance.now() - started; broadcast();
  });
  main.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    // Closing to the tray keeps playback running. Otherwise closing the main window quits,
    // even while a hidden mini player still exists.
    if (settings.value.closeToTray && tray) main.hide(); else app.quit();
  });
  main.on('closed', () => { if (windows.main === main) windows.main = null; });
  return main;
}
// Saved bounds are reused only while they still overlap a connected display. Wayland
// compositors do not let clients place windows, so only the size is restored there.
function miniBounds() {
  const saved = windowState.value.mini;
  if (!saved) return { width: 420, height: 112 };
  const area = screen.getDisplayMatching(saved).workArea;
  const visible = saved.x < area.x + area.width && saved.x + saved.width > area.x && saved.y < area.y + area.height && saved.y + saved.height > area.y;
  return visible ? saved : { width: saved.width, height: saved.height };
}
// The stored preference, applied at creation and whenever it changes.
function applyMiniOnTop() { if (alive(windows.mini)) windows.mini.setAlwaysOnTop(settings.value.miniOnTop, 'floating'); }
function createMiniWindow() {
  const mini = windows.mini = createWindow(true);
  applyMiniOnTop();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remember = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!mini.isDestroyed()) void windowState.save({ ...windowState.value, mini: mini.getBounds() }).catch(() => undefined);
    }, 500);
  };
  mini.on('move', remember); mini.on('resize', remember);
  // Rounded corners without the system frame, and for diagnostics, the window's rectangle as
  // Windows has it beside Electron's: equal means nothing of a frame shows outside the page.
  if (process.platform === 'win32') mini.webContents.once('did-finish-load', () => void Promise.all([roundCorners(mini), windowRect(mini)]).then(([corners, rect]) => {
    if (mini.isDestroyed()) return;
    const bounds = screen.dipToScreenRect(mini, mini.getBounds());
    console.info(`Mini player window: corners ${corners}, Windows ${rect ? `${rect.left},${rect.top} ${rect.right - rect.left}x${rect.bottom - rect.top}` : 'unknown'}, Electron ${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`);
  }));
  // Closing the mini player returns to the full window rather than quitting.
  mini.on('close', event => { if (quitting) return; event.preventDefault(); showMain(); });
  mini.on('closed', () => { clearTimeout(timer); cancelMiniIdleDestroy(); if (windows.mini === mini) windows.mini = null; });
  return mini;
}
let miniIdleTimer: ReturnType<typeof setTimeout> | null = null;
const MINI_IDLE_DESTROY_MS = 15_000;
function cancelMiniIdleDestroy() {
  if (miniIdleTimer) { clearTimeout(miniIdleTimer); miniIdleTimer = null; }
}
function scheduleMiniIdleDestroy(mini: BrowserWindow) {
  cancelMiniIdleDestroy();
  // Destroy the hidden mini window after a brief grace period so it doesn't keep a 130+ MB
  // Chromium renderer process resident forever once you return to the main window.
  miniIdleTimer = setTimeout(() => {
    miniIdleTimer = null;
    if (!quitting && windows.mini === mini && !mini.isDestroyed() && !mini.isVisible()) mini.destroy();
  }, MINI_IDLE_DESTROY_MS);
  miniIdleTimer.unref?.();
}
function showMain() {
  const main = alive(windows.main) ? windows.main : createMainWindow();
  if (main.isMinimized()) main.restore();
  main.show(); main.focus();
  if (alive(windows.mini)) { windows.mini.hide(); scheduleMiniIdleDestroy(windows.mini); }
}
function toggleMini() {
  if (alive(windows.mini) && windows.mini.isVisible()) { showMain(); return; }
  cancelMiniIdleDestroy();
  const mini = alive(windows.mini) ? windows.mini : createMiniWindow();
  mini.show();
  if (alive(windows.main)) windows.main.hide();
}
// Dialogs attach to the focused app window; with none, the main window is shown for them.
function dialogParent() {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && appWindows().includes(focused)) return focused;
  showMain();
  return windows.main!;
}

let trayMenu = '';
function updateTray() {
  if (!tray) return;
  const playing = state.player.playing;
  const ready = state.player.engine === 'ready' && state.player.queue.length > 0;
  const resumable = canResume();
  // Rebuild only when a label or enabled state changes, not on every snapshot.
  if (trayMenu === `${playing}:${ready}:${resumable}`) return;
  trayMenu = `${playing}:${ready}:${resumable}`;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: playing ? 'Pause' : 'Play', enabled: ready || resumable, click: () => playing ? transport({ type: 'pause' }) : shellPlay() },
    { label: 'Next', enabled: ready, click: () => transport({ type: 'next' }) },
    { label: 'Previous', enabled: ready, click: () => transport({ type: 'previous' }) },
    { type: 'separator' },
    { label: 'Show Squiggly', click: showMain },
    { label: 'Mini player', click: toggleMini },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}
function createTray() {
  // nativeImage cannot rasterize SVG; assets/icon.png is rendered from renderer/public/icon.svg.
  const source = nativeImage.createFromPath(iconPath);
  if (source.isEmpty()) return;
  const size = process.platform === 'win32' ? 16 : 22;
  const image = nativeImage.createEmpty();
  for (const scaleFactor of [1, 1.5, 2]) {
    const pixels = Math.round(size * scaleFactor);
    image.addRepresentation({ scaleFactor, buffer: source.resize({ width: pixels, height: pixels, quality: 'best' }).toPNG() });
  }
  try { tray = new Tray(image); } catch { tray = null; return; }
  tray.setToolTip(`Squiggly Music${remote.titleSuffix}`);
  tray.on('click', showMain);
  updateTray();
}

// Linux: MPRIS. Its cover is a private temporary copy, since artUrl must not carry credentials.
// Windows and macOS use Chromium's media session instead (updateSystemMedia, systemMedia.ts).
let artDirectory: string | null = null;
let art: { coverArt: string; path: string } | null = null;
let artRequest: string | null = null;
let artFiles = 0;
function updateMedia() {
  if (!media) return;
  const track = state.player.queue[state.player.currentIndex];
  const coverArt = state.player.engine === 'ready' ? track?.coverArt ?? null : null;
  if (coverArt && art?.coverArt !== coverArt && artRequest !== coverArt && (server || isLocalCover(coverArt)) && artDirectory) void fetchArt(coverArt, artDirectory);
  media.update(state.player, coverArt && art?.coverArt === coverArt ? pathToFileURL(art.path).href : null, canResume());
}
async function fetchArt(coverArt: string, directory: string) {
  artRequest = coverArt;
  // A server's cover belongs to that session; a local one to no session.
  const client = isLocalCover(coverArt) ? null : server;
  const stale = () => artRequest !== coverArt || (client !== null && server !== client);
  const cover = await metrics.measure('shell.media-art', Effect.promise(() => coverBytes(coverArt, 600, 'high'))).pipe(Effect.runPromise);
  if (!cover || stale()) return;
  const extension = cover.contentType.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'img';
  const path = join(directory, `cover-${++artFiles}.${extension}`);
  try { await writeFile(path, cover.bytes, { mode: 0o600 }); } catch { return; }
  if (stale()) { void rm(path, { force: true }).catch(() => undefined); return; }
  const previous = art; art = { coverArt, path };
  if (previous) void rm(previous.path, { force: true }).catch(() => undefined);
  updateMedia();
}
// Windows media keys, taken directly only with exclusive output, when there is no media session
// (see updateSystemMedia). Otherwise Windows routes them to the session. Registering a media key
// here also switches off Chromium's own media key handling, which the session needs, so the two
// never overlap. Registration fails when another application owns a key; that key then stays
// with that application.
const mediaKeys: Record<string, () => void> = {
  MediaPlayPause: () => state.player.playing ? transport({ type: 'pause' }) : shellPlay(),
  MediaNextTrack: () => transport({ type: 'next' }), MediaPreviousTrack: () => transport({ type: 'previous' }),
  MediaStop: () => transport({ type: 'stop' }),
};
let mediaKeysHeld = false;
function applyMediaKeys() {
  if (process.platform !== 'win32') return;
  const want = settings.value.exclusiveOutput && !quitting;
  if (want === mediaKeysHeld) return;
  mediaKeysHeld = want;
  for (const [accelerator, run] of Object.entries(mediaKeys)) {
    if (!want) { globalShortcut.unregister(accelerator); continue; }
    try { if (!globalShortcut.register(accelerator, run)) metrics.record('shell.media-key-unavailable', 0, true); }
    catch { metrics.record('shell.media-key-unavailable', 0, true); }
  }
}
// Windows and macOS: what the main window's media session shows (systemMedia.ts). Sent only on a
// change of song or state, or a jump in position, and whether or not the window is visible. With
// exclusive output, the session's silent stream would contend with mpv for the device, so there is
// no session and the media keys come here instead. With nothing loaded, the session shows the song
// saved on the server, paused, so a play key right after connecting resumes it.
let savedSong: { track: Track; position: number } | null = null;
// Deduplicate concurrent savedQueue reads at launch between loadSavedSong() and the renderer's Resume offer.
let savedQueueRead: { client: SubsonicClient; at: number; promise: Promise<Either.Either<SavedQueue | null, Error>> } | null = null;
function fetchSavedQueue(client: SubsonicClient, metric?: string): Promise<Either.Either<SavedQueue | null, Error>> {
  const existing = savedQueueRead;
  if (existing && existing.client === client && performance.now() - existing.at < 5_000) return existing.promise;
  const keep = savedQueues.reading(client);
  const task = metric ? metrics.measure(metric, semaphores.sync.withPermits(1)(client.savedQueue())) : client.savedQueue();
  const promise = Effect.runPromise(Effect.either(task)).then(result => {
    if (Either.isRight(result) && server === client) keep(result.right);
    else if (savedQueueRead?.promise === promise) savedQueueRead = null;
    return result;
  });
  savedQueueRead = { client, at: performance.now(), promise };
  return promise;
}
async function loadSavedSong(client: SubsonicClient) {
  savedSong = null;
  if (process.platform === 'linux' || !settings.value.syncQueue || away()) return;
  const saved = await fetchSavedQueue(client, 'shell.saved-song');
  if (Either.isLeft(saved) || server !== client) return;
  if (!saved.right?.tracks.length) return;
  const track = saved.right.tracks[Math.min(Math.max(0, Math.trunc(saved.right.currentIndex) || 0), saved.right.tracks.length - 1)];
  savedSong = { track, position: Number.isFinite(saved.right.positionSeconds) ? Math.max(0, saved.right.positionSeconds) : 0 };
  updateSystemMedia();
}
let systemMediaKey: string | null = null;
let systemMediaClock = { position: 0, at: 0, playing: false };
function updateSystemMedia() {
  const target = windows.main;
  if (process.platform === 'linux' || !alive(target) || target.webContents.isDestroyed()) return;
  const p = state.player;
  const exclusive = settings.value.exclusiveOutput || p.audio.exclusiveRequested === true;
  const saved = canResume() && savedSong ? savedSong : null;
  const track = p.engine === 'ready' && !exclusive ? p.queue[p.currentIndex] ?? saved?.track : undefined;
  const entryId = saved ? 'saved' : p.entryIds[p.currentIndex];
  const now = performance.now();
  const next: SystemMediaState | null = track && entryId ? {
    index: saved ? -1 : p.currentIndex, entryId, trackId: track.id, title: track.title, album: track.album,
    // A station's line is what it says is on, when it says.
    artist: track.source === 'station' ? p.stationTitle ?? '' : track.artist,
    coverArt: track.coverArt ?? null,
    duration: saved ? track.duration ?? 0 : p.duration > 0 ? p.duration : track.duration ?? 0,
    position: saved ? saved.position : p.position, playing: saved ? false : p.playing,
  } : null;
  const expected = systemMediaClock.position + (systemMediaClock.playing ? (now - systemMediaClock.at) / 1000 : 0);
  const key = next ? `${next.index}\0${next.entryId}\0${next.trackId}\0${next.title}\0${next.album}\0${next.artist}\0${next.coverArt ?? ''}\0${next.duration}\0${next.playing ? 1 : 0}` : '';
  if (key === systemMediaKey && (!next || Math.abs(next.position - expected) <= 1.5)) return;
  systemMediaKey = key;
  systemMediaClock = { position: next?.position ?? 0, at: now, playing: next?.playing ?? false };
  target.webContents.send('squiggly:media', next);
}
function startMediaControls() {
  if (process.platform === 'linux') {
    try { artDirectory = mkdtempSync(join(app.getPath('temp'), 'squiggly-art-')); } catch { artDirectory = null; }
    void startMpris({
      command: type => type === 'play' ? shellPlay() : transport({ type }), seek: seekTo, volume: percent => transport({ type: 'volume', percent }),
      raise: showMain, quit: () => app.quit(),
      repeat: mode => shellPlayMode({ type: 'repeat', mode }), shuffle: on => shellPlayMode({ type: 'shuffle', on }),
    }, () => { media = null; metrics.record('shell.mpris-unavailable', 0, true); }).then(session => { media = session; updateMedia(); });
  }
  applyMediaKeys();
}

if (primary) app.on('second-instance', () => showMain());
app.whenReady().then(async () => {
  if (!primary) return;
  app.setName('Squiggly Music');
  ensurePortableShortcut();
  const userData = app.getPath('userData');
  settings = new JsonStore(join(userData, 'settings.json'), SettingsFileSchema, defaultSettings());
  windowState = new JsonStore(join(userData, 'window-state.json'), WindowStateSchema, {});
  account = new Account(join(userData, 'account.json'), safeStorage);
  playModes = new JsonStore(join(userData, 'play-modes.json'), PlayModesSchema, playModes.value);
  keptStore = new KeptStore(join(userData, 'kept'));
  lyricsCache = new LyricsCache(join(userData, 'lyrics'));
  coverCache = new CoverCache(join(userData, 'covers'));
  answers = new AnswerStore(join(userData, 'library'), app.getVersion());
  playsStore = new JsonStore(join(userData, 'plays.json'), PlaysFileSchema, playsStore.value, { maxBytes: 256 * 1024, compact: true });
  const [, , , , , , startedRelay] = await Promise.all([
    settings.load(),
    windowState.load(),
    account.load(),
    playModes.load(),
    keptStore.load().catch(() => undefined),
    playsStore.load(),
    startStreamRelay(fetch, {
      cacheDir: join(userData, 'song-cache'),
      // While someone waits on a page or a sleeve: 12 seconds at once, then twice as fast as it
      // plays, so a song can't run dry and a slow connection keeps room for them; background
      // prefetch yields while someone waits. Otherwise, full speed.
      pace: { leadSeconds: 12, speed: 2, when: someoneWaits },
      onEvent: ({ name, ...data }) => remote.event(name, { ...data }, name === 'stream.failed'),
    }).catch(() => null),
  ]);
  relay = startedRelay;
  state.server = { ...state.server, saved: account.saved, canRemember: account.canRemember };
  reports = new PlayReports({
    send: sendReport, away, failed: () => reach.failed(),
    load: () => playsStore.value, save: value => { void playsStore.save({ version: 1, ...value }).catch(() => undefined); },
    changed: count => { state.server = { ...state.server, queuedPlays: count }; broadcast(); },
  });
  state.server = { ...state.server, queuedPlays: reports.size };
  const kept = keptStore;
  keeper = new KeepManager({
    store: kept,
    open: (id, signal) => { const client = server; if (!client) return Promise.reject(new ServerError('Connect to a server first.')); return client.original(id, signal); },
    cover: async id => {
      const client = server;
      if (!client) return null;
      return serverCover(client, id, 600, 'normal', false);
    },
    known: id => knownTracks.get(id),
    limitBytes: () => settings.value.keptLimitMb * MB,
    freeBytes: async () => { const info = await statfs(kept.dir); return info.bavail * info.bsize; },
    away, unreachable: () => reach.failed(),
    inQueue: () => new Set(state.player.queue.filter(track => track.source === 'navidrome').map(track => track.id)),
    changed: () => keptPush(),
  });
  remote.start(userData, { snapshot: () => state, outputDevice: () => settings.value.outputDevice, exclusiveOutput: () => settings.value.exclusiveOutput }, settings.value.diagnostics);
  installHandlers(); loop.enable();
  const windowContents = () => appWindows().map(target => target.webContents);
  keptPush = startKept({ assertSender, windows: windowContents, handle: (channel, task, lane) => handle(channel, task, lane), dir: kept.dir, manager: keeper, store: kept, remember: rememberTracks }).push;
  config = startConfigFolder({ assertSender, windows: windowContents });
  extensions = startExtensions({ configDir: config.dir, assertSender, windows: windowContents, observe: list => remote.extensions(list) });
  protocol.handle('squiggly-art', serveCover);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  createMainWindow();
  createTray();
  startMediaControls();
  void reconnect();
  updates.start();
  await launchPlayer();
  watchHost();
  let sampledAt = performance.now();
  const timer = setInterval(() => {
    const now = performance.now(); const seconds = (now - sampledAt) / 1000; sampledAt = now;
    const anyVisible = appWindows().some(target => target.isVisible());
    if (!anyVisible && !remote.live) { messages = 0; bytes = 0; loop.reset(); return; }
    state.diagnostics = {
      ...state.diagnostics, uptimeSeconds: (now - started) / 1000,
      playerMessagesPerSecond: messages / seconds, playerBytesPerSecond: bytes / seconds,
      pendingCommands: ipcCount, eventLoopDelayMs: Number.isFinite(loop.mean) ? loop.mean / 1e6 : 0,
      processes: [...app.getAppMetrics().map(metric => ({
        name: metric.name ?? metric.type, cpuPercent: metric.cpu.percentCPUUsage,
        memoryMB: metric.memory.workingSetSize / 1024,
      })), ...(host ? [{ name: 'Native audio host', ...hostResources }] : [])],
      operations: metrics.snapshot(),
    };
    messages = 0; bytes = 0; loop.reset();
    if (anyVisible) broadcast();
  }, 1000);
  app.on('before-quit', event => {
    event.preventDefault();
    if (quitting) return;
    // A downloaded update installs as the app quits (updates.ts); the rest of the quit goes on.
    updates.installOnQuit(); updates.stop();
    // Starts the final queue save while the session is still current. Waits at most 1.5 s.
    const saved = settings.value.syncQueue ? queueSync.flush() : Promise.resolve();
    if (server) finalSession = { generation: connectionGeneration, client: server };
    quitting = true; connectionGeneration++; endRadio();
    server = null; knownTracks.clear(); clearInterval(timer); loop.disable(); rejectPending('Application closing.');
    globalShortcut.unregisterAll(); tray?.destroy(); tray = null; media = null;
    if (artDirectory) try { rmSync(artDirectory, { recursive: true, force: true }); } catch { /* Temporary files only. */ }
    const bounded = Promise.race([saved.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1500))]);
    // Downloads stop, and what is kept is written. Files forgotten while queued go now if they can.
    reach.dispose();
    const keptClosed = Promise.race([(async () => { await keeper?.stop(); await keeper?.retryPending(true); })().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1500))]);
    // Also covers a cleanup already in progress during a restart or disconnect.
    const stopped = host ? terminateHost(host) : Promise.resolve();
    config?.close();
    const closed = extensions?.close().catch(() => undefined);
    // Diagnostics builds send what's left; bounded at 1.5 s inside close().
    const reported = stopped.catch(() => undefined).then(() => remote.close());
    void Promise.all([bounded, stopped, closed, keptClosed, reported]).then(() => app.exit(0), () => app.exit(1));
  });
});
app.on('window-all-closed', () => app.quit());

// Keep this export type checked against the public command contract.
export type { PlayerCommand };
