import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { LibraryApi, Playlist, Result, Track } from '../../../../../packages/core/contracts';
import { isStation } from '../../../../../packages/core/stations';
import { previewLibrary } from '../bridge/previewLibrary';
import type { StoredLibrary } from '../../../../../packages/core/stored';

// The desktop's preload bridge, the Android app's bridge (apps/android/web/bridge.ts), or the browser build's host.
export const api: LibraryApi = (typeof window !== 'undefined' && (window.squiggly?.library ?? window.squigglyAndroid?.library)) || previewLibrary;
// The answers the host kept from earlier (packages/core/stored.ts), where it keeps them.
const stored: StoredLibrary | null = (typeof window !== 'undefined' && (window.squiggly?.stored ?? window.squigglyAndroid?.stored)) || null;

// A bounded cache of library responses: going back is instant, memory stays flat.
const LIMIT = 80;
const cache = new Map<string, Promise<Result<unknown>>>();
// Answers that have already arrived, readable synchronously so revisits render at once.
const settled = new Map<string, Result<unknown>>();
// Answers showing what the host kept because the server couldn't be asked (away, say): asked
// again the next time they're wanted, while they keep showing.
const stale = new Set<string>();
// What has changed since the host kept it (a rating, a star, an edit: see invalidate): until
// the server's answer comes, the kept one would show it as it was.
const changed = new Set<string>();
// Called with the key that changed, or '*' when everything did (a new session).
const listeners = new Set<(key: string) => void>();
const unreachable = <T,>(): Result<T> => ({ ok: false, error: 'Could not reach the library. Check your connection and try again.' });

// Fast structural equality for comparing cached vs fresh library payloads without JSON.stringify
// allocations on the renderer thread.
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>, objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA), keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) if (!(key in objB) || !sameValue(objA[key], objB[key])) return false;
  return true;
}

