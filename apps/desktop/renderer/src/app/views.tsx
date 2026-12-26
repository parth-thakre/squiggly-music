import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode, type RefObject } from 'react';
import type { Album, AlbumListType, Artist, Playlist, Result, Track, TrackSort } from '../../../../../packages/core/contracts';
import type { ArtistInfo, DiscTitle, Genre } from '../../../../../packages/core/contracts';
import type { RadioStation } from '../../../../../packages/core/contracts';
import { isStation, stationTrack } from '../../../../../packages/core/stations';
import { sinkSentence } from '../../../../../packages/core/sinks';
import { addedRuns } from '../../../../../packages/core/autoplay';
import { api, cachedGenreCovers, drop, load, onInvalidate, onLibraryReset, playlistEditor, subscribeGenreCovers, useKept, useLibraryEpoch, usePlaylist, useResource, type PlaylistView, invalidate } from './library';
import { buildMixes, knownDecades, libraryDecades, mixById, mixTracks, type Mix } from './mixes';
import { current, outputDescription, player, playRequests, usePlayer } from './player';
import { isStarred, setStarred, useFavoritesVersion } from './favorites';
import { createPlaylist, openMenu, playTarget, tracksOf } from './menu';
import { showNowPlaying } from './nowPlaying';
import { Credits } from './credits';
import { activeDrag, canDrag, carriesItems, dropOnPlaylist, dropOnQueue, refuseDrop, startDrag, useDropTarget, useSpringOpen } from './drag';
import { FitTitle, formatBytes, formatTrackSpec, OrderMenu, type OrderOption } from './editorial';
import { morph, nav, useRoute } from './route';
import { diagnosticsBuilt, updateSettings, useSettings, useSettingsError } from './settings';
import { PLAY_COUNTS_AT, type PlayCountsAt } from '../../../../../packages/core/plays';
import { STREAM_QUALITIES, type StreamQuality } from '../../../../../packages/core/streamQuality';
import { Lyrics } from './lyrics';
import { discPlaces, TrackTable, type Mover, type TrackGroup } from './TrackTable';
import { Cover, Glyph, kHz, length, plural, shuffled, splitTitle, Status, Wave } from './ui';
import { KeySettings } from './commands/KeySettings';
import { ExtensionsSettings, ExtensionSections } from './extensions';
import { ThemeSettings } from './theme/ThemeSettings';
import { nameColour } from './palette';
import { ArtistRoom, blankPicture, hasNoPicture, isPlain, LeadRoom, noPicture, pictureUrl, type Seen, SleeveRoom, sleevesOf, StripRoom, StripSleeve, wantsNoPicture } from './artistRoom';
import { RatingStars, ratingOf } from './ratings';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { ChevronRight, List, MoreHorizontal, Plus, Radio as RadioIcon, Shuffle as ShuffleIcon } from 'lucide-react';
import type { SearchOptions, SearchResults } from '../../../../../packages/core/contracts';
import { clearSearches, dropFocusRequest, focusWaiting, onFocusFirstResult, rememberSearch, useRecentSearches } from './searches';
import { exportM3u } from './exports';
import { SharesSettings } from './share';
import { ContainerMark, KeepButton, KeptSection, KeptSettings } from './kept';
import { keptSupported } from './keptState';

// Tag the touched sleeve so it travels to the page it opens (see transition() in route.ts).
const travel = (id: string, target: EventTarget) => {
  morph.id = id;
  document.querySelectorAll('.morph').forEach(element => element.classList.remove('morph'));
  (target as HTMLElement).querySelector('.cover')?.classList.add('morph');
};
function Pending<T>({ result, children, waiting }: { result: Result<T> | undefined; children(value: T): ReactNode; waiting: string }) {
  if (!result) return <p className="status loading">{waiting}</p>;
  if (!result.ok) return <Status>{result.error}</Status>;
  return <>{children(result.value)}</>;
}

// `onDeck`: this record is the one playing, so the deck already shows its sleeve and the page's
// cover folds away (desktop only; a phone's deck is a strip).
function Head({ title, qualifier, cover, kind, onDeck = false, children }: { title: string; qualifier?: string; cover?: ReactNode; kind?: string; onDeck?: boolean; children?: ReactNode }) {
  return <header className={`head${cover ? ' with-cover' : ''}${kind ? ' feature' : ''}${onDeck ? ' on-deck' : ''}`}>
    {cover}
    <div className="head-text">
      {kind && <p className="kind">{kind}</p>}
      <h1 className={title.length > 28 ? 'long' : undefined}>{title}</h1>
      {qualifier && <p className="qualifier">{qualifier}</p>}
      {children}
    </div>
  </header>;
}
// `playingHere`: a song from this record is on the deck, so the button pauses and resumes it, as the
// deck's own does, rather than starting the record over.
function Actions({ tracks, children, playingHere = false }: { tracks: Track[] | null; children?: ReactNode; playingHere?: boolean }) {
  const pauses = usePlayer(s => playingHere && s.playing);
  return <div className="actions">
    <button type="button" className="play-action" disabled={!tracks?.length} onClick={() => { if (playingHere) void player.toggle(); else if (tracks) void player.play(tracks, 0).then(showNowPlaying); }}>
      <span className="disc"><Glyph kind={pauses ? 'pause' : 'play'} /></span><span className="action-label">{pauses ? 'Pause' : playingHere ? 'Resume' : 'Play'}</span>
    </button>
    <button type="button" className="text-button icon-action" title="Shuffle" disabled={!tracks?.length} onClick={() => tracks && void player.play(shuffled(tracks), 0).then(showNowPlaying)}><ShuffleIcon aria-hidden="true" /><span className="action-label">Shuffle</span></button>
    {children}
  </div>;
}

// Long lists ---------------------------------------------------------------------------
// Records and Artists can run to thousands of entries. They render only the rows near the
// visible part of the page, with padding standing in for the rest, so the page's size in
// memory stays flat however large the library is.

// The rows [first, last) of a list whose row tops are `offsets` (one more entry than rows,
// the last being the total height) that fall within a screen or so of the viewport.
function useVisibleRows(list: RefObject<HTMLElement | null>, offsets: number[]): [number, number] {
  const rows = offsets.length - 1;
  const [range, setRange] = useState<[number, number]>([0, Math.min(rows, 12)]);
  useLayoutEffect(() => {
    const scroller = nav.scroller, element = list.current;
    if (!scroller || !element) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const from = -top - scroller.clientHeight, to = -top + scroller.clientHeight * 2;
      let first = 0, high = rows;
      while (first < high) { const mid = (first + high) >> 1; if (offsets[mid + 1] <= from) first = mid + 1; else high = mid; }
      let last = first;
      while (last < rows && offsets[last] < to) last++;
      setRange(r => r[0] === first && r[1] === last ? r : [first, last]);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    scroller.addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(frame); scroller.removeEventListener('scroll', schedule); removeEventListener('resize', schedule); };
  }, [offsets]);
  return [Math.min(range[0], rows), Math.min(range[1], rows)];
}

