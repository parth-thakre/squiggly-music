import { records } from './records.js';
import { startLive } from './live.js';

export { records };

const $ = (selector, root = document) => root.querySelector(selector);
export const still = matchMedia('(prefers-reduced-motion: reduce)');

// The live app and the few controls the page has: play buttons, the song's name, the link to a
// server of one's own. `changed` hears each new state after they have been brought up to date.
export function stage(changed) {
  const BANDS = 8, heights = new Float32Array(BANDS);
  let view = { record: records[0], track: null, playing: false, starting: false }, last = 0;
  const choose = $('[data-choose]');
  const show = next => {
    view = next;
    const waiting = next.starting && !next.playing;
    const title = waiting && next.record ? next.record.title : next.track?.title ?? (next.demo ? records[0].title : 'Choose a song in the player');
    const artist = next.error || (waiting ? next.demo ? 'Waiting for the demo server' : 'Starting' : next.track?.artist ?? (next.demo ? records[0].artist : ''));
    if ($('[data-title]').textContent !== title) $('[data-title]').textContent = title;
    if ($('[data-artist]').textContent !== artist) $('[data-artist]').textContent = artist;
    const empty = !next.demo && !next.track;
    $('[data-disc]').disabled = empty;
    $('[data-seek] input').disabled = !next.track;
    for (const node of document.querySelectorAll('[data-play]')) {
      node.disabled = empty;
      node.setAttribute('aria-label', next.playing ? 'Pause' : 'Play');
      $('use', node).setAttribute('href', next.playing ? '#pause' : '#play');
      node.classList.toggle('waiting', waiting);
    }
    document.documentElement.classList.toggle('playing', next.playing);
    choose.hidden = !next.live || !live.embeds;
    const action = next.choosing || !next.demo ? 'Back to the demo' : 'Connect your own server';
    if (choose.textContent !== action) choose.textContent = action;
    changed(next);
  };
  const live = startLive({ box: $('[data-live-box]'), changed: show });
  for (const node of document.querySelectorAll('[data-play]')) node.addEventListener('click', () => live.toggle());
  choose.addEventListener('click', () => live.chooseServer(!view.choosing && view.demo));

  return {
    get view() { return view; },
    embeds: live.embeds, position: live.position, seek: live.seek, toggle: () => live.toggle(),
    // Pressing the record that's on pauses it.
    press(record) {
      if (view.record === record && view.starting) return;
      if (view.record === record && view.track) live.toggle();
      else live.play(record);
    },
    // Eight heights, 0 to 1, bass first: quick to rise, slow to fall. They shiver while a song loads.
    levels(now) {
      if (still.matches) return heights.fill(0);
      const dt = Math.min(.1, (now - last) / 1000), heard = live.levels(BANDS); last = now;
      for (let i = 0; i < BANDS; i++) {
        const to = heard ? heard[i] : view.starting && !view.playing ? .2 + .16 * Math.sin(now / 80 + i * 1.7) : 0;
        heights[i] += (to - heights[i]) * (1 - Math.exp(-dt * (to > heights[i] ? 26 : 7)));
      }
      return heights;
    },
  };
}