// `kept`: the same request answered with what the host kept, shown if it comes first; the
// server's answer then takes its place when it differs.
export function load<T>(key: string, loader: () => Promise<Result<T>>, kept?: () => Promise<Result<T>>): Promise<Result<T>> {
  let entry = cache.get(key);
  if (entry && stale.has(key)) { cache.delete(key); entry = undefined; }
  if (entry) { cache.delete(key); cache.set(key, entry); return entry as Promise<Result<T>>; }
  stale.delete(key);
  if (kept && [...changed].some(prefix => key.startsWith(prefix))) kept = undefined;
  const asked = loader().catch(unreachable<T>);
  const session = epoch;
  const mine: Promise<Result<T>> = !kept ? asked : new Promise(resolve => {
    let shown: Result<T> | null = null;
    const ask = kept;
    // Not asked once the server has answered while it waited for a turn.
    const keeping = keptSlot(() => shown ? Promise.resolve(unreachable<T>()) : ask()).catch(unreachable<T>);
    void keeping.then(answer => { if (!shown && answer.ok) resolve(shown = answer); });
    void asked.then(async fresh => {
      // A failure that comes first (away answers at once) waits for what was kept, which shows
      // instead and is asked for again next time.
      if (!shown && !fresh.ok && (await keeping).ok) { stale.add(key); return; }
      if (!shown) { shown = fresh; resolve(fresh); return; }
      if (cache.get(key) !== mine || epoch !== session) return;
      if (!fresh.ok) stale.add(key);
      else if (!sameValue(fresh.value, (shown as { value: T }).value)) prime(key, fresh);
    });
  });
  entry = mine;
  cache.set(key, entry);
  void entry.then(result => {
    if (cache.get(key) !== entry) return;
    if (result.ok && !unkept.has(result)) settled.set(key, result); else cache.delete(key);
  });
  while (cache.size > LIMIT) drop(cache.keys().next().value!);
  return entry as Promise<Result<T>>;
}
// Reads that take turns, `size` at a time; a finished one hands its turn straight to the next
// waiting, so none slips in between.
function turns(size: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T,>(task: () => Promise<T>) => {
    if (running < size) running++; else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await task(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}
// Records' songs, read a few at a time across the whole page: Home's mixes and an artist's menu
// would otherwise ask for dozens at once (the desktop refuses past 32 requests in flight, a Pause
// among them, and the server has its own limits). A record already read comes from load's cache
// without waiting.
const albumSlot = turns(6);
// Genre thumbnails share a limit across the entire wall, cancelling queued work if a tile scrolls
// away and caching only cover ids so the main 80-entry library cache never evicts pending work.
const GENRE_CONCURRENCY = 4;
const genreCoverCache = new Map<string, string[]>();
const genrePending = new Map<string, {
  promise: Promise<string[]>;
  waiters: number;
  started: boolean;
  cancelQueued?: () => void;
}>();
let genreRunning = 0;
const genreQueue: (() => void)[] = [];
const pumpGenreQueue = () => {
  while (genreRunning < GENRE_CONCURRENCY && genreQueue.length) {
    genreRunning++;
    genreQueue.shift()!();
  }
};
export const cachedGenreCovers = (name: string): string[] | undefined => genreCoverCache.get(name);
export function subscribeGenreCovers(name: string, onCovers: (covers: string[]) => void): () => void {
  const hit = genreCoverCache.get(name);
  if (hit) { onCovers(hit); return () => undefined; }
  const session = epoch;
  let live = true;
  let entry = genrePending.get(name);
  if (!entry) {
    let settle!: (covers: string[]) => void;
    const promise = new Promise<string[]>(resolve => { settle = resolve; });
    const current = { promise, waiters: 0, started: false, cancelQueued: undefined as (() => void) | undefined };
    const run = () => {
      if (current.waiters <= 0 || session !== epoch) {
        if (genrePending.get(name) === current) genrePending.delete(name);
        genreRunning--;
        pumpGenreQueue();
        return;
      }
      current.started = true;
      current.cancelQueued = undefined;
      void api.songsByGenre(name, 0, 20).then(result => {
        if (session !== epoch) return;
        const records = new Map<string, string>();
        if (result.ok) {
          for (const track of result.value) {
            if (track.coverArt && !records.has(track.albumId ?? track.album ?? track.id)) records.set(track.albumId ?? track.album ?? track.id, track.coverArt);
          }
          const covers = [...new Set(records.values())].slice(0, 4);
          genreCoverCache.set(name, covers);
          settle(covers);
        }
      }).finally(() => {
        if (genrePending.get(name) === current) genrePending.delete(name);
        genreRunning--;
        pumpGenreQueue();
      });
    };
    current.cancelQueued = () => {
      const idx = genreQueue.indexOf(run);
      if (idx >= 0) genreQueue.splice(idx, 1);
      if (genrePending.get(name) === current) genrePending.delete(name);
    };
    genrePending.set(name, current);
    genreQueue.push(run);
    entry = current;
  }
  entry.waiters++;
  pumpGenreQueue();
  void entry.promise.then(covers => { if (live && session === epoch) onCovers(covers); });
  return () => {
    live = false;
    if (!entry) return;
    entry.waiters--;
    if (entry.waiters <= 0 && !entry.started) entry.cancelQueued?.();
  };
}
// What the host kept is read a few at a time too: an artist's forty records would otherwise ask
// for forty kept answers at once, beside the six asked of the server.
const keptSlot = turns(6);
// A record the host kept answers at once (an artist's Play, a mix), and is read again in turn.
export const albumDetail = (id: string) => load(`album:${id}`, () => albumSlot(() => api.album(id)), stored ? () => stored.album(id) : undefined);
export const albumDetails = (ids: readonly string[]) => Promise.all(ids.map(albumDetail));
export function invalidate(prefix: string) {
  changed.add(prefix);
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) { cache.delete(key); settled.delete(key); stale.delete(key); listeners.forEach(listener => listener(key)); }
  invalidations.forEach(listener => listener(prefix));
}
// Drops answers so the next page to ask reads them again, while pages showing them stay as they
// are (an artist's songs, sorted by rating, don't move under a rating being set).
export function forget(prefix: string) {
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) drop(key);
}
// The same, for one answer only (`artistTracks:a1` is a prefix of `artistTracks:a10`).
export function drop(key: string) { cache.delete(key); settled.delete(key); stale.delete(key); }
// A play the server has been told of changes its song's play count: its record and any artist's
// songs (Most played) are read again by the next page to ask. Every artist's, as the record's
// artist may not be the song's. Pages showing them now stay as they are.
export function playReported(albumId: string | null | undefined) {
  if (albumId) drop(`album:${albumId}`);
  forget('artistTracks:');
}
// Whether an answer is what the host kept, shown because the server's read failed.
export const isStale = (key: string) => stale.has(key);
// Answers handed to the page that asked but not kept for the next (see notKept).
const unkept = new WeakSet<object>();
export function notKept<T>(result: Result<T>): Result<T> { unkept.add(result); return result; }
// For state built from answers but kept outside the cache, such as the pages of Records and Tracks.
const invalidations = new Set<(prefix: string) => void>();
export const onInvalidate = (listener: (prefix: string) => void) => { invalidations.add(listener); return () => { invalidations.delete(listener); }; };
// Read an answer that has already arrived, without asking for it.
export const peek = <T,>(key: string) => settled.get(key) as Result<T> | undefined;
// Put a fresher answer in place of one already shown, for answers refreshed in the background;
// pages showing it take the new one.
export function prime<T>(key: string, result: Result<T>) {
  cache.set(key, Promise.resolve(result)); settled.set(key, result);
  listeners.forEach(listener => listener(key));
}