// Records and Songs load a page at a time as the list nears its end. The pages loaded outlive
// the page itself, so coming Back renders the same entries at once and the scroll offset has
// somewhere to land. `request` names a page for the library cache and fetches it.
interface Paged<T> { items: T[]; count: number; done: boolean; busy: boolean; error: string | null; seed: number; keys: string[] }
const paged = new Map<string, Paged<{ id: string }>>();
const dropped = new Set<() => void>();
// A page can land after the list that asked for it was left and shown again (a search tab
// switched away from and back), so every list showing it redraws, not only the one that asked.
const landed = new Set<(list: string) => void>();
onLibraryReset(() => paged.clear());
// A list with a page the library has since invalidated is read again from the top: at once if
// it's on screen, otherwise when it's next shown. A new rating drops Top rated this way.
onInvalidate(prefix => {
  let any = false;
  for (const [list, p] of paged) if (p.keys.some(key => key.startsWith(prefix))) { paged.delete(list); any = true; }
  if (any) dropped.forEach(listener => listener());
});
// Bound cached paged lists (records, tracks, genres, searches) so switching across many sorts
// or genres doesn't retain tens of thousands of Track/Album objects in renderer memory.
const PAGED_LISTS = 8;
function touchPaged(list: string) {
  const p = paged.get(list);
  if (p) { paged.delete(list); paged.set(list, p); }
  while (paged.size > PAGED_LISTS) paged.delete(paged.keys().next().value!);
}
type PageRequest<T> = (offset: number, seed: number) => [key: string, fetch: () => Promise<Result<T[]>>];
function usePaged<T extends { id: string }>(list: string, size: number, request: PageRequest<T>, once = false) {
  const session = useLibraryEpoch();
  const [, redraw] = useState(0);
  const more = useCallback(() => {
    let p = paged.get(list) as Paged<T> | undefined;
    if (!p) { p = { items: [], count: 0, done: false, busy: false, error: null, seed: Math.random(), keys: [] }; paged.set(list, p); touchPaged(list); }
    if (p.busy || p.done) return;
    const page = p;
    page.busy = true; page.error = null;
    const [key, loader] = request(page.count, page.seed);
    page.keys.push(key);
    void load(key, loader).then(result => {
      page.busy = false;
      if (paged.get(list) !== page) return;
      if (!result.ok) page.error = result.error;
      else {
        page.count += result.value.length;
        const seen = new Set(page.items.map(item => item.id));
        page.items = [...page.items, ...result.value.filter(item => !seen.has(item.id))];
        if (result.value.length < size || once) page.done = true;
      }
      landed.forEach(listener => listener(list));
    });
    redraw(v => v + 1);
  }, [list]);
  useEffect(() => { touchPaged(list); const p = paged.get(list); if (!p || (!p.items.length && !p.done && !p.busy)) more(); }, [more, session]);
  useEffect(() => { const listener = () => { if (!paged.has(list)) more(); }; dropped.add(listener); return () => { dropped.delete(listener); }; }, [more]);
  useEffect(() => { const listener = (changed: string) => { if (changed === list) redraw(v => v + 1); }; landed.add(listener); return () => { landed.delete(listener); }; }, [list]);
  const p = paged.get(list) as Paged<T> | undefined;
  return { items: p?.items ?? none as T[], done: p?.done ?? false, error: p?.error ?? null, more };
}
const none: never[] = [];
// Asks for more once the end of the list comes within a screen or so.
function useMore(more: () => void, count: number) {
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = sentinel.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => { if (entries[0].isIntersecting) more(); }, { root: nav.scroller, rootMargin: '600px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [more, count]);
  return sentinel;
}

// Records and Tracks sort the same ways. The sort is part of the route, replaced in place, so
// Back returns to the same order and leaves the list rather than stepping through sorts.
const sorts: readonly OrderOption<TrackSort>[] = [
  { value: 'newest', label: 'Newest', triggerLabel: 'newest first' },
  { value: 'alphabeticalByName', label: 'A to Z' },
  { value: 'alphabeticalByArtist', label: 'By artist', triggerLabel: 'by artist' },
  { value: 'frequent', label: 'Most played', triggerLabel: 'most played' },
  { value: 'recent', label: 'Recently played', triggerLabel: 'recently played' },
  { value: 'random', label: 'Random', triggerLabel: 'random' },
  { value: 'highest', label: 'Top rated', triggerLabel: 'top rated' },
];
const trackSorts: readonly OrderOption<TrackSort>[] = sorts.map(s => ({ value: s.value, label: s.label }));
// A records route can carry any album list (an old link may say 'starred'); the menu only offers sorts.
const isSort = (value: AlbumListType): value is TrackSort => sorts.some(s => s.value === value);
function pickSort(list: 'records' | 'tracks', currentType: AlbumListType, next: TrackSort) {
  if (next === 'random' && currentType !== 'random') paged.delete(`${list}:random`);
  if (next === 'highest' && currentType !== 'highest') paged.delete(`${list}:highest`);
  nav.go(list === 'records' ? { view: 'records', sort: next } : { view: 'tracks', sort: next }, true);
}

// Records ------------------------------------------------------------------------------

const PAGE = 60;

export function Records() {
  const route = useRoute();
  const year = route.view === 'records' && Number.isInteger(route.year) ? route.year! : null;
  const decade = route.view === 'records' && year === null ? decadeOf(route.decade) : null;
  const from = year ?? decade, to = year ?? (decade !== null ? decade + 9 : null);
  const sort = route.view === 'records' && route.sort ? route.sort : 'newest';
  const orderValue: TrackSort = isSort(sort) ? sort : 'newest';
  const type = from !== null ? 'byYear' : sort;
  const list = from !== null ? `byYear:${from}-${to}` : type;
  const albums = usePaged<Album>(`records:${list}`, PAGE, (offset, seed) =>
    [`albums:${list}:${offset}:${PAGE}${type === 'random' ? `:${seed}` : ''}`, () => from !== null
      ? api.albums(type, offset, PAGE, { fromYear: from, toYear: to! }) : api.albums(type, offset, PAGE)], type === 'random');
  const sentinel = useMore(albums.more, albums.items.length);
  // Year dividers in the crate when browsing a decade, which comes in year order. Newest is the
  // order records were added: a later page can bring back a year already passed, so its crate is
  // one flat shelf that doesn't regroup (and lose focus and scroll) as pages arrive.
  const yearGroups = useMemo(() => year !== null ? null : yearSections(albums.items, type), [albums.items, type, year]);
  return <div className="records-page">
    <h1 className={year === null ? 'sr-only' : 'display year-title'}>{year ?? 'Records'}</h1>
    <div className="facts crate-line">
      {albums.items.length > 0 && <span>{plural(albums.items.length, 'record')}{albums.done ? '' : '+'},</span>}
      <OrderMenu value={from !== null ? null : orderValue} otherwise={year !== null ? 'from this year' : 'by year'} options={sorts} onSelect={next => pickSort('records', type, next)} ariaLabel="Order" className="crate-order-menu" />
      <Decades sort={route.view === 'records' ? route.sort : undefined} decade={decade} />
    </div>
    {albums.items.length ? (yearGroups ? <div className="crate">
      {yearGroups.map((group, idx) => <section key={`${group.year ?? 'undated'}-${idx}`} className="crate-year" aria-label={group.year ? String(group.year) : 'Undated'}>
        {group.year && <h2 className="crate-year-name">{group.year}</h2>}
        <AlbumGrid albums={group.albums} />
      </section>)}
    </div> : <AlbumGrid albums={albums.items} />) : albums.done
      ? <Status>{year !== null ? `No records from ${year}.` : decade !== null ? `No records from the ${decade}s.`
        : type === 'frequent' || type === 'recent' ? 'Nothing played yet.'
        : type === 'highest' ? 'Nothing rated yet.' : 'No records on this server yet.'}</Status>
      : albums.error ? <Status>{albums.error}</Status> : <p className="status loading">Opening your records</p>}
    {albums.error && albums.items.length > 0 && <Status>{albums.error}</Status>}
    <div ref={sentinel} className="sentinel" />
  </div>;
}

function yearSections(albums: readonly Album[], type: AlbumListType): { year: number | null; albums: Album[] }[] | null {
  if (type !== 'byYear' || !albums.some(a => a.year)) return null;
  const groups: { year: number | null; albums: Album[] }[] = [];
  for (const album of albums) {
    const y = album.year ?? null;
    const last = groups[groups.length - 1];
    if (!last || last.year !== y) groups.push({ year: y, albums: [album] });
    else last.albums.push(album);
  }
  return groups;
}

// Grids past this size render only the rows near the viewport.
const WINDOWED = 48;
let lastGrid: { columns: number; stride: number } | null = null;
function AlbumGrid({ albums, cols, sub = 'artist', wideSingle = false }: {
  albums: Album[]; cols?: number; sub?: 'artist' | 'year'; wideSingle?: boolean;
}) {
  const nowAlbum = usePlayer(s => current(s)?.albumId);
  const playing = usePlayer(s => s.playing);
  const list = useRef<HTMLUListElement>(null);
  const windowed = albums.length > WINDOWED;
  const [shape, setShape] = useState(() => windowed ? lastGrid : null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!windowed || !element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const item = element.querySelector('li');
      if (!item) return;
      const columns = Math.max(1, style.gridTemplateColumns.split(' ').filter(Boolean).length);
      // The grid reserves the same space below each cover, even when the title fits on one line.
      const stride = item.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0);
      setShape(s => s && s.columns === columns && Math.abs(s.stride - stride) < .5 ? s : (lastGrid = { columns, stride }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [windowed]);
  const active = windowed ? shape : null;
  const rows = active ? Math.ceil(albums.length / active.columns) : 0;
  const offsets = useMemo(() => active ? Array.from({ length: rows + 1 }, (_, i) => i * active.stride) : [0], [active, rows]);
  // Keep one real row in offscreen groups so resizing can still measure them and the grid
  // always contributes exactly rows - 1 gaps, including when returning deep in a decade.
  const [start, end] = useVisibleRows(list, offsets);
  const first = Math.min(start, Math.max(0, rows - 1));
  const last = Math.max(first + 1, end);
  const shown = active ? albums.slice(first * active.columns, last * active.columns) : windowed ? albums.slice(0, WINDOWED) : albums;
  const drags = canDrag();
  const wide = wideSingle && albums.length === 1;
  const style: CSSProperties | undefined = {
    ...(cols ? { '--cols': cols } as CSSProperties : {}),
    ...(active ? { paddingTop: first * active.stride, paddingBottom: (rows - last) * active.stride } : {}),
  };
  return <ul ref={list} className={`grid${cols ? ' shelf-cols' : ' album-grid'}${wide ? ' shelf-wide-one' : ''}${windowed ? ' windowed' : ''}`} style={Object.keys(style).length ? style : undefined}>
    {shown.map(album => <AlbumCard key={album.id} album={album} sub={sub} wide={wide} drags={drags} shelf={!!cols}
      isNow={album.id === nowAlbum} playing={album.id === nowAlbum && playing} morphing={album.id === morph.id} />)}
  </ul>;
}

const AlbumCard = memo(function AlbumCard({ album, sub, wide, drags, shelf, isNow, playing, morphing }: {
  album: Album; sub: 'artist' | 'year'; wide: boolean; drags: boolean; shelf: boolean; isNow: boolean; playing: boolean; morphing: boolean;
}) {
  const title = splitTitle(album.name);
  return <li className={`playable${wide ? ' sleeve-wide' : ''}`}>
    <PlayOver label={title.main} play={() => playTarget({ kind: 'album', album })} />
    <button type="button" data-warm={`album:${album.id}`} onClick={event => { travel(album.id, event.currentTarget); nav.go({ view: 'album', id: album.id }); }}
      onContextMenu={event => openMenu(event, { kind: 'album', album })}
      draggable={drags} onDragStart={event => startDrag(event, { kind: 'album', album })}>
      <Cover id={album.coverArt} name={album.name} size={300} className={morphing ? 'morph' : undefined} />
      <span className="sleeve-words">
        <span className="grid-name" title={album.name}>{isNow && <Wave playing={playing} />}<span>{title.main}{!shelf && title.extra && <span className="grid-edition"> {title.extra}</span>}</span></span>
        {shelf && title.extra && <span className="grid-tail">{title.extra}</span>}
        {sub === 'year' && album.year ? <span className="grid-sub grid-year">{album.year}</span> : null}
        {wide && <span className="grid-sub">{[sub === 'year' ? null : album.year, album.songCount ? plural(album.songCount, 'song') : null].filter(Boolean).join(', ')}</span>}
      </span>
      <ContainerMark kind="album" id={album.id} />
    </button>
    {sub === 'artist' && <span className="grid-sub"><Credits text={album.artist} artistId={album.artistId} artists={album.artists} /></span>}
  </li>;
});

// One click to play a record, playlist, or artist without opening it. It shows over the cover
// (beside an artist's name) on hover or keyboard focus; the rest of the card still opens the page.
function PlayOver({ label, play, small = false }: { label: string; play(): Promise<void>; small?: boolean }) {
  const [busy, setBusy] = useState(false);
  return <button type="button" className={`play-over${small ? ' small' : ''}`} aria-label={`Play ${label}`} disabled={busy}
    onClick={async () => { setBusy(true); try { await play(); } finally { setBusy(false); } }}>
    <span className="disc"><Glyph kind="play" /></span>
  </button>;
}

// Album --------------------------------------------------------------------------------

export function AlbumPage({ id }: { id: string }) {
  const result = useKept(`album:${id}`, from => from.album(id));
  const playingHere = usePlayer(s => current(s)?.albumId === id);
  return <Pending result={result} waiting="Reading the tracklist">{({ album, tracks, discTitles }) => {
    const title = splitTitle(album.name);
    const facts = [plural(tracks.length, 'song'), length(tracks.reduce((sum, t) => sum + (t.duration ?? 0), 0))].join(', ');
    return <SleeveRoom key={album.id} coverArt={album.coverArt}>
      <header className={`head with-cover feature record-head${playingHere ? ' on-deck' : ''}`}>
        <Cover id={album.coverArt} name={album.name} size={600} className="head-cover record-sleeve" eager />
        <div className="head-text record-title">
          <FitTitle title={title.main}>{title.main}</FitTitle>
          {title.extra && <p className="qualifier display-tail">{title.extra}</p>}
          <p className="byline facts"><Credits text={album.artist} artistId={album.artistId} artists={album.artists} strong /> {album.year && <><YearLink year={album.year} />, </>}{album.genre && <><button type="button" className="link fact-link" onClick={() => nav.go({ view: 'genre', name: album.genre! })}>{album.genre}</button>, </>}<span>{facts}</span><RatingStars target="album" id={album.id} rating={album.userRating} name={album.name} /></p>
          <Actions tracks={tracks} playingHere={playingHere}>
            <button type="button" className="text-button icon-action labelled" title="Radio" onClick={() => player.radio({ kind: 'album', id: album.id, label: title.main })}><RadioIcon aria-hidden="true" /><span className="action-label">Radio</span></button>
            <StarButton target="album" id={album.id} starred={album.starred} name={album.name} />
            <MoreButton target={{ kind: 'album', album }} />
            <KeepButton kind="album" id={album.id} name={album.name} artist={album.artist} coverArt={album.coverArt} tracks={tracks} />
          </Actions>
        </div>
      </header>
      <section className="record-songs" aria-label="Songs">
        <TrackTable tracks={tracks} album={album.name} albumArtist={album.artist} numbered="track" groups={discGroups(tracks, discTitles)} columns="auto" large="auto" />
      </section>
      <RecordCredits tracks={tracks} />
      <RecordMore album={album} />
    </SleeveRoom>;
  }}</Pending>;
}

// Liner notes under the tracklist: who sings on which song (collated when multiple voices appear
// across multiple songs) and honest file specs reported by the server. Unknown stays absent.
function RecordCredits({ tracks }: { tracks: Track[] }) {
  const { cast, files } = useMemo(() => {
    const voices = new Map<string, { id?: string; tracks: (number | string)[] }>();
    // On a record of more than one disc a song is its disc and number: 1-3, 2-3.
    const discs = new Set(tracks.map(t => t.discNumber || 1)).size > 1;
    // A song with no number of its own goes by its place on its disc, so 2-1 can't be read as 1-1's.
    const places = discPlaces(tracks);
    tracks.forEach((t, i) => {
      const disc = t.discNumber || 1;
      const no = discs ? `${disc}-${t.trackNumber ?? places[i]}` : t.trackNumber ?? places[i];
      if (t.artists?.length) {
        for (const a of t.artists) {
          const entry = voices.get(a.name) ?? { id: a.id, tracks: [] };
          entry.tracks.push(no);
          voices.set(a.name, entry);
        }
      } else {
        // One credit as the server gives it: "Simon & Garfunkel" is one act, and its link is theirs.
        const entry = voices.get(t.artist) ?? { id: t.artistId ?? undefined, tracks: [] };
        entry.tracks.push(no);
        voices.set(t.artist, entry);
      }
    });
    const castList = tracks.length > 1 && voices.size > 1
      ? [...voices].map(([name, info]) => ({ name, id: info.id, on: info.tracks.length === tracks.length ? 'every song' : info.tracks.join(', ') }))
      : [];
    // A group's size only when every file in it says its own; a partial sum would read as the whole.
    // Every song counts in its group, those the server says nothing about in Audio's.
    const kinds = new Map<string, { count: number; size: number; sized: boolean }>();
    for (const t of tracks) {
      const key = formatTrackSpec(t) || 'Audio';
      const g = kinds.get(key) ?? { count: 0, size: 0, sized: true };
      g.count += 1;
      g.size += t.size ?? 0;
      g.sized &&= !!t.size;
      kinds.set(key, g);
    }
    // "Audio" with nothing beside it says nothing, and is left out.
    const fileList = [...kinds].map(([kind, g]) => ({
      kind,
      detail: [kinds.size > 1 ? plural(g.count, 'song') : null, g.sized && g.size > 0 ? formatBytes(g.size) : null].filter(Boolean).join(', '),
    })).filter(f => f.kind !== 'Audio' || f.detail);
    return { cast: castList, files: fileList };
  }, [tracks]);
  if (!cast.length && !files.length) return null;
  return <>
    <section className="credits" aria-label="Credits">
      {cast.length > 0 && <p className="credits-cast">
        {/* Each name stays whole with its songs; the line breaks after the comma between them. */}
        {cast.map((c, i) => <Fragment key={c.name}>
          {i > 0 && ', '}
          <span className="who">
            {c.id ? <button type="button" className="link" data-warm={`artist:${c.id}`} onClick={() => nav.go({ view: 'artist', id: c.id! })}>{c.name}</button> : c.name}
            {' '}<span className="on">({c.on})</span>
          </span>
        </Fragment>)}
      </p>}
      {files.length > 0 && <p className="credits-files">
        {files.map((f, i) => <span key={f.kind} className="credits-file-row">
          {i > 0 && <br />}
          <span className="who">{f.kind}{f.detail ? ',' : ''}</span>{f.detail ? ` ${f.detail}` : ''}
        </span>)}
      </p>}
    </section>
  </>;
}

// More records under a record's page: artist's other records, others from the same year, and played
// lately share a single 6-column editorial row (or two rows when the artist has 6+ records).
function RecordMore({ album }: { album: Album }) {
  const byArtistRes = useKept(album.artistId ? `artist:${album.artistId}` : null, from => from.artist(album.artistId!));
  const byYearRes = useKept(album.year ? `albums:byYear:${album.year}:0:7` : null, from => from.albums('byYear', 0, 7, { fromYear: album.year!, toYear: album.year! }));
  const recentRes = useKept('albums:recent:0:12', from => from.albums('recent', 0, 12));

  const rows = useMemo(() => {
    const seen = new Set<string>([`${splitTitle(album.name).main.toLowerCase()}|${album.artist.toLowerCase()}`]);
    const fresh = (list: Album[]) => list.filter(r => {
      const k = `${splitTitle(r.name).main.toLowerCase()}|${r.artist.toLowerCase()}`;
      if (r.id === album.id || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const artistAll = byArtistRes?.ok ? fresh(byArtistRes.value.albums) : [];
    const artistShown = artistAll.slice(0, 6).sort((a, b) => (a.year ?? 0) - (b.year ?? 0));
    const yearShown = byYearRes?.ok ? fresh(byYearRes.value) : [];
    const recentShown = recentRes?.ok ? fresh(recentRes.value) : [];

    type Group = { id: string; title: string; records: Album[]; sub: 'artist' | 'year'; onHeading?: () => void; fill?: boolean };
    const artistGroup: Group = {
      id: 'more-by', title: `More by ${album.artist}`, records: artistShown, sub: 'year',
      onHeading: album.artistId && artistAll.length > 6 ? () => nav.go({ view: 'artist', id: album.artistId! }) : undefined,
    };
    const yearGroup: Group = { id: 'more-from', title: `Also from ${album.year}`, records: yearShown, sub: 'artist' };
    const latelyGroup: Group = { id: 'more-lately', title: 'Played lately', records: recentShown, sub: 'artist', fill: true };

    const pack = (groups: Group[]) => {
      const out: (Group & { cols: number; wide: boolean })[] = [];
      let left = 6;
      for (const g of groups) {
        const fits = g.fill ? left >= 1 : left >= 2;
        if (!g.records.length || !fits) continue;
        const recs = g.records.slice(0, left);
        const cols = g.fill ? left : Math.min(left, Math.max(recs.length, 2));
        const wide = recs.length === 1 && cols >= 2;
        out.push({ ...g, records: recs, cols, wide });
        left -= cols;
      }
      return out;
    };

    const built: ReturnType<typeof pack>[] = [];
    if (artistGroup.records.length >= 6) {
      built.push(pack([artistGroup]));
      if (yearGroup.records.length) built.push(pack([yearGroup, latelyGroup]));
    } else {
      const one = pack([artistGroup, yearGroup, latelyGroup]);
      if (one.length) built.push(one);
    }
    return built.filter(r => r.length > 0);
  }, [album, byArtistRes, byYearRes, recentRes]);

  if (!rows.length) return null;
  return <section className="record-more" aria-label="More records">
    {rows.map((groups, ri) => <div key={ri} className="shelf-row">
      {groups.map(g => <section key={g.id} className="shelf-group" style={{ gridColumn: `span ${g.cols}` }} aria-labelledby={g.id}>
        <div className="heading heading-small">
          <h2 id={g.id}>{g.onHeading ? <button type="button" className="heading-link" onClick={g.onHeading}>{g.title}</button> : g.title}</h2>
        </div>
        <AlbumGrid albums={g.records} cols={g.wide ? 1 : g.cols} sub={g.sub} wideSingle={g.wide} />
      </section>)}
    </div>)}
  </section>;
}

function StarButton({ target, id, starred, name }: { target: 'album' | 'artist'; id: string; starred: boolean; name: string }) {
  useFavoritesVersion();
  const on = isStarred(id, starred);
  return <button type="button" className={`text-button star-text icon-action${on ? ' on' : ''}`} aria-pressed={on} title={on ? 'In favorites' : 'Add to favorites'} onClick={() => void setStarred(target, [id], !on)}>
    <Glyph kind={on ? 'hearted' : 'heart'} /><span className="action-label">{on ? 'In favorites' : 'Add to favorites'}</span><span className="sr-only"> {name}</span></button>;
}
// A playlist file of these songs (exports.ts). Errors show under the page's heading.
function ExportButton({ name, tracks }: { name: string; tracks: Track[] }) {
  const [error, setError] = useState<string | null>(null);
  return <>
    <button type="button" className="text-button" disabled={!tracks.length} onClick={async () => { setError(await exportM3u(name, tracks)); }}>Export as M3U</button>
    {error && <p className="note" role="alert">{error}</p>}
  </>;
}
// The same menu as right-click, for people who don't right-click (and for touch).
function MoreButton({ target }: { target: Parameters<typeof openMenu>[1] }) {
  return <button type="button" className="text-button more-button icon-action" aria-haspopup="menu" aria-label="More" title="More" onClick={event => {
    const box = event.currentTarget.getBoundingClientRect();
    openMenu({ clientX: box.left, clientY: box.bottom + 6, preventDefault: () => {}, target: event.currentTarget }, target);
  }}><MoreHorizontal aria-hidden="true" /></button>;
}

// Artists ------------------------------------------------------------------------------

export function Artists() {
  const result = useKept('artists', from => from.artists());
  return <>
    <Head title="Artists" />
    <Pending result={result} waiting="Gathering artists">{artists => <ArtistIndex artists={artists} />}</Pending>
  </>;
}

// Artists as a wall of pictures, A to Z. Every row is the same height, so the wall can place any
// row without measuring it; the letters above it jump to their first artist.
const LETTER = (name: string) => /^[a-z]/i.test(name) ? name[0].toUpperCase() : '#';
let lastArtistShape: { columns: number; row: number } | null = null;
function ArtistIndex({ artists }: { artists: Artist[] }) {
  // The server's order, with names that don't begin with a letter after Z.
  const sorted = useMemo(() => [...artists].sort((a, b) => {
    const [x, y] = [LETTER(a.name), LETTER(b.name)];
    return x === y ? 0 : x === '#' ? 1 : y === '#' ? -1 : x.localeCompare(y);
  }), [artists]);
  const letters = useMemo(() => {
    const starts = new Map<string, number>();
    sorted.forEach((artist, i) => { const letter = LETTER(artist.name); if (!starts.has(letter)) starts.set(letter, i); });
    return [...starts];
  }, [sorted]);
  const list = useRef<HTMLUListElement>(null);
  const [shape, setShape] = useState(lastArtistShape);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const read = (name: string) => parseFloat(style.getPropertyValue(name)) || 0;
      const columns = Math.max(1, style.gridTemplateColumns.split(' ').length), gap = parseFloat(style.columnGap) || 0;
      const width = (element.clientWidth - gap * (columns - 1)) / columns;
      // The picture is 3 by 2; the name and the space under it come from the stylesheet.
      const next = { columns, row: Math.round(width / 1.5) + (read('--tile-text') || 84) };
      setShape(s => s && s.columns === next.columns && s.row === next.row ? s : (lastArtistShape = next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const offsets = useMemo(() => shape ? Array.from({ length: Math.ceil(sorted.length / shape.columns) + 1 }, (_, i) => i * shape.row) : [0], [sorted.length, shape]);
  const [first, last] = useVisibleRows(list, offsets);
  const drags = canDrag();
  const jump = (index: number) => {
    const scroller = nav.scroller, element = list.current;
    if (!scroller || !element || !shape) return;
    scroller.scrollTo({ top: scroller.scrollTop + element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + Math.floor(index / shape.columns) * shape.row - 12 });
  };
  return <>
    <nav className="index" aria-label="Jump to letter">
      {letters.map(([letter, index]) => <a key={letter} href="#artists" onClick={event => { event.preventDefault(); jump(index); }}>{letter}</a>)}
    </nav>
    <ul ref={list} id="artists" className="artist-wall" style={shape ? { paddingTop: offsets[first], paddingBottom: offsets[offsets.length - 1] - offsets[last], gridAutoRows: shape.row } : undefined}>
      {(shape ? sorted.slice(first * shape.columns, last * shape.columns) : []).map(artist => <li key={artist.id} className="playable">
        <button type="button" data-warm={`artist:${artist.id}`} onClick={() => nav.go({ view: 'artist', id: artist.id })}
          onContextMenu={event => openMenu(event, { kind: 'artist', artist })}
          draggable={drags} onDragStart={event => startDrag(event, { kind: 'artist', artist })}>
          <ArtistPicture artist={artist} />
          <span className="tile-name">{artist.name}</span>
          <span className="tile-sub">{plural(artist.albumCount, 'record')}</span>
        </button>
        <PlayOver label={artist.name} play={() => playTarget({ kind: 'artist', artist })} />
      </li>)}
    </ul>
  </>;
}
// The listener's own picture, else the server's, else their initial.
function ArtistPicture({ artist }: { artist: Artist }) {
  const own = pictureUrl(artist.name, 640);
  const [missing, setMissing] = useState(() => !own || hasNoPicture(artist.name));
  const [plain, setPlain] = useState(() => wantsNoPicture(artist.name));
  if (plain) return <NameTile name={artist.name} />;
  return missing ? <Cover id={artist.coverArt} name={artist.name} size={600} className="tile-picture" portrait fallback={<NameTile name={artist.name} />} />
    : <img className="cover tile-picture" src={own!} alt="" loading="lazy" decoding="async" onLoad={event => { if (isPlain(event.currentTarget)) { blankPicture(artist.name); setPlain(true); } }}
      onError={() => { noPicture(artist.name); setMissing(true); }} />;
}
// The name already appears in the caption. Give a missing or deliberately blank portrait an initial.
function NameTile({ name }: { name: string }) {
  return <span className="cover tile-picture name-tile" style={{ background: nameColour(name) }} aria-hidden="true"><span>{Array.from(name.trim())[0]?.toUpperCase()}</span></span>;
}

// An artist's page asks for the artist and their similar artists, which reaching for a link to it
// asks for early (warm.ts), then for their songs, whose own play counts rank Most played.
// Whether any artist has had played songs this run: a library nothing has been played from
// never has, and its pages don't keep room for them.
let playedFound: boolean | null = null;
// How long the rest of a page waits for the most played songs above its records, so they don't
// push the records down when they arrive.
const TOGETHER_MS = 700;
const MOST_PLAYED = 6;
// Past this many records (Various Artists, say) Most played would read every one of them on
// opening the page; it isn't shown, and All songs reads them when asked.
const MOST_PLAYED_RECORDS = 50;
// Whether a song is this artist's, not only someone's on a record of theirs (with participations,
// a compilation they guest on is one of their records): credited to them by id (artistId, or one of
// artists[], composers[] or lyricists[]), or on their own record (albumArtist, their name). By the name it's credited to only
// when it has no ids. "Queen & David Bowie" on a Queen record is Queen's; another performer's
// song on a compilation Queen is on isn't. Most played, All songs (every order) and the page's
// Play and Shuffle all use it.
function creditsArtist(track: Track, artist: Pick<Artist, 'id' | 'name'>) {
  const name = artist.name.toLocaleLowerCase();
  if (track.artistId === artist.id || [track.artists, track.composers, track.lyricists].some(people => people?.some(a => a.id === artist.id))) return true;
  if (track.albumArtist?.toLocaleLowerCase() === name) return true;
  return !track.artistId && !track.artists?.some(a => a.id) && track.artist.toLocaleLowerCase() === name;
}
// An artist's songs (artistTracks:) are put together for one visit, from their records as they
// are held then: leaving the page, or another artist's, lets them go, and the next visit puts
// them together again. A reported play drops its record (playReported), so the next visit asks
// again. On the desktop that ask can still be answered first by the copy the host kept on disk,
// which holds the count from before the play; the server's answer shows on the visit after.
const useArtistSongs = (id: string, name: string | null) => {
  useEffect(() => () => drop(`artistTracks:${id}`), [id]);
  return useResource(name !== null ? `artistTracks:${id}` : null, () => tracksOf({ kind: 'artist', artist: { id, name: name ?? '' } }));
};
export function ArtistPage({ id }: { id: string }) {
  const result = useKept(`artist:${id}`, from => from.artist(id));
  const info = useKept(`artistInfo:${id}`, from => from.artistInfo(id));
  // The same songs All songs lists, under the same key; asked for once the artist's name is known.
  const name = result?.ok ? result.value.artist.name : null;
  const ranked = result?.ok ? result.value.albums.length <= MOST_PLAYED_RECORDS : false;
  const songs = useArtistSongs(id, ranked ? name : null);
  const mostPlayed = useMemo(() => !songs?.ok || name === null ? [] : songs.value.filter(t => (t.playCount ?? 0) > 0 && creditsArtist(t, { id, name }))
    .sort((a, b) => b.playCount! - a.playCount! || a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })).slice(0, MOST_PLAYED), [songs, id, name]);
  if (songs?.ok) playedFound = playedFound || mostPlayed.length > 0;
  const [waited, setWaited] = useState<string | null>(null);
  const arrived = !!result;
  useEffect(() => {
    if (!arrived) return;
    const timer = setTimeout(() => setWaited(id), TOGETHER_MS);
    return () => clearTimeout(timer);
  }, [arrived, id]);
  const together = waited === id || songs !== undefined || (!!result?.ok && !ranked);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const playAll = async (artist: Pick<Artist, 'id' | 'name'>, shuffle: boolean) => {
    setProblem(null); setBusy(true);
    const tracks = await tracksOf({ kind: 'artist', artist });
    setBusy(false);
    if (!tracks.ok) { setProblem(tracks.error); return; }
    // The songs All songs lists: not another performer's on a compilation of theirs.
    const theirs = tracks.value.filter(t => creditsArtist(t, artist));
    if (!theirs.length) { setProblem(`There are no songs by ${artist.name} on this server.`); return; }
    await player.play(shuffle ? shuffled(theirs) : theirs, 0);
    showNowPlaying();
  };
  return <Pending result={result} waiting="Finding their records">{({ artist, albums, appearsOn }) => {
    // A total only when every record says its own; a partial sum would disagree with All songs.
    const totalSongs = albums.every(a => a.songCount > 0) ? albums.reduce((sum, a) => sum + a.songCount, 0) : 0;
    const totalSeconds = albums.every(a => (a.duration ?? 0) > 0) ? albums.reduce((sum, a) => sum + a.duration!, 0) : 0;
    const facts = albums.length || !appearsOn
      ? [plural(Math.max(artist.albumCount ?? 0, albums.length), 'record'), totalSongs > 0 ? plural(totalSongs, 'song') : null, totalSeconds > 0 ? length(totalSeconds) : null].filter(Boolean).join(', ')
      : `${plural(appearsOn.tracks.length, 'song')} on ${plural(appearsOn.albums.length, 'record')}`;
    const openAllSongs = (sort: 'alphabeticalByName' | 'frequent') => nav.go({ view: 'tracks', sort, artistId: artist.id, artistName: artist.name });
    return <ArtistRoom key={artist.id} name={artist.name} covers={(albums.length ? albums : appearsOn?.albums ?? []).map(a => a.coverArt)}>
      <header className="head feature artist-head">
        <div className="head-text">
          <FitTitle sizes={[88, 78, 68]} wrapped={[72, 64, 56, 48, 40]} title={artist.name}>{artist.name}</FitTitle>
          <p className="byline facts"><span>{facts}</span><RatingStars target="artist" id={artist.id} rating={artist.userRating} name={artist.name} /></p>
          <div className="actions">
            <button type="button" className="play-action" disabled={busy} onClick={() => void playAll(artist, false)}>
              <span className="disc"><Glyph kind="play" /></span><span className="action-label">Play</span>
            </button>
            <button type="button" className="text-button icon-action" title="Shuffle" disabled={busy} onClick={() => void playAll(artist, true)}><ShuffleIcon aria-hidden="true" /><span className="action-label">Shuffle</span></button>
            <button type="button" className="text-button icon-action labelled" title="Radio" onClick={() => player.radio({ kind: 'artist', id: artist.id, label: artist.name })}><RadioIcon aria-hidden="true" /><span className="action-label">Radio</span></button>
            <button type="button" className="text-button icon-action labelled" onClick={() => openAllSongs('alphabeticalByName')}><List aria-hidden="true" /><span className="action-label">All songs</span></button>
            <StarButton target="artist" id={artist.id} starred={artist.starred} name={artist.name} />
            <MoreButton target={{ kind: 'artist', artist }} />
          </div>
          {problem && <p className="note" role="alert">{problem}</p>}
        </div>
      </header>
      {!together ? <p className="status loading">Finding their songs</p> : <>
        {mostPlayed.length > 0 && <section className="artist-top" aria-labelledby="artist-most-played">
          <div className="heading">
            <h2 id="artist-most-played"><button type="button" className="heading-link" onClick={() => openAllSongs('frequent')}>Most played</button></h2>
          </div>
          <TrackTable tracks={mostPlayed} albumArtist={artist.name} leadingCover columns={2}
            noteOf={t => t.playCount ? plural(t.playCount, 'play') : null} />
        </section>}
        {ranked && songs === undefined && playedFound !== false && <section className="artist-top" aria-busy="true"><h2>Most played</h2>
          <p className="status loading popular-waiting">Counting what you play of theirs</p></section>}
        {albums.length > 0 && <>
          <ArtistDiscography albums={albums} />
        </>}
        {appearsOn && <section className="shelf-section"><h2>Appears on</h2><AlbumGrid albums={appearsOn.albums} /></section>}
        {info?.ok && info.value.similar.length > 0 && <SimilarArtists artists={info.value.similar} />}
      </>}
    </ArtistRoom>;
  }}</Pending>;
}

// Chronological discography printed like a catalogue: oldest first, full-width year groups with
// the year on the left and that year's records two across beside it.
// Every record from a year. Its place is Records', so Back and the section bar work as they do there.
function YearLink({ year, heading = false }: { year: number; heading?: boolean }) {
  return <button type="button" className={heading ? 'heading-link' : 'link fact-link'} title={`Records from ${year}`} onClick={() => nav.go({ view: 'records', year })}>{year}</button>;
}
function ArtistDiscography({ albums }: { albums: Album[] }) {
  const drags = canDrag();
  const years = useMemo(() => {
    const sorted = [...albums].sort((a, b) => {
      const ya = a.year ?? Number.MAX_SAFE_INTEGER, yb = b.year ?? Number.MAX_SAFE_INTEGER;
      return ya - yb || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
    });
    const out: { year: number | null; records: Album[] }[] = [];
    for (const album of sorted) {
      const y = album.year ?? null;
      const last = out[out.length - 1];
      if (!last || last.year !== y) out.push({ year: y, records: [album] });
      else last.records.push(album);
    }
    return out;
  }, [albums]);
  return <section className="discography" aria-label="Records">
    {years.map((group, idx) => <section key={`${group.year ?? 'undated'}-${idx}`} className="disc-group" aria-label={group.year ? String(group.year) : 'Other records'}>
      <h2 className="disc-year">{group.year ? <YearLink year={group.year} heading /> : '—'}</h2>
      <ol className="disc-records">
        {group.records.map(album => {
          const title = splitTitle(album.name);
          const facts = [album.songCount ? plural(album.songCount, 'song') : null, album.duration ? length(album.duration) : null].filter(Boolean).join(', ');
          return <li key={album.id} className="disc-entry playable">
            <PlayOver small label={title.main} play={() => playTarget({ kind: 'album', album })} />
            <button type="button" className="disc-record" data-warm={`album:${album.id}`}
              onClick={event => { travel(album.id, event.currentTarget); nav.go({ view: 'album', id: album.id }); }}
              onContextMenu={event => openMenu(event, { kind: 'album', album })}
              draggable={drags} onDragStart={event => startDrag(event, { kind: 'album', album })}>
              <Cover id={album.coverArt} name={album.name} size={160} className={`disc-sleeve${album.id === morph.id ? ' morph' : ''}`} />
              <span className="disc-words">
                <span className="disc-name">{title.main}</span>
                {title.extra && <span className="disc-tail">{title.extra}</span>}
                {facts && <span className="disc-facts">{facts}</span>}
              </span>
              <ContainerMark kind="album" id={album.id} />
            </button>
          </li>;
        })}
      </ol>
    </section>)}
  </section>;
}

// Tracks -------------------------------------------------------------------------------
// Every track, set like the index at the back of a book. Also serves one artist's full song list
// when opened from their Artist page ("All songs").

const TRACKS = 200;
let tracksSorted: boolean | null = null;
let tracksPlainHttp = false;
onLibraryReset(() => { tracksSorted = null; tracksPlainHttp = false; });

export function Tracks() {
  const route = useRoute();
  if (route.view === 'tracks' && route.artistId && route.artistName) {
    return <ArtistTracks artistId={route.artistId} artistName={route.artistName} sort={route.sort ?? 'alphabeticalByName'} />;
  }
  return <LibraryTracks sort={route.view === 'tracks' && route.sort ? route.sort : 'newest'} />;
}

function LibraryTracks({ sort }: { sort: TrackSort }) {
  const tracks = usePaged<Track>(`tracks:${sort}`, TRACKS, (offset, seed) => [
    `tracks:${sort}:${offset}:${TRACKS}${sort === 'random' ? `:${seed}` : ''}`,
    () => api.tracks(sort, offset, TRACKS, sort === 'random' ? String(seed) : '').then((result): Result<Track[]> => {
      if (!result.ok) return result;
      tracksSorted = result.value.sorted; tracksPlainHttp = !!result.value.plainHttp;
      return { ok: true, value: result.value.tracks };
    }),
  ]);
  const sentinel = useMore(tracks.more, tracks.items.length);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shuffle = async () => {
    setProblem(null); setBusy(true);
    const asked = playRequests();
    const drawn = await api.randomSongs({ size: 500 });
    setBusy(false);
    if (playRequests() !== asked) return;
    if (!drawn.ok) { setProblem(drawn.error); return; }
    if (drawn.value.length) { await player.play(drawn.value, 0); showNowPlaying(); }
  };
  const played = tracksSorted && (sort === 'frequent' || sort === 'recent');
  const alpha = sort === 'alphabeticalByName';
  return <div className="tracks-page">
    <h1 className="sr-only">Tracks</h1>
    <div className="tracks-head-bar">
      <div className="actions">
        <button type="button" className="play-action" disabled={!tracks.items.length} onClick={() => void player.play(tracks.items, 0).then(showNowPlaying)}>
          <span className="disc"><Glyph kind="play" /></span><span className="action-label">Play</span>
        </button>
        <button type="button" className="text-button icon-action" title="Shuffle" disabled={busy || !tracks.items.length} onClick={() => void shuffle()}><ShuffleIcon aria-hidden="true" /><span className="action-label">Shuffle</span></button>
      </div>
      {tracksSorted && <OrderMenu value={sort} options={trackSorts} onSelect={next => pickSort('tracks', sort, next)} ariaLabel="Order" className="tracks-order-menu" />}
    </div>
    {problem && <p className="note" role="alert">{problem}</p>}
    {tracksPlainHttp && <p className="note">In the server's order. Sorting a library this big needs HTTPS.</p>}
    {tracks.items.length ? <section className="tracks-index" aria-label="Songs">
      <TrackTable tracks={tracks.items} bookIndex lettered={alpha} numbered={alpha ? 'none' : 'position'} />
    </section> : tracks.done
      ? <Status>{played ? 'Nothing played yet.'
        : tracksSorted && sort === 'highest' ? 'Nothing rated yet.' : 'No tracks on this server yet.'}</Status>
      : tracks.error ? <Status>{tracks.error}</Status> : <p className="status loading">Gathering tracks</p>}
    {tracks.error && tracks.items.length > 0 && <Status>{tracks.error}</Status>}
    <div ref={sentinel} className="sentinel" />
  </div>;
}

const artistTrackSorts: readonly OrderOption<'alphabeticalByName' | 'frequent' | 'highest'>[] = [
  { value: 'alphabeticalByName', label: 'A to Z' },
  { value: 'frequent', label: 'Most played' },
  { value: 'highest', label: 'Top rated' },
];
function ArtistTracks({ artistId, artistName, sort }: { artistId: string; artistName: string; sort: TrackSort }) {
  const result = useArtistSongs(artistId, artistName);
  const order: 'alphabeticalByName' | 'frequent' | 'highest' = sort === 'frequent' || sort === 'highest' ? sort : 'alphabeticalByName';
  const sorted = useMemo(() => {
    if (!result?.ok) return [];
    // Only theirs, as Most played on their page counts them.
    const list = result.value.filter(t => creditsArtist(t, { id: artistId, name: artistName }));
    if (order === 'frequent') return list.sort((a, b) => (b.playCount ?? 0) - (a.playCount ?? 0) || a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
    // The ratings as they stand when the list is sorted, not as the server last said; rating a
    // song here doesn't move it until the list is sorted again.
    if (order === 'highest') return list.sort((a, b) => ratingOf(b.id, b.userRating) - ratingOf(a.id, a.userRating) || a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
    return list.sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base', numeric: true }) || a.album.localeCompare(b.album));
  }, [result, order, artistId, artistName]);
  const totalSeconds = useMemo(() => sorted.reduce((sum, t) => sum + (t.duration ?? 0), 0), [sorted]);
  return <div className="tracks-page">
    <header className="tracks-artist">
      <FitTitle title={artistName}><button type="button" className="heading-link" onClick={() => nav.go({ view: 'artist', id: artistId })}>{artistName}</button></FitTitle>
      {result?.ok && <p className="facts">{plural(sorted.length, 'song')}, {length(totalSeconds)}</p>}
    </header>
    <div className="tracks-head-bar">
      <div className="actions">
        <button type="button" className="play-action" disabled={!sorted.length} onClick={() => void player.play(sorted, 0).then(showNowPlaying)}>
          <span className="disc"><Glyph kind="play" /></span><span className="action-label">Play</span>
        </button>
        <button type="button" className="text-button icon-action" title="Shuffle" disabled={!sorted.length} onClick={() => void player.play(shuffled(sorted), 0).then(showNowPlaying)}><ShuffleIcon aria-hidden="true" /><span className="action-label">Shuffle</span></button>
      </div>
      <OrderMenu value={order} options={artistTrackSorts}
        onSelect={next => nav.go({ view: 'tracks', sort: next, artistId, artistName }, true)} ariaLabel="Order" className="tracks-order-menu" />
    </div>
    <Pending result={result} waiting="Gathering songs">{() => sorted.length
      ? <section className="tracks-index" aria-label="Songs">
        <TrackTable tracks={sorted} albumArtist={artistName} bookIndex lettered={order === 'alphabeticalByName'} numbered={order === 'alphabeticalByName' ? 'none' : 'position'} />
      </section>
      : <Status>There are no songs by {artistName} on this server.</Status>}</Pending>
  </div>;
}

// Playlists ----------------------------------------------------------------------------

function playlistNote(playlist: Playlist) {
  if (playlist.comment?.startsWith('Auto-imported')) return 'Kept in sync with a playlist file on the server.';
  if (playlist.readonly) return 'Managed by the server.';
  return null;
}

const PLAYLIST_MIXES = 8;
export function Playlists() {
  const playlists = useKept('playlists', from => from.playlists());
  const genres = useKept('genres', from => from.genres());
  const decades = useResource('decades', libraryDecades);
  const history = useKept('albums:frequent:0:1', from => from.albums('frequent', 0, 1));
  const mixes = useMemo(() => buildMixes(genres?.ok ? genres.value : [], decades?.ok ? decades.value : [], !!(history?.ok && history.value.length)),
    [genres, decades, history]);
  return <>
    <Head title="Playlists" />
    <section className="shelf-section" aria-labelledby="yours">
      <div className="section-head"><h2 id="yours">Yours</h2><NewPlaylist /></div>
      <Pending result={playlists} waiting="Loading playlists">{list => list.length ? <ul className="rows">
        {list.map(playlist => <PlaylistRow key={playlist.id} playlist={playlist} />)}
      </ul> : <Status>No playlists yet.</Status>}</Pending>
    </section>
    <section className="shelf-section" aria-labelledby="automatic">
      <div className="section-head"><h2 id="automatic">Automatic</h2><SeeAll what="mixes" go={() => nav.go({ view: 'mixes' })} /></div>
      <ul className="rows">
        {/* The first few; the Mixes page has them all. */}
        {mixes.slice(0, PLAYLIST_MIXES).map(mix =><li key={mix.id} className="playable">
          <PlayOver label={mix.name} play={async () => {
            const drawn = await mixTracks(mix);
            if (drawn.ok && drawn.value.length) { await player.play(drawn.value, 0); showNowPlaying(); }
          }} />
          <button type="button" onClick={event => { travel(mix.id, event.currentTarget); nav.go({ view: 'mix', id: mix.id }); }}>
            <MixTile mix={mix} travels={mix.id === morph.id} />
            <span className="row-text"><span className="row-name">{mix.name}</span><span className="row-sub row-desc">{mix.description}</span></span>
          </button>
        </li>)}
      </ul>
    </section>
    <KeptSection />
    <Stations />
    <ExtensionSections />
  </>;
}

// A playlist on the Playlists page. It drags (its songs), and records, artists, songs, and other
// playlists drop onto it to be added at the end; held over it, a drag opens it, to be dropped
// between its songs. One the server manages refuses, saying why.
function PlaylistRow({ playlist }: { playlist: Playlist }) {
  const note = playlistNote(playlist);
  // Not onto itself.
  const notItself = () => { const drag = activeDrag(); return !(drag?.payload.kind === 'playlist' && drag.payload.ids.includes(playlist.id)); };
  const { over, handlers } = useDropTarget(payload => void dropOnPlaylist(playlist, payload, note), { enabled: !playlist.readonly, accepts: notItself });
  const spring = useSpringOpen(() => nav.go({ view: 'playlist', id: playlist.id }), () => !playlist.readonly && notItself());
  // The server's own playlists refuse: no outline, a pointer that says no, and the reason.
  const refuse = (event: DragEvent<HTMLElement>) => { if (playlist.readonly && carriesItems(event.dataTransfer)) refuseDrop(playlist, note); };
  return <li className={`playable${over ? ' drop-over' : ''}`} {...handlers}
    onDragEnter={event => { handlers.onDragEnter(event); spring.onDragEnter(event); refuse(event); }}
    onDragLeave={event => { handlers.onDragLeave(event); spring.onDragLeave(event); }}
    onDrop={event => { handlers.onDrop(event); refuse(event); }}>
    <PlayOver label={splitTitle(playlist.name).main} play={() => playTarget({ kind: 'playlist', playlist })} />
    <button type="button" onClick={event => { travel(playlist.id, event.currentTarget); nav.go({ view: 'playlist', id: playlist.id }); }}
      onContextMenu={event => openMenu(event, { kind: 'playlist', playlist })}
      draggable={canDrag()} onDragStart={event => startDrag(event, { kind: 'playlist', playlist })}>
      <Cover id={playlist.coverArt} name={playlist.name} size={160} className={playlist.id === morph.id ? 'morph' : undefined} />
      <span className="row-text">
        <span className="row-name">{splitTitle(playlist.name).main}</span>
        <span className="row-sub">{plural(playlist.songCount, 'song')}, {length(playlist.duration)}</span>
        {note?.startsWith('Kept in sync') && <span className="row-badge" title={note}>Synced from a file</span>}
      </span>
      <ContainerMark kind="playlist" id={playlist.id} />
    </button>
  </li>;
}

function NewPlaylist() {
  const [naming, setNaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!naming) return <button type="button" className="text-button new-playlist" onClick={() => setNaming(true)}><Plus aria-hidden="true" />New playlist</button>;
  return <form className="inline-form" onSubmit={async event => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name) return;
    setError(await createPlaylist(name, []));
  }}>
    <input name="name" autoFocus placeholder="Name the playlist" aria-label="New playlist name" onKeyDown={event => { if (event.key === 'Escape') setNaming(false); }} />
    <button type="submit" className="text-button">Create</button>
    <button type="button" className="text-button quiet" onClick={() => setNaming(false)}>Cancel</button>
    {error && <span className="note" role="alert">{error}</span>}
  </form>;
}

// An automatic playlist shows the sleeves it drew. The draw is loaded when the tile scrolls into view
// and kept for the session, so the tile always matches what the page will play.
function MixTile({ mix, tracks, large = false, travels = false }: { mix: Mix; tracks?: Track[] | null; large?: boolean; travels?: boolean }) {
  const [drawn, setDrawn] = useState<Track[] | null>(null);
  const [sleeves, setSleeves] = useState<string[] | null>(null);
  const tile = useRef<HTMLDivElement>(null);
  const session = useLibraryEpoch();
  useEffect(() => {
    if (tracks !== undefined || !tile.current) return;
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return;
      observer.disconnect();
      // A mix of whole records shows their sleeves from the list of them, not from a draw that
      // reads every record's songs.
      if (mix.covers) void mix.covers().then(result => { if (live && result.ok) setSleeves(result.value); });
      else void mixTracks(mix).then(result => { if (live && result.ok) setDrawn(result.value); });
    }, { root: nav.scroller, rootMargin: '200px' });
    observer.observe(tile.current);
    return () => { live = false; observer.disconnect(); };
  }, [mix.id, tracks, session]);
  const list = tracks ?? drawn ?? [];
  const covers = (tracks === undefined && sleeves ? [...new Set(sleeves)] : [...new Map(list.filter(t => t.coverArt).map(t => [t.albumId ?? t.coverArt, t.coverArt!])).values()]).slice(0, 4);
  const classes = `cover mix-tile${large ? ' head-cover' : ''}${travels ? ' morph' : ''}`;
  // Four records' sleeves in a square; with fewer (a decade with little in it), the first record's
  // whole; with none yet, or none at all, the mix's name.
  if (!covers.length) return <div ref={tile} className={`${classes} cover-type`} aria-hidden="true"><span>{mix.name}</span></div>;
  if (covers.length < 4) return <div ref={tile} className={`${classes} mosaic single`} aria-hidden="true">
    <img src={api.coverUrl(covers[0], large ? 600 : 300)} alt="" loading="lazy" decoding="async" />
  </div>;
  return <div ref={tile} className={`${classes} mosaic`} aria-hidden="true">
    {covers.map(id => <img key={id} src={api.coverUrl(id, large ? 300 : 80)} alt="" loading="lazy" decoding="async" />)}
  </div>;
}

export function PlaylistPage({ id }: { id: string }) {
  const view = usePlaylist(id);
  if (view.deleted) return <Status>This playlist has been deleted.</Status>;
  if (!view.playlist) return view.loadError ? <Status>{view.loadError}</Status> : <p className="status loading">Opening the playlist</p>;
  return <PlaylistEditor view={view} playlist={view.playlist} />;
}

// Edits show at once and are saved one at a time, in order (see PlaylistEditor in library.ts).
// A refused edit disappears and its reason is shown; later edits still apply.
function PlaylistEditor({ view, playlist }: { view: PlaylistView; playlist: Playlist }) {
  const editor = playlistEditor(playlist.id);
  const { tracks } = view;
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const editable = !playlist.readonly;
  const stopRenaming = () => { setRenaming(false); requestAnimationFrame(() => renameButton.current?.focus()); };
  // Records, artists, and songs dropped on the page join the end; onto the list, before that song.
  const drop = useDropTarget(payload => void dropOnPlaylist(playlist, payload, null), { enabled: editable });
  return <div className={`drop-area${drop.over ? ' drop-over' : ''}`} {...drop.handlers}>
    <Head title={playlist.name} cover={<Cover id={playlist.coverArt} name={playlist.name} size={600} className="head-cover" eager />}>
      {renaming && <form className="inline-form" onSubmit={event => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get('name') ?? '').trim();
        stopRenaming();
        if (value && value !== playlist.name) void editor.rename(value);
      }}>
        <input name="name" defaultValue={playlist.name} autoFocus aria-label="Playlist name" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); stopRenaming(); } }} />
        <button type="submit" className="text-button">Save</button>
        <button type="button" className="text-button quiet" onClick={stopRenaming}>Cancel</button>
      </form>}
      <p className="byline"><span>{plural(tracks.length, 'song')}, {length(!view.saving && tracks.length === playlist.songCount
        // The server's total, as on the Playlists page; a running sum only while edits are pending.
        ? playlist.duration : tracks.reduce((sum, t) => sum + (t.duration ?? 0), 0))}{view.saving && '. Saving changes'}</span></p>
      {(playlist.comment && !playlist.comment.startsWith('Auto-imported')) && <p className="note">{playlist.comment}</p>}
      {playlistNote(playlist) && <p className="note">{playlistNote(playlist)}</p>}
      <Actions tracks={tracks}>
        {editable && !renaming && <button ref={renameButton} type="button" className="text-button" onClick={() => setRenaming(true)}>Rename</button>}
        <MoreButton target={{ kind: 'playlist', playlist }} />
        <ExportButton name={playlist.name} tracks={tracks} />
        {!view.saving && <KeepButton kind="playlist" id={playlist.id} name={playlist.name} coverArt={playlist.coverArt} tracks={tracks} />}
      </Actions>
      {view.error && <p className="note" role="alert">{view.error}</p>}
    </Head>
    {tracks.length ? <TrackTable tracks={tracks} showAlbum playlist={playlist}
      onMove={editable ? (from, to) => void editor.move(from, to) : undefined}
      onRemove={editable ? indexes => void editor.removeAt(indexes) : undefined}
      onDropItems={editable ? (payload, at) => void dropOnPlaylist(playlist, payload, null, at) : undefined} />
      : <Status>This playlist is empty.</Status>}
  </div>;
}

