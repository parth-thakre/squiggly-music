import { records } from './records.js';

// The real app, running in the page (try/, built by `npm run build:site`). It loads once the
// page itself has, over a still of the same screen, and the still stays if the app can't start.
// `changed` hears everything the page shows: the room's colours, the song, whether it's playing.
//
// Small and touch screens keep the still, which links to the app on its own page: a scrolling app
// inside a scrolling page is no fun with a thumb.
//
// There it loads all the same, unseen, to play the songs. It has to be ready before the first tap,
// because Safari only lets a page make sound from inside one.
export function startLive({ box, changed }) {
  const frame = box.querySelector('iframe');
  const embeds = matchMedia('(min-width: 60rem) and (hover: hover) and (pointer: fine)').matches;
  const view = { room: null, record: records[0], track: null, playing: false, starting: false, duration: 0, volume: 100, demo: true, live: false, choosing: false, error: null };
  let api = null, wanted = null, settle = 0, timeout;

  const read = () => {
    const now = api.state();
    // A pressed sleeve has already changed the page. Wait for the app to catch up with it.
    if (!now.demo || now.error || wanted && now.track?.albumId === wanted.id) wanted = null;
    if (!wanted) {
      view.room = now.room;
      view.record = now.demo ? records.find(record => record.id === now.track?.albumId) ?? null : null;
    }
    Object.assign(view, { track: now.track, playing: now.playing, starting: now.starting || !!wanted, duration: now.duration, volume: now.volume, demo: now.demo, choosing: now.choosing, error: now.error });
    changed(view);
  };
  const follow = () => {
    clearTimeout(timeout);
    api = frame.contentWindow.squigglySite;
    // A new song arrives a moment before its sleeve's colours do, so take both together.
    api.subscribe(() => { clearTimeout(settle); settle = setTimeout(read, 90); });
    const first = wanted;
    void (first ? api.play(first.id) : api.cue(records[0].id)).then(ok => {
      if (!ok && wanted === first) wanted = null;
      view.live = true;
      if (embeds) { box.dataset.live = ''; frame.inert = false; }
      read();
    });
  };
  const load = () => {
    if (api || (frame.src && !view.error)) return;
    frame.src = frame.dataset.src;
    view.error = null;
    timeout = setTimeout(() => {
      wanted = null;
      view.starting = false;
      view.error = 'The player could not load. Press play to retry.';
      changed(view);
    }, 15000);
  };
  addEventListener('message', event => {
    if (event.origin === location.origin && event.source === frame.contentWindow && event.data === 'squiggly:ready' && !api) follow();
  });
  if (document.readyState === 'complete') load(); else addEventListener('load', load, { once: true });

  return {
    embeds,
    // Presses a sleeve: the page changes at once, and the app plays the record.
    play(record) {
      if (!view.demo) return;
      load();
      view.error = null; view.record = record; view.room = record.room;
      wanted = record; view.starting = true;
      if (api) void api.play(record.id).then(ok => { if (!ok && wanted === record) { wanted = null; read(); } });
      changed(view);
    },
    toggle() { if (api && (view.track || !view.demo)) api.toggle(); else this.play(view.record ?? records[0]); },
    levels: count => view.playing && api ? api.levels(count) : null,
    seek: seconds => api?.seek(seconds),
    volume: percent => api?.volume(percent),
    chooseServer: on => api?.chooseServer(on),
    position: () => api ? api.position() : 0,
  };
}

export const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