// Everything the renderer remembers about one account. A different server or user must not
// see the last one's records, stars, mixes, or pending edits where ids happen to overlap.
const resets = new Set<() => void>();
export const onLibraryReset = (reset: () => void) => { resets.add(reset); return () => { resets.delete(reset); }; };
let epoch = 0;
const epochListeners = new Set<() => void>();
export function resetLibraryCaches() {
  cache.clear(); settled.clear(); stale.clear(); changed.clear();
  genreCoverCache.clear(); genrePending.clear(); genreQueue.length = 0;
  playlistEditors.clear();
  resets.forEach(reset => reset());
  epoch++;
  listeners.forEach(listener => listener('*'));
  epochListeners.forEach(listener => listener());
}
// Bumps on every reset, for state that lives outside useResource.
export const libraryEpoch = () => epoch;
export const useLibraryEpoch = () => useSyncExternalStore(listener => { epochListeners.add(listener); return () => { epochListeners.delete(listener); }; }, () => epoch);

// useResource for a request the host may have kept an answer to (packages/core/stored.ts): a page
// seen before, in this run or an earlier one, shows at once, and keeps showing away from the server.
export const loadKept = <T,>(key: string, ask: (from: StoredLibrary) => Promise<Result<T>>) =>
  load(key, () => ask(api), stored ? () => ask(stored) : undefined);
export const useKept = <T,>(key: string | null, ask: (from: StoredLibrary) => Promise<Result<T>>) =>
  useResource(key, () => ask(api), stored ? () => ask(stored) : undefined);

export function useResource<T>(key: string | null, loader: () => Promise<Result<T>>, kept?: () => Promise<Result<T>>): Result<T> | undefined {
  const [value, setValue] = useState<{ key: string; result: Result<T> } | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!key) return;
    // A changed item keeps showing until its fresh answer arrives, so a page doesn't blank and
    // lose its focus and scroll each time it's rated or favorited. A new session shows nothing
    // of the old one.
    const listener = (changed: string) => {
      if (changed === '*') setValue(null);
      if (changed === key || changed === '*') setVersion(v => v + 1);
    };
    listeners.add(listener);
    let live = true;
    void load(key, loader, kept).then(result => { if (live) setValue({ key, result }); });
    return () => { live = false; listeners.delete(listener); };
  }, [key, version]);
  if (value && value.key === key) return value.result;
  return key ? settled.get(key) as Result<T> | undefined : undefined;
}

// Playlist editing ------------------------------------------------------------------------
// Every change to one playlist (from its page or from a menu) goes through one queue, one
// request at a time, because the server's edits are positional: "remove index 3" means a
// different song if an earlier edit hasn't landed yet. Each queued edit names songs by entry
// key, not index, and is translated into a request against the server's own list at the
// moment it is sent. After each request the playlist is read back from the server, and the
// page shows that confirmed list with the still-queued edits applied on top. A refused edit
// is simply dropped from the queue, so it can't undo edits that succeeded after it.