export function MixPage({ id }: { id: string }) {
  const mix = mixById(id);
  const [draw, setDraw] = useState(0);
  const [result, setResult] = useState<Result<Track[]>>();
  const [saved, setSaved] = useState<string | null>(null);
  const session = useLibraryEpoch();
  useEffect(() => {
    if (!mix) return;
    let live = true;
    setResult(undefined); setSaved(null);
    void mixTracks(mix, draw > 0).then(r => { if (live) setResult(r); });
    return () => { live = false; };
  }, [id, draw, session]);
  if (!mix) return <Status>This automatic playlist no longer exists.</Status>;
  const tracks = result?.ok ? result.value : null;
  return <>
    <Head title={mix.name} cover={<MixTile mix={mix} tracks={result ? tracks : null} large />}>
      <p className="byline"><span>{mix.description}</span></p>
      <Actions tracks={tracks}>
        {mix.id !== 'recent' && <button type="button" className="text-button" onClick={() => setDraw(d => d + 1)}>Draw again</button>}
        <button type="button" className="text-button" disabled={!tracks?.length} onClick={async () => {
          const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
          setSaved(await createPlaylist(`${mix.name}, ${date}`, tracks!.map(t => t.id)));
        }}>Save as playlist</button>
        {tracks && <KeepButton kind="mix" id={mix.id} name={mix.name} tracks={tracks} />}
      </Actions>
      {saved && <p className="note">{saved}</p>}
    </Head>
    <Pending result={result} waiting="Choosing songs">{list => list.length
      ? <TrackTable tracks={list} showAlbum />
      : <Status>Nothing in your library fits this one yet.</Status>}</Pending>
  </>;
}

