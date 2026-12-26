import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { isStation } from '../../../../../packages/core/stations';
import type { LyricLine, LyricWord, Lyrics as LyricsData, Track } from '../../../../../packages/core/contracts';
import { timeWords } from '../../../../../packages/lyrics/words';
import { api, useKept, useResource } from './library';
import { current, getPlayer, livePosition, player, usePlayer } from './player';
import { nav, useRoute } from './route';
import { updateSettings, useSettings } from './settings';
import { reducedMotion } from './theme';
import { splitTitle, useWide } from './ui';

// Lines and words light a moment early, so the change lands as the singing starts rather than just after.
const LEAD = .1;
// After the listener scrolls, the sheet leaves the scroll alone this long.
const BROWSE_MS = 4000;
// Where the current line sits, as a share of the view's height from its top.
const FOLLOW_AT = .32;

// The lyric sheet. Synced lyrics are big lines in ink: the current line's words fill in as
// they're sung, lines around it are dimmer, and the sheet keeps the current line a third of the
// way down unless the listener has just scrolled. Clicking a synced line seeks to it. The
// accent colour is never used for the words.
export function Lyrics({ compact = false }: { compact?: boolean }) {
  const track = usePlayer(current);
  if (!track) return <p className="status">Play a song to see its lyrics.</p>;
  if (isStation(track)) return <p className="status">Radio stations have no lyrics here.</p>;
  return <LyricSheet key={track.id} track={track} compact={compact} />;
}