export interface Entry { key: string; track: Track }
export type PlaylistEdit =
  // Without `after`, the songs go at the end. With it (a drop into the list), they follow that
  // entry (null for the top), or land at `to` when that entry is gone.
  | { kind: 'add'; entries: Entry[]; after?: string | null; to?: number }
  | { kind: 'remove'; keys: string[] }
  // `after` is the entry the song should follow (null for the top); `to` is the fallback
  // position when that entry is gone.
  | { kind: 'move'; key: string; after: string | null; to: number }
  | { kind: 'rename'; name: string }
  | { kind: 'delete' };
interface Confirmed { playlist: Playlist; entries: Entry[] }
// Where dropped songs go: after an entry (null for the top), or at `to` when that entry is gone.
// null: at the end.
export type Place = { after: string | null; to: number } | null;
export interface PlaylistView {
  playlist: Playlist | null; tracks: Track[]; entries: Entry[];
  // Loading until the first read from the server; its error if that failed.
  loading: boolean; loadError: string | null;
  error: string | null; deleted: boolean; saving: boolean;
}
type Task = { edit: PlaylistEdit | { kind: 'sync' }; done(result: Result): void };
type EditsApi = Pick<LibraryApi, 'playlist' | 'addToPlaylist' | 'removeFromPlaylist' | 'reorderPlaylist' | 'updatePlaylist' | 'deletePlaylist'>;

let keys = 0;
const entryOf = (track: Track): Entry => ({ key: `e${++keys}`, track });

export function applyEdit(state: Confirmed, edit: PlaylistEdit | { kind: 'sync' }): Confirmed {
  switch (edit.kind) {
    case 'add': {
      if (edit.after === undefined) return { ...state, entries: [...state.entries, ...edit.entries] };
      const anchor = edit.after === null ? -1 : state.entries.findIndex(e => e.key === edit.after);
      const at = edit.after === null ? 0 : anchor >= 0 ? anchor + 1 : Math.min(edit.to ?? state.entries.length, state.entries.length);
      return { ...state, entries: [...state.entries.slice(0, at), ...edit.entries, ...state.entries.slice(at)] };
    }
    case 'remove': { const drop = new Set(edit.keys); return { ...state, entries: state.entries.filter(e => !drop.has(e.key)) }; }
    case 'move': {
      const moving = state.entries.find(e => e.key === edit.key);
      if (!moving) return state;
      const rest = state.entries.filter(e => e !== moving);
      const anchor = edit.after === null ? -1 : rest.findIndex(e => e.key === edit.after);
      const at = edit.after === null ? 0 : anchor >= 0 ? anchor + 1 : Math.min(edit.to, rest.length);
      return { ...state, entries: [...rest.slice(0, at), moving, ...rest.slice(at)] };
    }
    case 'rename': return { ...state, playlist: { ...state.playlist, name: edit.name } };
    default: return state;
  }
}
// Give the server's list the keys it had locally, matching songs in order, so a queued edit
// still finds its songs after a read-back. Songs the server added get fresh keys.
function rekey(tracks: Track[], known: Entry[]): Entry[] {
  const pools = new Map<string, Entry[]>();
  for (const entry of known) pools.set(entry.track.id, [...(pools.get(entry.track.id) ?? []), entry]);
  return tracks.map(track => { const match = pools.get(track.id)?.shift(); return match ? { key: match.key, track } : entryOf(track); });
}

export class PlaylistEditor {
  private confirmed: Confirmed | null = null;
  private tasks: Task[] = [];
  private running = false;
  private loadError: string | null = null;
  private error: string | null = null;
  private deleted = false;
  private view: PlaylistView;
  private readonly listeners = new Set<() => void>();

  constructor(readonly id: string, private readonly source: EditsApi = api) { this.view = this.compute(); }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get snapshot() { return this.view; }
  get idle() { return !this.tasks.length && !this.listeners.size; }