// Favorites, search, queue --------------------------------------------------------------

export function Favorites() {
  const result = useKept('starred', from => from.starred());
  return <>
    <Head title="Favorites" />
    <Pending result={result} waiting="Collecting favorites">{({ tracks, albums, artists }) => !tracks.length && !albums.length && !artists.length
      ? <Status>No favorites yet.</Status>
      : <>
        {tracks.length > 0 && <section className="shelf-section"><h2>Songs</h2><Actions tracks={tracks} /><TrackTable tracks={tracks} showAlbum /></section>}
        {albums.length > 0 && <section className="shelf-section"><h2>Records</h2><AlbumGrid albums={albums} /></section>}
        {artists.length > 0 && <section className="shelf-section"><h2>Artists</h2><ArtistNames artists={artists} /></section>}
      </>}</Pending>
  </>;
}

function ArtistNames({ artists }: { artists: Artist[] }) {
  const drags = canDrag();
  return <ul className="names">{artists.map(artist => <li key={artist.id} className="playable">
    <button type="button" data-warm={`artist:${artist.id}`} onClick={() => nav.go({ view: 'artist', id: artist.id })}
      draggable={drags} onDragStart={event => startDrag(event, { kind: 'artist', artist })}>
      {/* The server's picture of the artist (a photo, or one of their sleeves); only for the eye. */}
      <span className="artist-thumb" aria-hidden="true"><Cover id={artist.coverArt} name={artist.name} size={96} portrait /></span>
      <span className="artist-label">{artist.name}{artist.albumCount > 0 && <> <span>{plural(artist.albumCount, 'record')}</span></>}</span></button>
    <PlayOver small label={artist.name} play={() => playTarget({ kind: 'artist', artist })} />
  </li>)}</ul>;
}

