import { elements } from './bridge/directInstall';
import { current, getPlayer, livePosition, player, subscribePlayer } from './app/player';
import { api, albumDetail, onLibraryReset } from './app/library';
import './main';
import './site.css';

// The website's copy of the app (`npm run build:site`, output in site/try/). On its own page it's
// just the app. Inside the front page (?embed=1), window.squigglySite lets site/live.js follow the
// player and drive it, so the page around the app takes the room's colours too.

export interface SiteState {
  // The room's CSS variables, whatever set them: the sleeve, or a theme picked with Ctrl+K.
  room: Record<string, string>;
  track: { id: string; albumId: string | null; title: string; artist: string; album: string; cover: string } | null;
  playing: boolean; starting: boolean; duration: number; volume: number;
  // On the shared demo server, rather than one the visitor connected.
  demo: boolean; choosing: boolean; error: string | null;
}
export interface SiteApi {
  state(): SiteState;
  position(): number;
  subscribe(listener: () => void): () => void;
  cue(albumId: string): Promise<boolean>;
  play(albumId: string): Promise<boolean>;
  toggle(): void;
  seek(seconds: number): void;
  volume(percent: number): void;
  chooseServer(on: boolean): void;
  // How loud the song is right now, 0 to 1, in `count` ranges from bass to treble. Null until heard.
  levels(count: number): number[] | null;
}
declare global { interface Window { squigglySite?: SiteApi } }

const ROOM = ['--ground', '--deck', '--ink', '--soft', '--accent', '--accent-text', '--line', '--line-strong', '--wash'];
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(listener => listener());

let asked = 0;
onLibraryReset(() => { asked++; });
const onDemo = () => getPlayer().connected && !getPlayer().pageConnection;

// The analyser sits between the audio elements and the speakers, so an element only goes through
// it once the audio context is known to run: a suspended one would silence the song.
let analyser: AnalyserNode | null = null, bins = new Uint8Array(0);
const routed = new WeakSet<HTMLAudioElement>();
function listen() {
  if (!analyser) {
    const context = new AudioContext();
    analyser = context.createAnalyser();
    analyser.fftSize = 1024; analyser.smoothingTimeConstant = .72;
    analyser.connect(context.destination);
    bins = new Uint8Array(analyser.frequencyBinCount);
  }
  return { analyser, context: analyser.context as AudioContext };
}
for (const element of elements) element.addEventListener('playing', async () => {
  try {
    const { analyser, context } = listen();
    await context.resume();
    if (context.state !== 'running' || routed.has(element)) return;
    routed.add(element);
    context.createMediaElementSource(element).connect(analyser);
  } catch { /* The song plays on, and the page doesn't move to it. */ }
});
// A phone stops the context while the page is away, and with it any song that goes through it.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void (analyser?.context as AudioContext | undefined)?.resume().catch(() => undefined); });

// Safari on a phone only lets a page make sound from inside a tap, and the song's address may
// arrive after it. An element loaded during a tap, even with nothing in it, may play later.
function claimTap(changingRecord = false) {
  for (const element of elements) {
    // A cued track has a URL but hasn't loaded yet. Never interrupt a pending play.
    const cued = element.paused && element.preload === 'none' && element.readyState === HTMLMediaElement.HAVE_NOTHING;
    if (!element.src || (changingRecord && cued && !getPlayer().starting)) element.load();
  }
  try { void listen().context.resume().catch(() => undefined); } catch { /* No Web Audio here. */ }
}
function levels(count: number) {
  if (!analyser || !elements.some(element => routed.has(element) && !element.paused)) return null;
  analyser.getByteFrequencyData(bins);
  const hertz = analyser.context.sampleRate / analyser.fftSize, low = 45, high = 9000;
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor(low * (high / low) ** (i / count) / hertz), to = Math.max(from + 1, Math.ceil(low * (high / low) ** ((i + 1) / count) / hertz));
    let sum = 0;
    for (let bin = from; bin < to; bin++) sum += bins[bin] / 255;
    return Math.min(1, (sum / (to - from)) ** 1.6 * (1 + i / count * .8));
  });
}

if (new URLSearchParams(location.search).get('embed') === '1') {
  window.squigglySite = {
    state() {
      const s = getPlayer(), track = current(s), room = document.querySelector<HTMLElement>('.room');
      return {
        room: room ? Object.fromEntries(ROOM.map(name => [name, room.style.getPropertyValue(name).trim()])) : {},
        track: track ? { id: track.id, albumId: track.albumId ?? null, title: track.title, artist: track.artist, album: track.album, cover: track.coverArt ? api.coverUrl(track.coverArt, 160) : '' } : null,
        playing: s.playing, starting: s.starting, duration: s.duration, volume: s.volume, demo: onDemo(), choosing: s.choosingServer, error: s.error,
      };
    },
    position: livePosition,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async cue(albumId) {
      if (!onDemo()) return false;
      const mine = asked;
      const result = await albumDetail(albumId);
      if (mine !== asked || !result.ok || !result.value.tracks.length) return false;
      player.cue(result.value.tracks, 0);
      return true;
    },
    async play(albumId) {
      if (!onDemo()) return false;
      claimTap(true);
      const mine = ++asked;
      const result = await albumDetail(albumId);
      if (mine !== asked) return true;
      if (!result.ok) { player.showError(result.error); return false; }
      return player.play(result.value.tracks, 0);
    },
    toggle() { if (!getPlayer().starting) { claimTap(); player.toggle(); } },
    seek: seconds => player.seek(seconds),
    volume: percent => player.volume(percent),
    chooseServer(on) {
      if (getPlayer().pageConnection) void player.disconnect();
      else player.chooseServer(on);
    },
    levels,
  };
  subscribePlayer(changed);

  // Until someone presses something in the app, the wheel scrolls the page around it (site.css).
  const html = document.documentElement;
  html.dataset.untouched = '';
  for (const type of ['pointerdown', 'keydown'] as const) addEventListener(type, () => { delete html.dataset.untouched; }, { capture: true, once: true });

  // The sleeve's colours arrive a moment after its song does.
  const watch = () => {
    const room = document.querySelector('.room');
    // Not requestAnimationFrame: Safari runs that once in ten seconds while the frame is out of sight.
    if (!room) { setTimeout(watch, 30); return; }
    new MutationObserver(changed).observe(room, { attributes: true, attributeFilter: ['style'] });
    parent.postMessage('squiggly:ready', location.origin);
  };
  watch();
}