// The last line that has started by `now`. Synced lines are in time order.
function lineAt(lines: readonly LyricLine[], now: number) {
  let low = 0, high = lines.length - 1, at = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((lines[mid].start ?? Infinity) <= now) { at = mid; low = mid + 1; } else high = mid - 1;
  }
  return at;
}
// How far a word has been sung, 0 to 1. Whole words only under reduced motion.
function progressOf(word: LyricWord, now: number, whole: boolean) {
  if (whole || word.end <= word.start) return now >= word.start ? 1 : 0;
  return Math.round(Math.min(1, Math.max(0, (now - word.start) / (word.end - word.start))) * 1000) / 1000;
}
// The element that scrolls the sheet: the page on desktop, the sheet itself on a phone.
function scrollerOf(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

// A song's lyrics, shared by the sheet and the deck (one lookup for both).
const desktopLyrics = typeof window !== 'undefined' && Boolean(window.squiggly);
function useLyrics(track: Track) {
  const { lyricsLookup } = useSettings();
  const key = `lyrics:${track.id}:${lyricsLookup}`;
  const query = { id: track.id, title: track.title, artist: track.artist, album: track.album, duration: track.duration };
  // The desktop serves lyrics directly from main's LyricsCache (AnswerStore never holds lyrics);
  // the Android app keeps them in its stored answer cache.
  const result = desktopLyrics
    ? useResource(key, () => api.lyrics(query, lyricsLookup))
    : useKept(key, from => from.lyrics(query, lyricsLookup));
  const raw = result?.ok ? result.value : null;
  // Lyrics from an older bridge may lack word times; complete them the same way the server does.
  const lyrics = useMemo((): LyricsData | null => raw && raw.wordTiming === undefined ? { ...raw, ...timeWords(raw) } : raw, [raw]);
  return { result, lyrics, lyricsLookup };
}

function LyricSheet({ track, compact }: { track: Track; compact: boolean }) {
  const { result, lyrics, lyricsLookup } = useLyrics(track);
  const playing = usePlayer(s => s.playing);
  // Only a paused position matters here; while playing, the loop below reads the live clock.
  const pausedAt = usePlayer(s => s.playing ? -1 : s.position);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [active, setActive] = useState(-1);
  const [browsing, setBrowsing] = useState(false);
  const browseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const browse = () => {
    clearTimeout(browseTimer.current);
    browseTimer.current = setTimeout(() => setBrowsing(false), BROWSE_MS);
    setBrowsing(true);
  };
  useEffect(() => () => clearTimeout(browseTimer.current), []);

  // Fade the top edge under the header only once the page has scrolled past the title, so the song
  // name at the top of the sheet stays crisp and uncut at scrollTop === 0.
  useEffect(() => {
    if (compact) return;
    const el = root.current;
    const view = el?.closest<HTMLElement>('.page');
    if (!el || !view) return;
    const sync = () => { el.classList.toggle('scrolled', view.scrollTop > 8); };
    sync();
    view.addEventListener('scroll', sync, { passive: true });
    return () => { view.removeEventListener('scroll', sync); };
  }, [compact]);

  // One animation frame loop while playing and visible. It picks the current line (a React
  // update only when the line changes) and writes each of its words' progress straight to the
  // word spans as --p and data-progress. Paused, it paints once.
  useEffect(() => {
    const ol = list.current;
    if (!lyrics?.synced || !ol) { setActive(-1); return; }
    const lines = lyrics.lines;
    let frame = 0, shown = -2, spans: HTMLElement[] = [], values: number[] = [];
    const clear = () => {
      for (const span of spans) { span.style.removeProperty('--p'); delete span.dataset.progress; }
    };
    const paint = () => {
      frame = 0;
      const now = livePosition() + LEAD;
      const at = lineAt(lines, now);
      if (at !== shown) {
        clear();
        shown = at; values = [];
        spans = at >= 0 ? Array.from(ol.children[at]?.querySelectorAll<HTMLElement>('.word') ?? []) : [];
        setActive(at);
      }
      const words = at >= 0 ? lines[at].words : undefined;
      if (words) {
        const whole = reducedMotion.matches;
        for (let k = 0; k < words.length && k < spans.length; k++) {
          const p = progressOf(words[k], now, whole);
          if (p === values[k]) continue;
          values[k] = p;
          spans[k].style.setProperty('--p', String(p));
          spans[k].dataset.progress = String(p);
        }
      }
      if (playing && !document.hidden) frame = requestAnimationFrame(paint);
    };
    paint();
    const wake = () => { if (!frame && !document.hidden) paint(); };
    document.addEventListener('visibilitychange', wake);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('visibilitychange', wake); clear(); };
  }, [lyrics, playing, pausedAt]);

  // Keep the current line a third of the way down, unless the listener is looking around.
  useEffect(() => {
    if (active < 0 || browsing) return;
    const line = list.current?.children[active] as HTMLElement | undefined;
    const view = line && scrollerOf(line);
    if (!line || !view) return;
    const top = view.scrollTop + line.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientHeight * FOLLOW_AT;
    view.scrollTo({ top: Math.max(0, top), behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }, [active, browsing]);

  const seek = useCallback((start: number) => {
    clearTimeout(browseTimer.current);
    setBrowsing(false);
    player.seek(start);
    if (!getPlayer().playing) player.toggle();
  }, []);

  const name = splitTitle(track.title, track.album).main;
  const empty = !!result?.ok && !lyrics;
  return <div ref={root} className={`lyrics${compact ? ' compact' : ''}${browsing ? ' browsing' : ''}${empty ? ' empty' : ''}`} onWheel={browse} onTouchMove={browse}>
    {!compact && <header className="lyrics-head"><h1>{name}</h1><p>{track.artist}</p></header>}
    {!result ? <p className="status loading">Finding the words</p>
      : !result.ok ? <p className="status">{result.error}</p>
      : !lyrics ? <div className="lyrics-none">
          <p className="status">No lyrics for this song{lyricsLookup ? ', on your server or on LRCLIB.' : ' on your server.'}</p>
          {!lyricsLookup && <p className="note"><button type="button" className="link" onClick={() => void updateSettings({ lyricsLookup: true })}>
            Look up lyrics on LRCLIB</button></p>}
        </div>
      : <>
        <ol className={`lyric-lines${lyrics.synced ? ' synced' : ''}`} ref={list}>
          {lyrics.lines.map((line, i) => <Line key={i} index={i} line={line} synced={lyrics.synced} onSeek={seek}
            state={!lyrics.synced ? '' : `${i === active ? 'current' : i < active ? 'past' : ''}${Math.abs(i - active) > 2 ? ' far' : ''}`.trim()} />)}
        </ol>
        <p className="lyrics-source">
          {lyrics.source === 'lrclib' && <>Lyrics from LRCLIB. <button type="button" className="link" onClick={() => nav.go({ view: 'settings' })}>Settings</button></>}
          {lyrics.source !== 'lrclib' && !lyrics.synced && 'These lyrics are not timed to the song.'}
        </p>
      </>}
  </div>;
}

// One line. Its words are spans (class "word", data-word = their index) with the space after each
// word left outside, so the fill covers only the letters. Only the class changes as the song plays.
const Line = memo(function Line({ index, line, synced, state, onSeek }: {
  index: number; line: LyricLine; synced: boolean; state: string; onSeek: (start: number) => void;
}) {
  const words = synced && line.words?.length ? line.words.map((word, k) => {
    const [, text, space] = /^([\s\S]*?)(\s*)$/.exec(word.text)!;
    return <Fragment key={k}><span className="word" data-word={k}>{text}</span>{space}</Fragment>;
  }) : line.text;
  return <li data-line={index} className={state || undefined}>
    {synced && line.start !== null && line.text
      ? <button type="button" onClick={() => onSeek(line.start!)}>{words}</button>
      : line.text || <span aria-hidden="true">&nbsp;</span>}
  </li>;
});

// The deck's lyrics: in the room the deck has spare over its controls, the synced lines around the
// one being sung, that line in ink and centred. Clicking opens the lyric sheet. Nothing shows while
// the sheet is open, for a station, for lyrics that aren't timed, or without room for three lines.
// `spare` is that room's height.
export function DeckLyrics({ spare }: { spare: number }) {
  const track = usePlayer(current);
  const route = useRoute();
  // A phone's deck has no room for them (app.css), so they aren't looked up or followed there.
  const wide = useWide();
  if (!wide || !track || isStation(track) || route.view === 'lyrics') return null;
  return <DeckLines key={track.id} track={track} spare={spare} />;
}
// The synced line being sung, looked at again when the next one is due to start rather than every
// frame: a song plays for minutes and its lines change every few seconds. While playing it also
// looks every CHECK_MS, so a seek shows its line that soon. A React update only when it changes.
// `ends`: past a line's end (where the lyrics give one) none is being sung until the next starts,
// so the mini player's one line goes quiet through an instrumental break. The deck keeps the last
// line lit, with the lines around it to place it.
const CHECK_MS = 250;
function useLineNow(synced: readonly LyricLine[] | null, playing: boolean, pausedAt: number, ends = false) {
  const [active, setActive] = useState(-1);
  useEffect(() => {
    if (!synced) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      timer = undefined;
      const now = livePosition() + LEAD;
      const at = lineAt(synced, now);
      const end = ends ? synced[at]?.end ?? null : null;
      const over = end !== null && now >= end;
      setActive(over ? -1 : at);
      if (!playing || document.hidden) return;
      const due = [synced[at + 1]?.start ?? null, over ? null : end].filter((time): time is number => time !== null);
      timer = setTimeout(check, due.length ? Math.min(CHECK_MS, Math.max(0, (Math.min(...due) - now) * 1000) + 5) : CHECK_MS);
    };
    check();
    const wake = () => { if (!timer && !document.hidden) check(); };
    document.addEventListener('visibilitychange', wake);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', wake); };
  }, [synced, playing, pausedAt, ends]);
  return active;
}

// The mini player's one line: the synced line being sung, nothing between lines or before the
// first, and nothing at all for a station or lyrics that aren't timed. It's there to glance at,
// so assistive tech isn't told each line; the lyric sheet in the full window has them all. With
// word times it fills word by word as the sheet does: while the line is sung (and only then), each
// word's progress goes straight to its span as --p once a frame, and nothing re-renders. Once the
// last word is full it looks only every CHECK_MS, so a seek back into the line fills it again.
export function SungLine({ track }: { track: Track }) {
  const { lyrics } = useLyrics(track);
  const playing = usePlayer(s => s.playing);
  const pausedAt = usePlayer(s => s.playing ? -1 : s.position);
  const synced = !isStation(track) && lyrics?.synced ? lyrics.lines : null;
  // A line goes when it ends only where the lyrics timed their words: otherwise its end is an
  // estimate from its words (timeWords), and a slow song holds a line well past it.
  const active = useLineNow(synced, playing, pausedAt, lyrics?.wordTiming === 'exact');
  const line = synced?.[active];
  const words = line?.words?.length ? line.words : null;
  const box = useRef<HTMLSpanElement>(null);
  const shelf = useRef<HTMLParagraphElement>(null);
  // A new line scrolls in from below as the last one scrolls out above (app.css). The last one is
  // kept, as it was sung, until its way out has played; reduced motion simply swaps them.
  const [shown, setShown] = useState<{ index: number; line: LyricLine | undefined }>({ index: active, line });
  const [leaving, setLeaving] = useState<{ index: number; line: LyricLine } | null>(null);
  if (shown.index !== active) {
    setShown({ index: active, line });
    setLeaving(shown.line?.text && !reducedMotion.matches ? { index: shown.index, line: shown.line } : null);
  }
  useEffect(() => {
    const element = box.current;
    if (!words || !element) return;
    const spans = Array.from(element.querySelectorAll<HTMLElement>('.word'));
    const values: number[] = [];
    let frame = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const paint = () => {
      frame = 0; timer = undefined;
      const now = livePosition() + LEAD, whole = reducedMotion.matches;
      let sung = true;
      for (let k = 0; k < words.length && k < spans.length; k++) {
        const p = progressOf(words[k], now, whole);
        if (p < 1) sung = false;
        if (p === values[k]) continue;
        values[k] = p;
        spans[k].style.setProperty('--p', String(p));
      }
      if (!playing || document.hidden) return;
      if (sung) timer = setTimeout(paint, CHECK_MS); else frame = requestAnimationFrame(paint);
    };
    paint();
    const wake = () => { if (!frame && !timer && !document.hidden) paint(); };
    document.addEventListener('visibilitychange', wake);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); document.removeEventListener('visibilitychange', wake); };
  }, [words, playing, pausedAt]);
  // The line is cut short here rather than by a clamp: Chromium paints a clamped line's hidden
  // lines under the clipped box, whose tall marks and headline show as specks in the padding kept
  // for this line's own marks (app.css), and draws its ellipsis in the timed words' transparent
  // colour. Again whenever the room changes, or a font arrives.
  useLayoutEffect(() => {
    const element = shelf.current;
    if (!element) return;
    // The row may be shorter than its lines when the window is too short for every line (app.css):
    // then fewer show, or none.
    // The lines' own box gets as many lines as show (--lines), so a line still sits in the middle.
    const trim = () => {
      const fit = Math.floor((element.clientHeight + 2) / parseFloat(getComputedStyle(element).lineHeight));
      const room = parseFloat(getComputedStyle(element.parentElement ?? element).getPropertyValue('--lines')) || 1;
      element.style.visibility = fit > 0 ? '' : 'hidden';
      element.style.setProperty('--lines', String(Math.max(1, Math.min(room, fit))));
      for (const each of element.children) hideOverflow(each as HTMLElement, fit);
    };
    trim();
    const watch = new ResizeObserver(trim);
    watch.observe(element);
    document.fonts.addEventListener('loadingdone', trim);
    return () => { watch.disconnect(); document.fonts.removeEventListener('loadingdone', trim); };
  }, [active, leaving, synced]);
  if (!synced) return null;
  const text = line?.text ?? '';
  return <p ref={shelf} className="mini-lyric" aria-hidden="true" title={text || undefined}>
    {leaving && <span key={`leaving-${leaving.index}`} className="leaving" onAnimationEnd={() => setLeaving(null)}>{sungWords(leaving.line, true)}</span>}
    <span key={active} ref={box}>{sungWords(line, false)}</span>
  </p>;
}
// Cuts a line short past the lines its box allows (--lines in app.css, or `fit` when its row is
// shorter): the words past them are hidden, and the last one shown is marked for an ellipsis, with
// room left for it. A line cut short fills its lines rather than balancing them, or it would be
// balanced over more lines than show.
function hideOverflow(line: HTMLElement, fit: number) {
  const words = Array.from(line.children) as HTMLElement[];
  for (const word of words) { word.style.visibility = ''; word.classList.remove('cut'); }
  line.classList.remove('long');
  const style = getComputedStyle(line);
  const lines = Math.min(parseFloat(style.getPropertyValue('--lines')), fit), height = parseFloat(style.lineHeight);
  if (!words.length || !(lines > 0) || !(height > 0)) return;
  const past = (word: HTMLElement) => word.offsetTop > words[0].offsetTop + (lines - .5) * height;
  if (!words.some(past)) return;
  line.classList.add('long');
  // Filling the lines may be enough on its own.
  let shown = words.findIndex(past) - 1;
  if (shown < 0) return;
  const room = parseFloat(style.fontSize), right = line.clientWidth;
  while (shown > 0 && words[shown].offsetLeft + words[shown].offsetWidth + room > right) shown--;
  words.forEach((word, k) => { if (k > shown) word.style.visibility = 'hidden'; });
  words[shown]?.classList.add('cut');
}
// A line's words as spans: for the fill (--p) where the lyrics time them, all of them full for a
// line already sung, and plain where they don't, so those past the clamp can go (hideOverflow).
// Plain ones are split as the language breaks lines: at a hyphen too, and between the words of a
// language written without spaces, so no span runs on past a line break.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
function sungWords(line: LyricLine | undefined, sung: boolean) {
  if (!line?.words?.length) return Array.from(segmenter.segment(line?.text ?? ''), ({ segment }, k) => /^\s+$/.test(segment) ? segment : <span key={k}>{segment}</span>);
  return line.words.map((word, k) => {
    const [, said, space] = /^([\s\S]*?)(\s*)$/.exec(word.text)!;
    return <Fragment key={k}><span className="word" style={sung ? { '--p': 1 } as CSSProperties : undefined}>{said}</span>{space}</Fragment>;
  });
}