// Past this many songs the queue is windowed, and windowed rows can't fold away.
const QUEUE_FOLD_LIMIT = 120;
export function Queue() {
  const queue = usePlayer(s => s.queue);
  const entryIds = usePlayer(s => s.entryIds);
  const index = usePlayer(s => s.index);
  const playing = usePlayer(s => s.playing);
  const radio = usePlayer(s => s.radio);
  const repeat = usePlayer(s => s.repeat);
  const shuffle = usePlayer(s => s.shuffle);
  const autoplay = usePlayer(s => s.autoplay);
  const away = usePlayer(s => s.reach.away);
  const settings = useSettings();
  const [saved, setSaved] = useState<string | null>(null);
  const connected = usePlayer(s => s.connected);
  const [saving, setSaving] = useState(false);
  const [showPlayed, setShowPlayed] = useState(false);
  const mover = useRef<Mover | null>(null);
  const foldable = index > 0 && queue.length <= QUEUE_FOLD_LIMIT;
  const folded = foldable && !showPlayed;
  const nowTrack = queue[index];
  // Group upcoming songs by record where two or more in a row come from one record that isn't the
  // playing one (a shuffled queue, a playlist or radio stays a plain list), and keep quiet
  // autoplay labels where autoplay appended runs. Stopped, every song is upcoming.
  const groups = useMemo<TrackGroup[]>(() => {
    const added = addedRuns(autoplay, entryIds).map(at => ({ at, label: 'Added by autoplay', quiet: true }));
    const addedAt = new Set(added.map(g => g.at));
    const addedIds = new Set(autoplay.added);
    const parts: TrackGroup[] = [];
    if (index > 0 && !folded) parts.push({ at: 0, label: 'Played', quiet: true });
    // Record headings only in a queue short enough to fold; autoplay's labels, and the rule
    // closing each of its runs, at any length.
    const headed = queue.length <= QUEUE_FOLD_LIMIT;
    const isAdded = (i: number) => addedIds.has(entryIds[i]);
    const recordOf = (track: Track) => isStation(track) ? '' : track.albumId ?? track.album;
    let prevKey = nowTrack ? recordOf(nowTrack) : '';
    // Where the last headed run ended, a record's or autoplay's: a song there that heads
    // nothing gets a bare rule, so it doesn't read as one of the run's songs.
    let headEnd = -1;
    for (let i = index + 1; i < queue.length; i++) {
      const track = queue[i];
      const recKey = recordOf(track);
      // Where autoplay's songs start or stop: a record's run never crosses one, so a song queued
      // by hand after autoplay's from the same record isn't headed as one of them. The playing
      // entry counts when autoplay added it: the songs after the last of its run are set off too.
      const crossed = (i > index + 1 || isAdded(index)) && isAdded(i - 1) !== isAdded(i);
      const ruled = (i === headEnd || (crossed && !isAdded(i))) && !addedAt.has(i);
      if (headed && recKey && (recKey !== prevKey || crossed) && !addedAt.has(i)) {
        let end = i + 1;
        while (end < queue.length && recordOf(queue[end]) === recKey && isAdded(end) === isAdded(i) && !addedAt.has(end)) end++;
        if (end - i >= 2) {
          const run = queue.slice(i, end);
          const recTitle = splitTitle(track.album);
          const dur = run.reduce((sum, t) => sum + (t.duration ?? 0), 0);
          // The record's artist when its songs agree on one (a song that doesn't say isn't against
          // it); otherwise the singer only when every song is theirs.
          const albumArtists = new Set(run.map(t => t.albumArtist).filter(Boolean));
          const credit = albumArtists.size === 1 ? [...albumArtists][0] : run.every(t => t.artist === track.artist) ? track.artist : null;
          parts.push({
            at: i,
            label: recTitle.main,
            record: {
              id: track.albumId,
              name: recTitle.main,
              coverArt: track.coverArt,
              sub: [credit, recTitle.extra, plural(run.length, 'song'), dur > 0 ? length(dur) : null].filter(Boolean).join(', '),
            },
          });
          headEnd = end;
        }
      }
      if (ruled && headEnd <= i) parts.push({ at: i, label: '', rule: true });
      prevKey = recKey;
    }
    return [...parts, ...added].sort((a, b) => a.at - b.at);
  }, [autoplay, entryIds, index, folded, queue, nowTrack]);
  const drop = useDropTarget(payload => void dropOnQueue(payload));
  const area = `drop-area queue-page${drop.over ? ' drop-over' : ''}`;
  if (!queue.length) return <div className={area} {...drop.handlers}><h1 className="sr-only">Queue</h1><Status>Nothing queued.</Status></div>;
  const serverTracks = connected && !away ? queue.filter(t => t.source === 'navidrome') : [];
  const upcoming = queue.length - index - 1;
  const upcomingSeconds = queue.slice(index + 1).reduce((sum, t) => sum + (t.duration ?? 0), 0);
  const repeats = repeat === 'all' ? 'the queue repeats' : repeat === 'one' ? 'this song repeats' : null;
  const modes = shuffle ? (repeats ? `Shuffled, and ${repeats}.` : 'Shuffled.') : repeats && `${repeats[0].toUpperCase()}${repeats.slice(1)}.`;
  const follows = !radio && repeat === 'off';
  const endsOnSong = follows && upcoming === 0 && queue.at(-1)?.source === 'navidrome';
  const offer = endsOnSong && !settings.autoplay && !away;
  const nowTitle = nowTrack ? splitTitle(nowTrack.title, nowTrack.album) : null;
  // The header stands in for the playing song's row, so its menu and Alt+Up/Down move the song as
  // the row's do, through the list's own move: one at a time, and said aloud.
  const reorder = { index, length: queue.length, move: (to: number) => mover.current?.(index, to, false) };
  return <div className={area} {...drop.handlers}>
    <h1 className="sr-only">Queue</h1>
    {nowTrack && nowTitle && <header className="queue-now" onContextMenu={event => openMenu(event, { kind: 'tracks', tracks: [nowTrack], indexes: [index], from: { queue: true }, reorder })}
      onKeyDown={event => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        event.preventDefault();
        reorder.move(index + (event.key === 'ArrowUp' ? -1 : 1));
      }}>
      {/* The deck beside it already names the song; the page is about what follows. */}
      <h2 className="display">{upcoming > 0 ? 'Up next' : 'Queue'}</h2>
      <p className="facts">
        <span className="queue-after"><Wave playing={playing} />{upcoming > 0 ? 'After' : 'Playing'} <button type="button" className="link" aria-label={`${playing ? 'Pause' : 'Resume'} ${nowTitle.main}`} onClick={player.toggle}>{nowTitle.main}</button></span>
        {nowTrack.album && (nowTrack.albumId && !isStation(nowTrack)
          ? <button type="button" className="link queue-from" data-warm={`album:${nowTrack.albumId}`} onClick={() => nav.go({ view: 'album', id: nowTrack.albumId! })}>{splitTitle(nowTrack.album).main}</button>
          : <span className="queue-from">{splitTitle(nowTrack.album).main}</span>)}
      </p>
    </header>}
    <div className="queue-tally">
      <p>
        {upcoming > 0 ? <><b>{plural(upcoming, 'song')} to come,</b> {length(upcomingSeconds)}</> : <b>This is the last song.</b>}
        {modes && <>{', '}<span>{modes}</span></>}
        {offer && <>{' '}<button type="button" className="link" onClick={() => void updateSettings({ autoplay: true })}>Keep playing similar songs</button></>}
      </p>
      <div className="actions">
        {serverTracks.length > 0 && <button type="button" className="text-button" disabled={saving} aria-busy={saving} onClick={async () => {
          setSaving(true); setSaved(null);
          const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
          try { setSaved(await createPlaylist(`Queue, ${date}`, serverTracks.map(t => t.id))); }
          finally { setSaving(false); }
        }}>{serverTracks.length === queue.length ? 'Save as playlist' : 'Save server songs as playlist'}</button>}
        {foldable && <button type="button" className="text-button" aria-expanded={showPlayed} onClick={() => setShowPlayed(v => !v)}>{showPlayed ? 'Hide played' : `Show played`}</button>}
        <button type="button" className="text-button quiet clear-queue" disabled={upcoming < 1} onClick={() => void player.clear()}>Clear up next</button>
      </div>
    </div>
    {saved && <p className="note" role="alert">{saved}</p>}
    <div className={`queue-next${folded ? ' played-folded' : ''}`}>
      <TrackTable tracks={queue} queue mover={mover} hideIndex={!showPlayed && queue.length <= QUEUE_FOLD_LIMIT ? index : -1}
        onPick={(i, entry) => player.jump(i, entry)} onMove={(from, to) => void player.move(from, to)} onRemove={indexes => void player.remove(indexes)}
        onDropItems={(payload, at) => void dropOnQueue(payload, at)} groups={groups} />
    </div>
  </div>;
}

export function LyricsPage() {
  return <Lyrics />;
}

export function SettingsView() {
  const settings = useSettings();
  const error = useSettingsError();
  const mode = usePlayer(s => s.mode);
  const row = (key: Exclude<keyof typeof settings, 'outputDevice' | 'checkForUpdates' | 'keptLimitMb' | 'diagnostics' | 'playCountsAt' | 'streamQuality'>, title: string, detail?: string) => <label className="setting">
    <input type="checkbox" checked={settings[key]} onChange={event => void updateSettings({ [key]: event.target.checked })} />
    <span><strong>{title}</strong>{detail && <span>{detail}</span>}</span>
  </label>;
  return <>
    <Head title="Settings" />
    <section className="settings">
      <h2>Lyrics</h2>
      {row('lyricsLookup', 'Look up missing lyrics on LRCLIB', 'Sends the title, artist, and album to lrclib.net.')}
      <h2>Queue</h2>
      {row('autoplay', 'Keep playing similar songs when the queue ends')}
      <h2>Your server</h2>
      {row('reportPlays', 'Report what you play')}
      {settings.reportPlays && <label className="setting choice">
        <span><strong>Count a play after</strong></span>
        <select value={settings.playCountsAt} onChange={event => void updateSettings({ playCountsAt: Number(event.target.value) as PlayCountsAt })}>
          {PLAY_COUNTS_AT.map(percent => <option key={percent} value={percent}>{percent}% of the song</option>)}
        </select>
      </label>}
      <QueuedPlays />
      {row('syncQueue', 'Sync the queue across devices')}
      <div className="server-actions"><Disconnect />{mode === 'web' && <SignOut />}</div>
      {keptSupported && <KeptSettings />}
      {mode === 'desktop' && <>
        <h2>Sound</h2>
        <OutputSetting />
        <label className="setting choice">
          <span><strong>Streaming quality</strong><span>Applies from the next song.</span></span>
          <select value={settings.streamQuality} onChange={event => void updateSettings({ streamQuality: event.target.value === 'original' ? 'original' : Number(event.target.value) as StreamQuality })}>
            {STREAM_QUALITIES.map(quality => <option key={quality} value={quality}>{quality === 'original' ? 'Original file' : `MP3, ${quality} kbps`}</option>)}
          </select>
        </label>
        {row('exclusiveOutput', 'Exclusive output', 'Other apps go quiet while Squiggly plays.')}
        <UpdateSettings />
        <h2>Window</h2>
        {row('closeToTray', 'Keep playing in the tray when the window closes')}
        {row('miniOnTop', 'Keep the mini player on top')}
        {diagnosticsBuilt && <><h2>Diagnostics</h2><DiagnosticsSwitch /></>}
      </>}
      {error && <p className="note" role="alert">{error}</p>}
      <ThemeSettings />
      <KeySettings />
      {mode === 'desktop' && <ExtensionsSettings />}
      <SharesSettings />
    </section>
  </>;
}