  // Read the playlist from the server, in turn with any edits already queued.
  sync() { if (!this.tasks.some(task => task.edit.kind === 'sync')) void this.enqueue({ kind: 'sync' }); }
  // The place before the song at `at` of the list as shown, held as the entry it follows, so
  // edits made before the songs arrive (a drop waiting on the server) don't move it. Without
  // `at`, or past the end, the end.
  place(at?: number): Place {
    const entries = this.view.entries;
    if (at === undefined || at >= entries.length) return null;
    const to = Math.max(0, at);
    return { after: to === 0 ? null : entries[to - 1].key, to };
  }
  // `at`: an index of the list as shown (see place), or a place taken earlier. A playlist holds
  // songs, so tracks that include a station (dragged from the queue, say) are refused whole,
  // before anything is sent.
  add(tracks: Track[], at?: number | Place) {
    if (tracks.some(isStation)) return Promise.resolve<Result>({ ok: false, error: 'Playlists hold songs, not radio stations.' });
    const place = at === undefined || typeof at === 'number' ? this.place(at) : at;
    return this.enqueue(place ? { kind: 'add', entries: tracks.map(entryOf), ...place } : { kind: 'add', entries: tracks.map(entryOf) });
  }
  rename(name: string) { return this.enqueue({ kind: 'rename', name }); }
  delete() { return this.enqueue({ kind: 'delete' }); }
  // Indexes refer to the list as shown (this.snapshot.tracks). `expect` guards against a list
  // that changed between the click and the call.
  removeAt(indexes: number[], expect?: Track[]): Promise<Result> {
    const entries = this.view.entries;
    const picked = indexes.map(i => entries[i]);
    if (picked.some((entry, i) => !entry || (expect && expect[i]?.id !== entry.track.id))) return Promise.resolve(this.changed());
    return this.enqueue({ kind: 'remove', keys: picked.map(e => e.key) });
  }
  move(from: number, to: number): Promise<Result> {
    const entries = this.view.entries;
    const moving = entries[from];
    if (!moving || to < 0 || to >= entries.length) return Promise.resolve(this.changed());
    if (from === to) return Promise.resolve({ ok: true, value: undefined });
    const rest = entries.filter((_, i) => i !== from);
    return this.enqueue({ kind: 'move', key: moving.key, after: to === 0 ? null : rest[to - 1].key, to });
  }