// EDGE: what the fade at the foot of `.deck-lyrics` (app.css) covers, less a line's own padding.
const ROOM_LINES = 3, GAP = 18, EDGE = 6;
function DeckLines({ track, spare }: { track: Track; spare: number }) {
  const { lyrics } = useLyrics(track);
  const playing = usePlayer(s => s.playing);
  const pausedAt = usePlayer(s => s.playing ? -1 : s.position);
  const box = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [room, setRoom] = useState(false);
  const synced = lyrics?.synced ? lyrics.lines : null;

  const active = useLineNow(synced, playing, pausedAt);

  // Whether three lines fit, and the list moved so the current line sits a little above the
  // middle. Early on the first line stays at the top (GAP below the stars) rather than leaving
  // the room above empty. A line shows whole or not at all, fading as a line toward the foot, so
  // the edges never cut through its words; the current one always shows.
  useLayoutEffect(() => {
    const view = box.current, ol = list.current;
    if (!view || !ol) return;
    const place = () => {
      const line = ol.children[Math.max(0, active)] as HTMLElement | undefined;
      const height = (ol.children[0] as HTMLElement | undefined)?.offsetHeight ?? Infinity;
      const need = GAP + height * ROOM_LINES;
      // Past `.deck-lyrics:not(.no-room)`'s 10px bottom margin (app.css), with small hysteresis so
      // hovering near the threshold never oscillates between showing and hiding on every frame.
      setRoom(was => spare >= need + (was ? 8 : 12));
      if (!line) return;
      // The first line with room above the current one starts the list, so none is left cut or a gap.
      const lines = Array.from(ol.children as HTMLCollectionOf<HTMLElement>);
      const above = line.offsetTop + line.offsetHeight / 2 - view.clientHeight * .42;
      const first = lines.find(li => li === line || li.offsetTop >= above)!;
      const shift = GAP - first.offsetTop;
      const shown = lines.map(li => {
        const top = li.offsetTop + shift, foot = top + li.offsetHeight;
        if (li === line) return 1;
        if (top < GAP || foot > view.clientHeight - EDGE) return 0;
        return Math.min(1, 1.5 - (top + foot) / 2 / view.clientHeight);
      });
      lines.forEach((li, k) => { li.style.opacity = String(shown[k]); });
      ol.style.transform = `translateY(${shift}px)`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(view);
    return () => observer.disconnect();
  }, [active, synced, spare, room]);

  if (!synced) return null;
  return <button ref={box} type="button" className={`deck-lyrics${room ? "" : " no-room"}`} aria-label="Open the lyrics" onClick={() => nav.go({ view: 'lyrics' })}>
    <ol ref={list} aria-hidden="true">
      {synced.map((line, i) => <li key={i} className={i === active ? 'current' : undefined}>{line.text || '\u00a0'}</li>)}
    </ol>
  </button>;
}