// Finished plays waiting while the server was out of reach (desktop and Android).
function QueuedPlays() {
  const count = usePlayer(s => s.queuedPlays);
  if (!count) return null;
  return <p className="note">{plural(count, 'play')} waiting for your server.</p>;
}

// Updates from GitHub releases (apps/desktop/main/updates.ts). Development builds have none.
function UpdateSettings() {
  const update = usePlayer(s => s.update);
  const settings = useSettings();
  if (!update || update.mode === 'off') return null;
  const bridge = window.squiggly!.updates;
  const status = {
    idle: `This is Squiggly ${update.current}.`,
    checking: 'Checking for updates.',
    'up-to-date': `Squiggly ${update.current} is the latest version.`,
    available: `Squiggly ${update.version} is out. You have ${update.current}.`,
    downloading: `Downloading Squiggly ${update.version}${update.percent !== null ? `, ${update.percent}%` : ''}.`,
    ready: `Squiggly ${update.version} is ready. It installs when you restart or quit.`,
    error: update.error ?? 'Couldn\'t check for updates.',
  }[update.status];
  return <>
    <h2>Updates</h2>
    <label className="setting">
      <input type="checkbox" checked={settings.checkForUpdates} onChange={event => void updateSettings({ checkForUpdates: event.target.checked })} />
      <span><strong>Check for updates</strong></span>
    </label>
    <div className="setting-action">
      <p><span role="status">{status}</span></p>
      {update.status === 'ready' && <button type="button" className="text-button" onClick={() => void bridge.install()}>Restart to update</button>}
      {update.status === 'available' && <button type="button" className="text-button" onClick={() => void bridge.open()}>Open the release page</button>}
      {!['checking', 'downloading', 'ready'].includes(update.status) && <button type="button" className="text-button" onClick={() => void bridge.check()}>Check now</button>}
    </div>
  </>;
}

// Which device plays. The player's note about a failed output (PlayerNotice in App.tsx) opens
// Settings here with the choice focused.
let focusOutput = false;
const outputFocus = new Set<() => void>();
export function showOutputSetting() {
  focusOutput = true;
  nav.go({ view: 'settings' });
  // Already on Settings: the choice is there to take focus now.
  outputFocus.forEach(take => take());
}
function OutputSetting() {
  const settings = useSettings();
  const devices = usePlayer(s => s.devices);
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const take = () => {
      if (!focusOutput || !select.current) return;
      focusOutput = false;
      select.current.scrollIntoView({ block: 'center' });
      select.current.focus({ preventScroll: true });
    };
    take();
    outputFocus.add(take);
    return () => { outputFocus.delete(take); };
  }, []);
  return <label className="setting choice">
    <span><strong>Output</strong></span>
    <select ref={select} value={settings.outputDevice} onChange={event => void updateSettings({ outputDevice: event.target.value })}>
      {!devices.some(d => d.name === settings.outputDevice) && <option value={settings.outputDevice}>{settings.outputDevice === 'auto' ? 'System default' : `${outputDescription(settings.outputDevice) ?? settings.outputDevice} (disconnected)`}</option>}
      {devices.map(d => <option key={d.name} value={d.name}>{d.name === 'auto' ? 'System default' : d.description}</option>)}
    </select>
  </label>;
}

// Desktop betas with remote diagnostics built in (apps/desktop/main/remoteDiagnostics.ts). Off,
// the main process sends and writes nothing until it's turned on again. The beta marker
// (App.tsx) opens Settings here with the switch focused.
let focusDiagnostics = false;
const diagnosticsFocus = new Set<() => void>();
export function showDiagnosticsSetting() {
  focusDiagnostics = true;
  nav.go({ view: 'settings' });
  // Already on Settings: the switch is there to take focus now.
  diagnosticsFocus.forEach(take => take());
}
export function DiagnosticsSwitch() {
  const settings = useSettings();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const take = () => {
      if (!focusDiagnostics || !input.current) return;
      focusDiagnostics = false;
      input.current.scrollIntoView({ block: 'center' });
      input.current.focus({ preventScroll: true });
    };
    take();
    diagnosticsFocus.add(take);
    return () => { diagnosticsFocus.delete(take); };
  }, []);
  return <label className="setting">
    <input ref={input} type="checkbox" checked={settings.diagnostics} onChange={event => void updateSettings({ diagnostics: event.target.checked })} />
    <span><strong>Send diagnostics to the developer</strong><span>Errors and logs. Never passwords or tokens.</span></span>
  </label>;
}

// The browser build: the page's own sign-in, when the host asks for a password. Without one the
// page is open to whoever can reach it, and there is nothing here to sign out of.
function SignOut() {
  const access = usePlayer(s => s.access);
  const [busy, setBusy] = useState(false);
  if (access !== 'signed-in') return null;
  return <div className="setting-action">
    <button type="button" className="text-button" disabled={busy} onClick={async () => { setBusy(true); await player.signOut(); setBusy(false); }}>
      {busy ? 'Signing out' : 'Sign out'}</button>
  </div>;
}
// The desktop's main process, the Android bridge, or (in the browser) the host forgets the
// server and stops playback, and the app returns to the connect screen. In the browser only a
// server the page connected to itself can be dropped; the host's configured one stays, and the
// page can open the connect screen over it instead.
function Disconnect() {
  const serverName = usePlayer(s => s.serverName);
  const connected = usePlayer(s => s.connected);
  const web = usePlayer(s => s.mode === 'web');
  const pageConnection = usePlayer(s => s.pageConnection);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!connected) return null;
  // The host's configured server isn't the page's to drop, but the page can use another instead.
  if (web && !pageConnection) return <div className="setting-action">
    <p><span>Using {serverName ?? 'the host\'s server'}. Switching stops playback and empties the queue.</span></p>
    <button type="button" className="text-button" onClick={() => player.chooseServer(true)}>Connect to another server</button>
  </div>;
  return <div className="setting-action">
    <p><strong>Disconnect or switch server</strong>
      <span>Connected to {serverName ?? 'your server'}. {web ? 'You\'ll need the password again.'
        : keptSupported ? 'Forgets the saved sign-in and everything kept on this device.' : 'Forgets the saved sign-in.'}</span></p>
    <button type="button" className="text-button" disabled={busy} onClick={async () => {
      setBusy(true); setError(null);
      const result = await (web ? player : (window.squiggly ?? window.squigglyAndroid!.session)).disconnect();
      setBusy(false);
      if (!result.ok) setError(result.error);
    }}>{busy ? 'Disconnecting' : 'Disconnect'}</button>
    {error && <p className="note" role="alert">{error}</p>}
  </div>;
}

export function DiagnosticsView() {
  const diagnostics = usePlayer(s => s.diagnostics);
  const mode = usePlayer(s => s.mode);
  const audio = usePlayer(s => s.audio);
  const [message, setMessage] = useState<string | null>(null);
  if (mode === 'web') return <><Head title="Diagnostics" /><Status>Only in the desktop app.</Status></>;
  if (mode === 'android') return <><Head title="Diagnostics" /><Status>Only in the desktop app.</Status></>;
  return <>
    <Head title="Diagnostics">
      <p className="byline"><span>Running {length(diagnostics.uptimeSeconds)}{diagnostics.startupMs !== null && `, started in ${Math.round(diagnostics.startupMs)} ms`}</span></p>
      <div className="actions"><button type="button" className="text-button" onClick={async () => {
        const result = await window.squiggly!.exportDiagnostics(); setMessage(result.ok ? 'Report saved.' : result.error);
      }}>Save a report</button></div>
      {message && <p className="note">{message}</p>}
    </Head>
    <table className="facts"><tbody>
      {diagnostics.processes.map(p => <tr key={p.name}><th>{p.name}</th><td>{p.memoryMB.toFixed(0)} MB</td><td>{p.cpuPercent.toFixed(1)}% CPU</td></tr>)}
      <tr><th>Total memory</th><td>{diagnostics.processes.reduce((sum, p) => sum + p.memoryMB, 0).toFixed(0)} MB</td><td /></tr>
      <tr><th>Main thread delay</th><td>{diagnostics.eventLoopDelayMs.toFixed(1)} ms</td><td /></tr>
      <tr><th>Audio host messages</th><td>{diagnostics.playerMessagesPerSecond.toFixed(1)} per second</td><td /></tr>
      {/* What mpv decoded into and handed to the system, and on Linux what the sound server says it
          runs the sink at. What the DAC receives isn't reported. */}
      {audio?.decoderFormat && <tr><th>Decoded</th><td>{[audio.decoderFormat, kHz(audio.decoderRate)].filter(Boolean).join(' · ')}</td><td /></tr>}
      {audio?.outputBackend && <tr><th>Handed to</th><td>{[audio.outputBackend, kHz(audio.outputRate), audio.outputFormat].filter(Boolean).join(' · ')}</td><td /></tr>}
      {audio?.sink && <tr><th>Sink</th><td>{audio.sink.name}</td><td>{sinkSentence(audio.sink, audio.outputRate)}</td></tr>}
    </tbody></table>
  </>;
}

// Similar artists ---------------------------------------------------------------------------
// What the server's agents (Last.fm, Spotify) know. Nothing shows when they know nothing. An
// artist's biography is left out: the page is about their records.
function SimilarArtists({ artists }: { artists: ArtistInfo['similar'] }) {
  return <section className="shelf-section" aria-labelledby="similar-artists">
    <h2 id="similar-artists">Similar artists</h2>
    <ul className="similar">{artists.map(artist => <li key={artist.id}>
      <button type="button" className="link" data-warm={`artist:${artist.id}`} onClick={() => nav.go({ view: 'artist', id: artist.id })}>{artist.name}</button>
    </li>)}</ul>
  </section>;
}

// Discs --------------------------------------------------------------------------------------
// A record on more than one disc gets a heading per disc: its title where the files name one,
// else its number. A record on one disc, or with songs whose disc is unknown, stays one list.
function discGroups(tracks: Track[], titles: DiscTitle[] = []): TrackGroup[] | undefined {
  const discs = tracks.map(track => track.discNumber ?? null);
  if (discs.some(disc => disc === null) || new Set(discs).size < 2) return undefined;
  const named = new Map(titles.map(item => [item.disc, item.title]));
  return discs.flatMap((disc, i) => i > 0 && discs[i - 1] === disc ? [] : [{ at: i, label: named.get(disc!) ?? `Disc ${disc}` }]);
}

// Decades on Records ---------------------------------------------------------------------------
// The decades the automatic playlists found (mixes.ts), shared with the Playlists page. They are
// asked for only once Decade is opened (a handful of small requests), not on every visit to
// Records. Choosing one replaces the place, as a sort does, so Back returns with the filter on.
const decadeOf = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9990 && value % 10 === 0 ? value : null;
function Decades({ sort, decade }: { sort: AlbumListType | undefined; decade: number | null }) {
  const [open, setOpen] = useState(decade !== null);
  const shown = open || decade !== null;
  const found = useResource(shown ? 'decades' : null, libraryDecades);
  const known = found?.ok ? found.value : [];
  const decades = decade !== null && !known.includes(decade) ? [...known, decade].sort((a, b) => b - a) : known;
  const choose = (chosen: number | null) => nav.go({ view: 'records', ...(sort ? { sort } : {}), ...(chosen !== null ? { decade: chosen } : {}) }, true);
  return <>
    <button type="button" className={`decade-toggle${decade !== null ? ' on' : ''}`} aria-expanded={shown}
      onClick={() => { if (decade !== null) choose(null); setOpen(!shown); }}>Decade</button>
    {shown && <div className="decades" role="group" aria-label="Decade">
      {!found ? <span className="status-inline">Finding the decades in your library</span>
        : !found.ok ? <span className="status-inline">{found.error}</span>
        : !decades.length ? <span className="status-inline">No decade has enough songs yet.</span>
        : <>
          <button type="button" aria-pressed={decade === null} onClick={() => choose(null)}>All</button>
          {decades.map(value => <button key={value} type="button" aria-pressed={decade === value} onClick={() => choose(value)}>{value}s</button>)}
        </>}
    </div>}
  </>;
}

// Genres ---------------------------------------------------------------------------------------