  private changed(): Result { return { ok: false, error: 'The playlist changed while you were editing it. Try again.' }; }
  private enqueue(edit: Task['edit']): Promise<Result> {
    if (this.deleted) return Promise.resolve({ ok: false, error: 'This playlist has been deleted.' });
    return new Promise(done => {
      this.tasks.push({ edit, done });
      if (edit.kind !== 'sync') this.error = null;
      this.refresh();
      void this.pump();
    });
  }
  private async pump() {
    if (this.running) return;
    this.running = true;
    while (this.tasks.length) {
      const task = this.tasks[0];
      let result: Result;
      try { result = await this.run(task.edit); }
      catch { result = { ok: false, error: 'Could not reach the library. Check your connection and try again.' }; }
      this.tasks.shift();
      // A failed first read shows as loadError; a failed refresh keeps the last list and says so.
      if (!result.ok && (task.edit.kind !== 'sync' || this.confirmed)) this.error = task.edit.kind === 'sync' ? `Could not refresh the playlist. ${result.error}` : result.error;
      if (this.deleted) for (const rest of this.tasks.splice(0)) rest.done({ ok: false, error: 'This playlist has been deleted.' });
      this.refresh();
      task.done(result);
    }
    this.running = false;
  }
  private async read(known: Entry[]): Promise<Result> {
    invalidate(`playlist:${this.id}`);
    const fresh = await load(`playlist:${this.id}`, () => this.source.playlist(this.id));
    if (!fresh.ok) return fresh;
    this.confirmed = { playlist: fresh.value.playlist, entries: rekey(fresh.value.tracks, known) };
    this.loadError = null;
    return { ok: true, value: undefined };
  }
  private async run(edit: Task['edit']): Promise<Result> {
    const base = this.confirmed;
    if (edit.kind === 'sync') {
      const read = await this.read(base?.entries ?? []);
      if (!read.ok && !base) this.loadError = read.error;
      return read;
    }
    let request: Promise<Result> | null;
    // What a refused edit still changed on the server: songs appended, then not put in place.
    let landed = null as PlaylistEdit | null;
    switch (edit.kind) {
      case 'add': request = this.addTo(base, edit, () => { landed = { kind: 'add', entries: edit.entries }; }); break;
      case 'rename': request = this.source.updatePlaylist(this.id, { name: edit.name }); break;
      case 'delete': request = this.source.deletePlaylist(this.id); break;
      case 'remove': {
        if (!base) return { ok: false, error: 'The playlist is still loading. Try again in a moment.' };
        const drop = new Set(edit.keys);
        const indexes = base.entries.flatMap((e, i) => drop.has(e.key) ? [i] : []);
        request = indexes.length ? this.source.removeFromPlaylist(this.id, indexes) : null;
        break;
      }
      case 'move': {
        if (!base) return { ok: false, error: 'The playlist is still loading. Try again in a moment.' };
        // The new order is built from the server's confirmed list, so songs removed there
        // (by an earlier edit or another device) are never written back.
        const next = applyEdit(base, edit).entries;
        request = next.some((e, i) => e !== base.entries[i]) ? this.source.reorderPlaylist(this.id, next.map(e => e.track.id)) : null;
        break;
      }
    }
    // Nothing to send: the songs involved are already gone, or already in place.
    if (!request) return { ok: true, value: undefined };
    const result = await request;
    invalidate(`playlist:${this.id}`); invalidate('playlists');
    if (edit.kind === 'delete') { if (result.ok) this.deleted = true; return result; }
    // Read back what the server now holds. Until then (or if that fails) trust the edit's own
    // effect. Songs that landed keep their keys, so edits queued for them still find them.
    if (base) {
      const expected = result.ok ? applyEdit(base, edit) : landed ? applyEdit(base, landed) : base;
      const read = await this.read(expected.entries);
      if (!read.ok) this.confirmed = expected;
      if (result.ok && !read.ok) return { ok: false, error: `Saved, but the playlist could not be read back. ${read.error}` };
    }
    return result;
  }
  // The server only appends, so songs placed inside the list are appended, then the whole list
  // is written in the new order, built from the server's confirmed list as a move is.
  // `appended` is told when the songs are on the server, at the end, whatever happens next.
  private async addTo(base: Confirmed | null, edit: Extract<PlaylistEdit, { kind: 'add' }>, appended: () => void): Promise<Result> {
    const added = await this.source.addToPlaylist(this.id, edit.entries.map(e => e.track.id));
    if (!added.ok || edit.after === undefined || !base) return added;
    appended();
    const placed = await this.source.reorderPlaylist(this.id, applyEdit(base, edit).entries.map(e => e.track.id));
    return placed.ok ? placed : { ok: false, error: `The songs were added at the end. ${placed.error}` };
  }
  private compute(): PlaylistView {
    let state = this.confirmed;
    if (state) for (const task of this.tasks) state = applyEdit(state, task.edit);
    const entries = state?.entries ?? [];
    // Keep the track array stable when the songs are the same, so lists don't reset selection.
    const previous = this.view as PlaylistView | undefined;
    const same = previous && previous.entries.length === entries.length && previous.entries.every((e, i) => e.key === entries[i].key && e.track === entries[i].track);
    return {
      playlist: state?.playlist ?? null,
      entries: same ? previous.entries : entries, tracks: same ? previous.tracks : entries.map(e => e.track),
      loading: !this.confirmed && !this.loadError, loadError: this.confirmed ? null : this.loadError,
      error: this.error, deleted: this.deleted, saving: this.tasks.some(task => task.edit.kind !== 'sync'),
    };
  }
  private refresh() { this.view = this.compute(); this.listeners.forEach(listener => listener()); }
}

// One editor per playlist, shared by its page and every menu. Idle editors are let go.
const playlistEditors = new Map<string, PlaylistEditor>();
export function playlistEditor(id: string): PlaylistEditor {
  let editor = playlistEditors.get(id);
  if (!editor) {
    editor = new PlaylistEditor(id);
    playlistEditors.set(id, editor);
    for (const [other, stale] of playlistEditors) { if (playlistEditors.size <= 24) break; if (stale.idle && other !== id) playlistEditors.delete(other); }
  }
  return editor;
}
export function usePlaylist(id: string): PlaylistView {
  const session = useLibraryEpoch();
  const editor = useMemo(() => playlistEditor(id), [id, session]);
  useEffect(() => { editor.sync(); }, [editor]);
  return useSyncExternalStore(editor.subscribe, () => editor.snapshot);
}