const bySongs = (a: Genre, b: Genre) => b.songCount - a.songCount || a.name.localeCompare(b.name);
export function Genres() {
  const result = useKept('genres', from => from.genres());
  return <>
    <Head title="Genres" />
    <Pending result={result} waiting="Gathering genres">{genres => genres.length ? <GenreList genres={genres} />
      : <Status>No genres yet.</Status>}</Pending>
  </>;
}
// A library can hold thousands of genres (every tag its files use), so only the rows near the
// viewport are rendered, as on Artists. The grid's own columns and its first row's height give
// the rows their size; until they're measured, the first few genres stand in.
function GenreList({ genres }: { genres: Genre[] }) {
  const sorted = useMemo(() => onePerGenre(genres), [genres]);
  const list = useRef<HTMLUListElement>(null);
  const [shape, setShape] = useState<{ columns: number; row: number } | null>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const measure = () => {
      const item = element.firstElementChild;
      if (!item) return;
      const style = getComputedStyle(element);
      const next = { columns: Math.max(1, style.gridTemplateColumns.split(' ').length), row: item.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0) };
      setShape(s => s && s.columns === next.columns && s.row === next.row ? s : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const offsets = useMemo(() => shape ? Array.from({ length: Math.ceil(sorted.length / shape.columns) + 1 }, (_, i) => i * shape.row) : [0], [sorted.length, shape]);
  const [first, last] = useVisibleRows(list, offsets);
  const shown = shape ? sorted.slice(first * shape.columns, last * shape.columns) : sorted.slice(0, 8);
  return <ul ref={list} className="genre-wall" style={shape ? { paddingTop: offsets[first], paddingBottom: offsets[offsets.length - 1] - offsets[last] } : undefined}>
    {shown.map(genre => <GenreTile key={genre.name} genre={genre} />)}
  </ul>;
}
// Files spell a genre their own ways: "Hip-Hop", "Hip Hop", "hiphop". The one with the most songs
// stands for them on the wall, and its page links to the rest.
const spellingOf = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') || name;
function onePerGenre(genres: readonly Genre[]): Genre[] {
  const seen = new Set<string>();
  return [...genres].sort(bySongs).filter(genre => { const key = spellingOf(genre.name); return !seen.has(key) && !!seen.add(key); });
}
function GenreTile({ genre }: { genre: Genre }) {
  const epoch = useLibraryEpoch();
  const [covers, setCovers] = useState<string[]>(() => cachedGenreCovers(genre.name) ?? []);
  useEffect(() => {
    setCovers(cachedGenreCovers(genre.name) ?? []);
    return subscribeGenreCovers(genre.name, setCovers);
  }, [genre.name, epoch]);
  return <li>
    <button type="button" onClick={() => nav.go({ view: 'genre', name: genre.name })}>
      <span className="genre-sleeves" aria-hidden="true">{covers.map(id => <StripSleeve key={id} id={id} size={300} />)}</span>
      <span className="tile-name">{genre.name}</span>
      <span className="tile-sub">{plural(genre.songCount, 'song')}, {plural(genre.albumCount, 'record')}</span>
    </button>
  </li>;
}

// One genre's songs, 200 at a time as the list nears its end, like Tracks.
const GENRE_PAGE = 200;
export function GenrePage({ name }: { name: string }) {
  const tracks = usePaged<Track>(`genre:${name}`, GENRE_PAGE, offset => [`genre:${name}:${offset}:${GENRE_PAGE}`, () => api.songsByGenre(name, offset, GENRE_PAGE)]);
  const sentinel = useMore(tracks.more, tracks.items.length);
  const genres = useKept('genres', from => from.genres());
  const genre = genres?.ok ? genres.value.find(g => g.name === name) : undefined;
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Shuffle draws from the whole genre, not just the songs loaded so far.
  const shuffle = async () => {
    setProblem(null); setBusy(true);
    const asked = playRequests();
    const drawn = await api.randomSongs({ size: 500, genre: name });
    setBusy(false);
    // Something else started playing while the songs were on their way; that stays.
    if (playRequests() !== asked) return;
    if (!drawn.ok) { setProblem(drawn.error); return; }
    if (drawn.value.length) { await player.play(drawn.value, 0); showNowPlaying(); }
  };
  const spellings = genres?.ok ? genres.value.filter(g => g.name !== name && spellingOf(g.name) === spellingOf(name)).sort(bySongs) : [];
  return <StripRoom covers={sleevesOf(tracks.items)}>
    <Head title={name}>
      {genre && <p className="byline"><span>{plural(genre.songCount, 'song')}, {plural(genre.albumCount, 'record')}</span></p>}
      {spellings.length > 0 && <p className="byline">Also tagged {spellings.map((g, i) => <Fragment key={g.name}>{i > 0 && ', '}<button type="button" className="link" onClick={() => nav.go({ view: 'genre', name: g.name })}>{g.name}</button></Fragment>)}</p>}
      <div className="actions">
        <button type="button" className="play-action" disabled={!tracks.items.length} onClick={() => void player.play(tracks.items, 0).then(showNowPlaying)}>
          <span className="disc"><Glyph kind="play" /></span><span className="action-label">Play</span>
        </button>
        <button type="button" className="text-button icon-action" title="Shuffle" disabled={busy || !tracks.items.length} onClick={() => void shuffle()}><ShuffleIcon aria-hidden="true" /><span className="action-label">Shuffle</span></button>
      </div>
      {problem && <p className="note" role="alert">{problem}</p>}
    </Head>
    {tracks.items.length ? <TrackTable tracks={tracks.items} showAlbum /> : tracks.done
      ? <Status>No songs are tagged {name}.</Status>
      : tracks.error ? <Status>{tracks.error}</Status> : <p className="status loading">Gathering songs</p>}
    {tracks.error && tracks.items.length > 0 && <Status>{tracks.error}</Status>}
    <div ref={sentinel} className="sentinel" />
  </StripRoom>;
}

// Home ---------------------------------------------------------------------------------------------
// The inside of the sleeve: the record played last (or newest when nothing has been played yet) to
// pick up again, then recent sleeves and a short ranking. Both headings open the full lists.
const SHELF = 12;
export function Home() {
  const recent = useKept(`albums:recent:0:${SHELF}`, from => from.albums('recent', 0, SHELF));
  const newest = useKept(`albums:newest:0:${SHELF}`, from => from.albums('newest', 0, SHELF));
  const frequent = useKept(`albums:frequent:0:${SHELF}`, from => from.albums('frequent', 0, SHELF));
  const playingAlbumId = usePlayer(s => current(s)?.albumId);

  const recentList = recent?.ok ? recent.value : [];
  const newestList = newest?.ok ? newest.value : [];
  const frequentList = frequent?.ok ? frequent.value : [];

  // Lead with the record played last, as the latest answer has it (on the desktop, what was kept
  // from last time, then the server's); with no history yet, the newest arrival. Until what was
  // played lately is known, or a moment without it, nothing leads. The record on the deck when
  // the lead was first chosen is passed over for the one before it, for the whole visit, so
  // pressing the lead's Play doesn't swap it for another.
  const [patient, setPatient] = useState(true);
  useEffect(() => { const timer = setTimeout(() => setPatient(false), TOGETHER_MS); return () => clearTimeout(timer); }, []);
  const passedOver = useRef<{ id: string | null } | null>(null);
  const leadFromRecent = recentList.length > 0;
  const pool = leadFromRecent ? recentList : newestList;
  const skip = passedOver.current ? passedOver.current.id : playingAlbumId ?? null;
  const ready = !!passedOver.current || recentList.length > 0 || ((recent !== undefined || !patient) && newest !== undefined);
  const lead = !ready ? null : pool.length > 1 && pool[0].id === skip ? pool[1] : pool[0] ?? null;
  // Only once there's a lead to keep: an empty one is never the visit's.
  if (lead && !passedOver.current) passedOver.current = { id: playingAlbumId ?? null };
  // The lead shows once on the page: not again among the records played lately or the arrivals.
  const lately = recentList.filter(r => r.id !== lead?.id).slice(0, 6);
  const arrivals = newestList.filter(r => r.id !== lead?.id && !lately.some(shown => shown.id === r.id));

  const showMost = !frequent || !frequent.ok || frequentList.length > 0;
  const showLately = !recent || !recent.ok || lately.length > 0;

  const [who] = lead ? lead.artists?.length ? lead.artists : [{ id: lead.artistId ?? '', name: lead.artist }] : [];
  return <LeadRoom className="home-page" name={who?.name ?? null} coverArt={lead?.coverArt ?? null}>{photo => <>
    <h1 className="sr-only">Home</h1>
    {lead && <HomeLead album={lead} reason={leadFromRecent ? 'Last played' : 'New arrival'} photo={photo} />}
    {showLately && <section className="home-lately" aria-labelledby="home-recent" aria-busy={!recent || undefined}>
      <div className="heading">
        <h2 id="home-recent"><button type="button" className="heading-link" onClick={() => nav.go({ view: 'records', sort: 'recent' })}>Played lately</button></h2>
      </div>
      {!recent ? <p className="status loading">Checking what you played lately</p>
        : !recent.ok ? <Status>{recent.error}</Status>
        : <AlbumGrid albums={lately} cols={6} />}
    </section>}
    {showMost && <section className="home-most" aria-labelledby="home-frequent" aria-busy={!frequent || undefined}>
      <div className="heading">
        <h2 id="home-frequent"><button type="button" className="heading-link" onClick={() => nav.go({ view: 'records', sort: 'frequent' })}>Most played</button></h2>
      </div>
      {!frequent ? <p className="status loading">Gathering your most played</p>
        : !frequent.ok ? <Status>{frequent.error}</Status>
        : <div className="home-most-split"><HomePeople /><HomeRanks albums={frequentList.slice(0, 7)} /></div>}
    </section>}
    <YearsAgo />
    {(!newest || !newest.ok || arrivals.length > 0) && <section className="home-new" aria-labelledby="home-newest" aria-busy={!newest || undefined}>
      <div className="heading">
        <h2 id="home-newest"><button type="button" className="heading-link" onClick={() => nav.go({ view: 'records' })}>New arrivals</button></h2>
      </div>
      {!newest ? <ShelfWaiting id="home-newest-wait" title="New arrivals" bare />
        : !newest.ok ? <Status>{newest.error}</Status>
        : <AlbumGrid albums={arrivals.slice(0, 6)} cols={6} />}
    </section>}
    <HomeMixes />
    <Elsewhere />
  </>}</LeadRoom>;
}

// The first spread. With a picture of the artist, it fills the top of the page and fades into the
// page's colour under the title; without one, the sleeve stands beside it.
function HomeLead({ album, reason, photo }: { album: Album; reason: string; photo: Seen | null | undefined }) {
  const firstRef = useRef<HTMLElement>(null);
  const sleeveRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const title = splitTitle(album.name);
  const facts = [album.songCount ? plural(album.songCount, 'song') : null, album.duration ? length(album.duration) : null].filter(Boolean).join(', ');
  const open = (event: ReactMouseEvent<HTMLElement>) => { travel(album.id, sleeveRef.current ?? event.currentTarget); nav.go({ view: 'album', id: album.id }); };
  const play = async () => { setBusy(true); try { await playTarget({ kind: 'album', album }); } finally { setBusy(false); } };
  return <div className={`home-lead${photo ? ' with-photo' : ''}`}>
    {photo && <img key={photo.url} className="home-photo" src={photo.url} alt="" />}
    <header ref={firstRef} className="home-first">
      <div className="home-reason">{reason}</div>
      <FitTitle level={2} sizes={[104, 92, 80, 72]} wrapped={[76, 68, 60, 52, 46, 40, 34]} maxLines={3}
        maxHeightOf={photo ? undefined : () => ({ box: firstRef.current, limit: sleeveRef.current })} title={title.main}>
        <button type="button" className="heading-link" data-warm={`album:${album.id}`} onClick={open}>{title.main}</button>
      </FitTitle>
      {title.extra && <p className="display-tail">{title.extra}</p>}
      <p className="facts">
        <Credits text={album.artist} artistId={album.artistId} artists={album.artists} strong />
        <span className="home-facts">{album.year && <><YearLink year={album.year} />{facts && ', '}</>}{facts}</span>
      </p>
      <div className="actions">
        <button type="button" className="play-action" disabled={busy} aria-label={`Play ${title.main}`} onClick={() => void play()}>
          <span className="disc"><Glyph kind="play" /></span><span className="action-label">Play</span>
        </button>
        <button type="button" className="text-button home-tracks" data-warm={`album:${album.id}`} onClick={open}>View tracks <ChevronRight aria-hidden="true" /></button>
      </div>
    </header>
    <div ref={sleeveRef} className="home-sleeve">
      <button type="button" className="home-sleeve-btn" data-warm={`album:${album.id}`} title={album.name} onClick={open}
        onContextMenu={event => openMenu(event, { kind: 'album', album })}
        draggable={canDrag()} onDragStart={event => startDrag(event, { kind: 'album', album })}>
        <Cover id={album.coverArt} name={album.name} size={600} className={`home-art${album.id === morph.id ? ' morph' : ''}`} eager />
      </button>
    </div>
  </div>;
}

// The artists whose records you play most, the first of them large.
const PEOPLE = 5, PEOPLE_FROM = 60;
function HomePeople() {
  const records = useKept(`albums:frequent:0:${PEOPLE_FROM}`, from => from.albums('frequent', 0, PEOPLE_FROM));
  const artists = useKept('artists', from => from.artists());
  const people = useMemo(() => {
    if (!records?.ok || !artists?.ok) return null;
    const known = new Map(artists.value.map(artist => [artist.id, artist]));
    const plays = new Map<string, number>();
    for (const album of records.value) {
      const id = album.artists?.[0]?.id ?? album.artistId;
      if (id && album.playCount && album.artist !== 'Various Artists') plays.set(id, (plays.get(id) ?? 0) + album.playCount);
    }
    return [...plays].sort((a, b) => b[1] - a[1]).flatMap(([id, count]) => { const artist = known.get(id); return artist ? [{ artist, count }] : []; }).slice(0, PEOPLE);
  }, [records, artists]);
  if (!people || people.length < PEOPLE) return null;
  return <ul className="home-people" aria-label="Artists you play most">
    {people.map(({ artist, count }) => <li key={artist.id} className="playable">
      <button type="button" data-warm={`artist:${artist.id}`} onClick={() => nav.go({ view: 'artist', id: artist.id })}
        onContextMenu={event => openMenu(event, { kind: 'artist', artist })}
        draggable={canDrag()} onDragStart={event => startDrag(event, { kind: 'artist', artist })}>
        <ArtistPicture artist={artist} />
        <span className="home-person"><span className="tile-name">{artist.name}</span><span className="tile-sub">{plural(count, 'play')}</span></span>
      </button>
      <PlayOver label={artist.name} play={() => playTarget({ kind: 'artist', artist })} />
    </li>)}
  </ul>;
}

// Records with a round birthday this year: another age each day, of those with enough to show.
const AGES: [years: number, words: string][] = [[20, 'Twenty'], [10, 'Ten'], [25, 'Twenty-five'], [15, 'Fifteen'], [30, 'Thirty'], [5, 'Five'], [40, 'Forty'], [50, 'Fifty']];
const AGED = 5;
const localDay = (now = new Date()) => Math.floor((now.getTime() - now.getTimezoneOffset() * 60_000) / 86_400_000);
async function agedRecords(day: number, currentYear: number): Promise<Result<{ year: number; words: string; albums: Album[] } | null>> {
  // Start all eight together, then inspect them in daily priority order so a fast first match
  // returns right away without waiting for slower responses or failing on one bad year.
  const requests = AGES.map((_, i) => {
    const [years, words] = AGES[(day + i) % AGES.length], year = currentYear - years;
    const albums = api.albums('byYear', 0, AGED * 3, { fromYear: year, toYear: year })
      .catch((error): Result<Album[]> => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return { year, words, albums };
  });
  let firstError: Result<Album[]> | null = null;
  for (const { year, words, albums: pending } of requests) {
    const albums = await pending;
    if (albums.ok && albums.value.length >= AGED) {
      const from = day % (albums.value.length - AGED + 1);
      return { ok: true, value: { year, words, albums: albums.value.slice(from, from + AGED) } };
    }
    if (!albums.ok && !firstError) firstError = albums;
  }
  return firstError && !firstError.ok ? firstError : { ok: true, value: null };
}
function YearsAgo() {
  const now = new Date();
  const day = localDay(now);
  const currentYear = now.getFullYear();
  const found = useResource(`homeYearsAgo:${day}`, () => agedRecords(day, currentYear));
  if (!found?.ok || !found.value) return null;
  const { year, words, albums } = found.value;
  return <section className="home-year" aria-labelledby="home-year">
    <h2 id="home-year"><button type="button" className="heading-link" aria-label={`${year}, ${words.toLowerCase()} years ago`} onClick={() => nav.go({ view: 'records', year })}>
      <span className="home-year-number">{year}</span><span className="home-year-words">{words} years ago</span></button></h2>
    <AlbumGrid albums={albums} cols={5} />
  </section>;
}

function HomeRanks({ albums }: { albums: Album[] }) {
  const drags = canDrag();
  return <ol className="home-ranks">
    {albums.map((album, i) => {
      const title = splitTitle(album.name);
      return <li key={album.id} className="home-rank playable">
        <PlayOver small label={title.main} play={() => playTarget({ kind: 'album', album })} />
        <span className="song-no">{i + 1}</span>
        <button type="button" className="home-rank-link" data-warm={`album:${album.id}`}
          onClick={event => { travel(album.id, event.currentTarget); nav.go({ view: 'album', id: album.id }); }}
          onContextMenu={event => openMenu(event, { kind: 'album', album })}
          draggable={drags} onDragStart={event => startDrag(event, { kind: 'album', album })}>
          <Cover id={album.coverArt} name={album.name} size={96} className="song-sleeve" />
          <span className="song-words">
            <span className="song-line">
              <span className="song-title">{title.main}{title.extra && <span className="song-tail"> {title.extra}</span>}</span>
              {album.playCount ? <><span className="song-lead" aria-hidden="true" /><span className="song-time">{plural(album.playCount, 'play')}</span></> : null}
            </span>
            <span className="song-by">{album.artist}</span>
          </span>
        </button>
      </li>;
    })}
  </ol>;
}

function SeeAll({ what, go }: { what: string; go(): void }) {
  return <button type="button" className="text-button" onClick={go}>See all<span className="sr-only"> {what}</span></button>;
}

const WAITING_SLEEVES = 4;
function ShelfWaiting({ id, title, bare = false }: { id: string; title: string; bare?: boolean }) {
  const grid = <ul className="grid shelf-cols" style={{ '--cols': 4 } as CSSProperties} aria-hidden="true">
    {Array.from({ length: WAITING_SLEEVES }, (_, i) => <li key={i}>
      <div className="cover" /><span className="grid-name">&nbsp;</span><span className="grid-sub">&nbsp;</span>
    </li>)}
  </ul>;
  if (bare) return grid;
  return <section className="shelf-section home-shelf" aria-labelledby={id} aria-busy="true">
    <div className="heading"><h2 id={id}>{title}</h2></div>
    {grid}
  </section>;
}

// The automatic playlists, as the Playlists page lists them.
function HomeMixes() {
  const genres = useKept('genres', from => from.genres());
  const history = useKept(`albums:frequent:0:${SHELF}`, from => from.albums('frequent', 0, SHELF));
  if (!genres || !history) return <ShelfWaiting id="home-mixes" title="Your mixes" />;
  const mixes = buildMixes(genres.ok ? genres.value : [], knownDecades(), history.ok && history.value.length > 0).slice(0, SHELF);
  return <section className="shelf-section home-shelf" aria-labelledby="home-mixes">
    <div className="heading"><h2 id="home-mixes"><button type="button" className="heading-link" onClick={() => nav.go({ view: 'mixes' })}>Your mixes</button></h2></div>
    <ul className="grid shelf-cols" style={{ '--cols': 4 } as CSSProperties}>
      {mixes.slice(0, 8).map(mix => <li key={mix.id} className="playable">
        <PlayOver label={mix.name} play={() => playMix(mix)} />
        <button type="button" onClick={event => { travel(mix.id, event.currentTarget); nav.go({ view: 'mix', id: mix.id }); }}>
          <MixTile mix={mix} travels={mix.id === morph.id} />
          <span className="sleeve-words">
            <span className="grid-name"><span>{mix.name}</span></span>
            <span className="grid-sub">{mix.description}</span>
          </span>
        </button>
      </li>)}
    </ul>
  </section>;
}

// Other accounts on this server and what they're playing. Read afresh on each visit.
function Elsewhere() {
  const result = useResource('nowPlaying', () => api.nowPlaying());
  useEffect(() => () => invalidate('nowPlaying'), []);
  if (!result?.ok || !result.value.length) return null;
  return <section className="shelf-section" aria-labelledby="home-elsewhere">
    <h2 id="home-elsewhere">Playing elsewhere</h2>
    <ul className="elsewhere">
      {result.value.slice(0, SHELF).map(({ username, track }) => <li key={`${username}/${track.id}`}>
        <span className="elsewhere-user">{username}</span>{' · '}
        {track.albumId ? <button type="button" className="link" data-warm={`album:${track.albumId}`} onClick={() => nav.go({ view: 'album', id: track.albumId! })}>{splitTitle(track.title, track.album).main}</button>
          : splitTitle(track.title, track.album).main} by {track.artist}
      </li>)}
    </ul>
  </section>;
}

// Search -----------------------------------------------------------------------------------------
// All shows a few of each kind, as many as search3 gives by default (8 artists, 16 records, 40
// songs). A kind that came back full may have more, and offers "See all": its own tab, which
// lists that kind alone, a page at a time as the list nears its end. Subsonic doesn't say how
// many there are, so neither does the link. The tab is part of the route, replaced in place like
// a sort, so Back returns to it and leaves the search rather than stepping through tabs.
type SearchType = 'artists' | 'albums' | 'songs';
const searchTabs: { type: SearchType | undefined; label: string }[] = [
  { type: undefined, label: 'All' }, { type: 'artists', label: 'Artists' }, { type: 'albums', label: 'Records' }, { type: 'songs', label: 'Songs' },
];
const searchTypeOf = (value: unknown): SearchType | undefined => value === 'artists' || value === 'albums' || value === 'songs' ? value : undefined;
const showSearch = (query: string, type: SearchType | undefined) => nav.go({ view: 'search', query, ...(type ? { type } : {}) }, true);
// A tab's page: songs 100 at a time, records as Records pages them. The other kinds are skipped.
const SEARCH_PAGES: Record<SearchType, number> = { artists: 100, albums: PAGE, songs: 100 };
const skipped = { artistCount: 0, albumCount: 0, songCount: 0 };
const searchPage = (type: SearchType, offset: number, size: number): SearchOptions => type === 'artists' ? { ...skipped, artistCount: size, artistOffset: offset }
  : type === 'albums' ? { ...skipped, albumCount: size, albumOffset: offset } : { ...skipped, songCount: size, songOffset: offset };
// What Enter in the search field focuses: the first song, record, or artist, in page order.
const FIRST_RESULT = '.tracks .track-play, .grid li > button:not(.play-over), .names li > button:not(.play-over)';
// Long lists render only the rows near the viewport, so the first one on the page may not be the
// list's first: a song row knows its index, and a record grid pads the rows above the window.
const listStart = (result: HTMLElement) => {
  const item = result.closest('li'), list = item?.parentElement;
  if (!item || !list) return false;
  return item.dataset.index !== undefined ? item.dataset.index === '0' : !parseFloat(list.style.paddingTop || '0');
};

export function Search({ query, type }: { query: string; type?: SearchType }) {
  const text = query.trim();
  const kind = searchTypeOf(type);
  const results = useRef<HTMLDivElement>(null);
  // Enter in the field: focus the first result once it's there. A search that found nothing (or
  // failed) drops the request, so it can't pull focus out of the field later.
  useEffect(() => {
    const element = results.current;
    if (!element) return;
    const attempt = () => {
      if (!focusWaiting(text)) return;
      const first = element.querySelector<HTMLElement>(FIRST_RESULT);
      if (first && listStart(first)) { dropFocusRequest(); first.focus(); return; }
      // A long list scrolled down: back to the top, and focus once the first rows are drawn.
      if (first) { nav.scroller?.scrollTo(0, 0); return; }
      if (element.querySelector('.status:not(.loading)')) dropFocusRequest();
    };
    attempt();
    const stop = onFocusFirstResult(attempt);
    const observer = new MutationObserver(attempt);
    observer.observe(element, { childList: true, subtree: true });
    return () => { stop(); observer.disconnect(); };
  }, [text, kind]);
  // Opening or playing something a search found makes it one worth remembering.
  const used = (event: ReactMouseEvent) => { if ((event.target as Element).closest('button, a')) rememberSearch(text); };
  if (!text) return <>
    <h1 className="sr-only">Search</h1>
    <RecentSearches type={kind} />
  </>;
  return <>
    <h1 className="sr-only">Search results for “{text}”</h1>
    <div className="choices search-tabs" role="group" aria-label="Show">
      {searchTabs.map(tab => <button key={tab.label} type="button" aria-pressed={tab.type === kind} onClick={() => showSearch(query, tab.type)}>{tab.label}</button>)}
    </div>
    <div ref={results} className="search-results" onClickCapture={used} onContextMenuCapture={used}>
      {kind === 'songs' ? <SearchPages<Track> key={`songs:${text.toLowerCase()}`} query={text} type="songs" pick={found => found.tracks} none="No songs match">
        {tracks => <TrackTable tracks={tracks} showAlbum />}</SearchPages>
        : kind === 'albums' ? <SearchPages<Album> key={`albums:${text.toLowerCase()}`} query={text} type="albums" pick={found => found.albums} none="No records match">
          {albums => <AlbumGrid albums={albums} />}</SearchPages>
        : kind === 'artists' ? <SearchPages<Artist> key={`artists:${text.toLowerCase()}`} query={text} type="artists" pick={found => found.artists} none="No artists match">
          {artists => <ArtistNames artists={artists} />}</SearchPages>
        : <SearchAll query={text} />}
    </div>
  </>;
}

// All shows a few songs under the artists and records; See all has the rest.
const ALL_SONGS = 5;
const ALL_RECORDS = 6;
function SearchAll({ query }: { query: string }) {
  const result = useResource(`search:${query.toLowerCase()}`, () => api.search(query));
  return <Pending result={result} waiting="Searching">{({ artists, albums, tracks, capped }) => !artists.length && !albums.length && !tracks.length
    ? <Status>Nothing matches “{query}”.</Status>
    : <>
      {artists.length > 0 && <SearchGroup title="Artists" query={query} type="artists" more={capped.artists}><ArtistNames artists={artists} /></SearchGroup>}
      {albums.length > 0 && <SearchGroup title="Records" query={query} type="albums" more={capped.albums || albums.length > ALL_RECORDS}><AlbumGrid albums={albums.slice(0, ALL_RECORDS)} /></SearchGroup>}
      {tracks.length > 0 && <SearchGroup title="Songs" query={query} type="songs" more={capped.tracks || tracks.length > ALL_SONGS}><TrackTable tracks={tracks.slice(0, ALL_SONGS)} showAlbum /></SearchGroup>}
    </>}</Pending>;
}
function SearchGroup({ title, query, type, more, children }: { title: string; query: string; type: SearchType; more: boolean; children: ReactNode }) {
  return <section className="shelf-section">
    <div className="section-head">
      <h2>{title}</h2>
      {more && <button type="button" className="link see-all" onClick={() => showSearch(query, type)}>See all<span className="sr-only"> {title.toLowerCase()}</span></button>}
    </div>
    {children}
  </section>;
}
// One kind, a page at a time, as Tracks and Records load theirs.
function SearchPages<T extends { id: string }>({ query, type, pick, none, children }: {
  query: string; type: SearchType; pick(found: SearchResults): T[]; none: string; children(items: T[]): ReactNode;
}) {
  const size = SEARCH_PAGES[type], name = `${type}:${query.toLowerCase()}`;
  const pages = usePaged<T>(`search:${name}`, size, offset => [`searchPage:${name}:${offset}:${size}`,
    () => api.search(query, searchPage(type, offset, size)).then((result): Result<T[]> => result.ok ? { ok: true, value: pick(result.value) } : result)]);
  const sentinel = useMore(pages.more, pages.items.length);
  return <>
    {pages.items.length ? children(pages.items) : pages.done ? <Status>{none} “{query}”.</Status>
      : pages.error ? <Status>{pages.error}</Status> : <p className="status loading">Searching</p>}
    {pages.error && pages.items.length > 0 && <Status>{pages.error}</Status>}
    <div ref={sentinel} className="sentinel" />
  </>;
}

// Recent searches, under the empty field. Choosing one searches it again, on the tab last shown.
function RecentSearches({ type }: { type: SearchType | undefined }) {
  const recent = useRecentSearches();
  if (!recent.length) return <Status>Type an artist, record, or song.</Status>;
  return <section className="shelf-section" aria-labelledby="recent-searches">
    <div className="section-head">
      <h2 id="recent-searches">Recent searches</h2>
      <button type="button" className="text-button quiet" onClick={() => { clearSearches(); document.querySelector<HTMLInputElement>('.search')?.focus(); }}>
        Clear<span className="sr-only"> recent searches</span></button>
    </div>
    <ul className="similar recent-searches">{recent.map(query => <li key={query}>
      <button type="button" className="link" onClick={() => { rememberSearch(query); showSearch(query, type); }}>{query}</button>
    </li>)}</ul>
  </section>;
}

// Stations -----------------------------------------------------------------------------
// The server's internet radio stations, on the Playlists page below the automatic playlists.
// A station plays as a live stream: its stream address stays with the host, and the queue holds
// it like a song (stationTrack). The app opens no outside pages, so a station's home page shows
// as its host name, as text.

const homeHost = (url: string | null) => { if (!url) return null; try { return new URL(url).host.replace(/^www\./, ''); } catch { return null; } };
async function playStation(station: RadioStation) {
  await player.play([stationTrack(station)], 0);
  showNowPlaying();
}
function Stations() {
  const stations = useKept('radioStations', from => from.radioStations());
  return <section className="shelf-section" aria-labelledby="stations">
    <h2 id="stations">Stations</h2>
    <Pending result={stations} waiting="Loading stations">{list => list.length ? <ul className="rows">
      {list.map(station => <li key={station.id} className="playable">
        <PlayOver label={station.name} play={() => playStation(station)} />
        <button type="button" onClick={() => void playStation(station)}
          onContextMenu={event => openMenu(event, { kind: 'tracks', tracks: [stationTrack(station)] })}>
          <Cover id={null} name={station.name} size={160} />
          <span className="row-text">
            <span className="row-name">{station.name}</span>
            <span className="row-sub">{homeHost(station.homePageUrl) ?? 'Live stream'}</span>
          </span>
        </button>
      </li>)}
    </ul> : <Status>No stations on your server.</Status>}</Pending>
  </section>;
}

// Mixes ------------------------------------------------------------------------------------------
// Every automatic playlist the library can build, grouped by what it draws from. The two every
// library has come first; the groups after them are hidden when they have nothing, and show the
// error when their lookup failed, since a failure says nothing about what's there. This is the
// page for the decades, so it looks for them (nine small requests, kept under the same key the
// Playlists page and Records' Decade use), and their group appears once they're found.
const historyMixes = new Set(['repeat', 'lately']);
export function Mixes() {
  const genres = useKept('genres', from => from.genres());
  const history = useKept('albums:frequent:0:1', from => from.albums('frequent', 0, 1));
  const decades = useResource('decades', libraryDecades);
  // Wait for the genres and the history, so the groups don't shift as they arrive. The decades
  // come last on the page, so they join whenever they're ready.
  if (!genres || !history) return <>
    <MixesHead />
    <p className="status loading">Gathering mixes</p>
  </>;
  const mixes = buildMixes(genres.ok ? genres.value : [], decades?.ok ? decades.value : [], history.ok && history.value.length > 0);
  const played = mixes.filter(mix => historyMixes.has(mix.id));
  const byGenre = mixes.filter(mix => mix.id.startsWith('genre:'));
  const byDecade = mixes.filter(mix => mix.id.startsWith('decade:'));
  const always = mixes.filter(mix => !played.includes(mix) && !byGenre.includes(mix) && !byDecade.includes(mix));
  return <>
    <MixesHead />
    <div className="shelf-section"><MixGrid mixes={always} /></div>
    {!history.ok ? <MixGroup id="mixes-played" title="From what you play"><Status>{history.error}</Status></MixGroup>
      : played.length > 0 && <MixGroup id="mixes-played" title="From what you play"><MixGrid mixes={played} /></MixGroup>}
    {!genres.ok ? <MixGroup id="mixes-genre" title="By genre"><Status>{genres.error}</Status></MixGroup>
      : byGenre.length > 0 && <MixGroup id="mixes-genre" title="By genre"><MixGrid mixes={byGenre} /></MixGroup>}
    {decades && !decades.ok ? <MixGroup id="mixes-decade" title="By decade"><Status>{decades.error}</Status></MixGroup>
      : byDecade.length > 0 && <MixGroup id="mixes-decade" title="By decade"><MixGrid mixes={byDecade} /></MixGroup>}
  </>;
}
function MixesHead() {
  return <Head title="Mixes" />;
}
function MixGroup({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section className="shelf-section" aria-labelledby={id}><h2 id={id}>{title}</h2>{children}</section>;
}
// Plays a tile's mix from its draw. If something else started playing while the draw was on its
// way, that stays, as with Tracks' Shuffle.
async function playMix(mix: Mix) {
  const asked = playRequests();
  const drawn = await mixTracks(mix);
  if (playRequests() !== asked) return;
  if (!drawn.ok) player.showError(drawn.error);
  else if (drawn.value.length) { await player.play(drawn.value, 0); showNowPlaying(); }
}
// Each tile plays from its button and opens its mix, as on the Playlists page.
function MixGrid({ mixes }: { mixes: Mix[] }) {
  return <ul className="grid">
    {mixes.map(mix => <li key={mix.id} className="playable">
      <PlayOver label={mix.name} play={() => playMix(mix)} />
      <button type="button" onClick={event => { travel(mix.id, event.currentTarget); nav.go({ view: 'mix', id: mix.id }); }}>
        <MixTile mix={mix} travels={mix.id === morph.id} />
        <span className="grid-name"><span>{mix.name}</span></span>
        <span className="grid-sub">{mix.description}</span>
      </button>
    </li>)}
  </ul>;
}
