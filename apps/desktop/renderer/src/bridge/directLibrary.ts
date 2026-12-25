import { Effect, Either, Schema } from 'effect';
import type { ConnectOutcome, Connection, LibraryApi, Reachability, Result, Track } from '../../../../../packages/core/contracts';
import { Metrics } from '../../../../../packages/core/metrics';
import { OUT_OF_REACH, PROBE_TIMEOUT, Reach, type ProbeOutcome } from '../../../../../packages/core/reach';
import { isStation, stationIdOf } from '../../../../../packages/core/stations';
import { ConnectionSchema } from '../../../../../packages/core/validation';
import { SubsonicClient, libraryCall, reachOf, resolveServerAddress, Unreachable, type LibraryMethod } from '../../../../../packages/adapter-opensubsonic/client';
import type { DirectBridge, WebSessionStatus } from './previewLibrary';

// The website's copy of the app (site/try/) has no host: it talks to an OpenSubsonic server from
// the page. It opens on Navidrome's public demo server, and the visitor can connect their own,
// if that server allows cross-origin requests. The login stays in this tab's memory.

const DEMO_CONNECTION: Connection = {
  url: 'https://demo.navidrome.org',
  username: 'demo',
  password: 'demo',
};
const DEMO_SERVER_NAME = 'Navidrome (demo.navidrome.org)';

const shared = new Set<LibraryMethod>(['savedQueue', 'saveQueue', 'reportPlay']);

const metrics = new Metrics();
const makeClient = (connection: Connection) => new SubsonicClient(connection, metrics);

// The demo server is shared and can take many seconds to answer, so the site brings the list of
// records, their sleeves, and the featured records' songs with it (scripts/site-demo.mjs).
// Everything else, the music included, comes from the server.
interface Shipped { records: { id: string }[]; albums: Record<string, { id: string }> }
const DEMO_FILES = new URL('../demo/', location.href);
const shipping: Promise<Shipped | null> = fetch(new URL('library.json', DEMO_FILES))
  .then(response => response.ok ? response.json() as Promise<Shipped> : null).catch(() => null);
const sleeves = new Set<string>(), largeSleeves = new Set<string>();
void shipping.then(shipped => {
  for (const { id } of shipped?.records ?? []) sleeves.add(id);
  for (const id of Object.keys(shipped?.albums ?? {})) largeSleeves.add(id);
});

const demoFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input)), ask = url.searchParams, shipped = await shipping;
  const answer = !shipped ? null
    : url.pathname.endsWith('/getOpenSubsonicExtensions.view') ? { openSubsonicExtensions: [{ name: 'songLyrics', versions: [1] }] }
    : url.pathname.endsWith('/getAlbumList2.view') && ask.get('type') === 'newest'
      ? { albumList2: { album: shipped.records.slice(Number(ask.get('offset')), Number(ask.get('offset')) + Number(ask.get('size'))) } }
    : url.pathname.endsWith('/getAlbum.view') && shipped.albums[ask.get('id') ?? ''] ? { album: shipped.albums[ask.get('id')!] }
    : null;
  if (!answer) return fetch(input, init);
  return new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', type: 'navidrome', openSubsonic: true, ...answer } }), { headers: { 'content-type': 'application/json' } });
};
// Cover ids are "al-<record>_<version>". Only the featured records have a large sleeve here.
const shippedCover = (coverArt: string, size: number) => {
  const id = /^al-([^_]+)/.exec(coverArt)?.[1];
  if (!id || !sleeves.has(id)) return null;
  if (size <= 320) return new URL(`covers/${id}.jpg`, DEMO_FILES).href;
  return largeSleeves.has(id) ? new URL(`covers/${id}-large.jpg`, DEMO_FILES).href : null;
};

const hostName = (candidate: SubsonicClient, name?: string) => {
  try {
    const address = new URL(candidate.baseUrl);
    const where = `${address.protocol === 'http:' ? 'http://' : ''}${address.host}`;
    return name ? `${name} (${where})` : where;
  } catch {
    return name ?? candidate.baseUrl;
  }
};

export function createDirectBridge(): DirectBridge {
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const startConnect = params.get('connect') === '1';

  const demo = new SubsonicClient(DEMO_CONNECTION, metrics, {}, { fetch: demoFetch });
  let client: SubsonicClient | null = startConnect ? null : demo;
  let coverBase: string | null = client ? client.coverArtBase() : null;
  let serverName: string | null = client ? DEMO_SERVER_NAME : null;
  let pageConnection = false;

  const reachListeners = new Set<(state: Reachability) => void>();
  const reach = new Reach({
    async probe(): Promise<ProbeOutcome> {
      const current = client;
      if (!current) return { kind: 'refused', error: 'Not connected.' };
      const late = new Promise<'late'>(resolve => setTimeout(() => resolve('late'), PROBE_TIMEOUT));
      const outcome = await Promise.race([Effect.runPromise(Effect.either(current.ping())), late]);
      if (outcome === 'late') return { kind: 'unreachable' };
      if (Either.isRight(outcome)) return { kind: 'answered', name: outcome.right.name };
      return reachOf(outcome.left) === 'unreachable'
        ? { kind: 'unreachable' }
        : { kind: 'refused', error: outcome.left.message || 'The server refused.' };
    },
    changed: state => { for (const listener of [...reachListeners]) listener(state); },
  });

  async function call<T>(method: LibraryMethod, args: unknown[]): Promise<Result<T>> {
    const current = client;
    if (!current) return { ok: false, error: 'Not connected to a server.' };
    // Everyone shares the demo account, so its queue isn't read, replaced, or its plays counted.
    if (!pageConnection && shared.has(method)) return { ok: true, value: null as T };
    if (reach.state.away) return { ok: false, error: OUT_OF_REACH, unreachable: true };
    const result = await Effect.runPromise(Effect.either(libraryCall(current, method, args)));
    if (current !== client) return { ok: false, error: 'Server changed. Try again.' };
    if (Either.isRight(result)) return { ok: true, value: result.right.value as T };
    const error = result.left instanceof Error && result.left.message ? result.left.message : 'The request failed.';
    if (result.left instanceof Unreachable) {
      reach.failed();
      return { ok: false, error, unreachable: true };
    }
    return { ok: false, error };
  }

  const library: LibraryApi = {
    albums: (type, offset, size, years) => call('albums', years ? [type, offset, size, years] : [type, offset, size]),
    album: id => call('album', [id]),
    artists: () => call('artists', []),
    artist: id => call('artist', [id]),
    playlists: () => call('playlists', []),
    playlist: id => call('playlist', [id]),
    genres: () => call('genres', []),
    starred: () => call('starred', []),
    randomSongs: options => call('randomSongs', [options]),
    tracks: (sort, offset, size, seed) => call('tracks', [sort, offset, size, seed]),
    search: (query, options) => call('search', options ? [query, options] : [query]),
    star: (target, id, starred) => call('star', [target, id, starred]),
    createPlaylist: (name, trackIds) => call('createPlaylist', [name, trackIds]),
    addToPlaylist: (playlistId, trackIds) => call('addToPlaylist', [playlistId, trackIds]),
    updatePlaylist: (playlistId, changes) => call('updatePlaylist', [playlistId, changes]),
    removeFromPlaylist: (playlistId, indexes) => call('removeFromPlaylist', [playlistId, indexes]),
    reorderPlaylist: (playlistId, trackIds) => call('reorderPlaylist', [playlistId, trackIds]),
    deletePlaylist: playlistId => call('deletePlaylist', [playlistId]),
    similarSongs: (id, count) => call('similarSongs', [id, count]),
    topSongs: (artistId, count) => call('topSongs', [artistId, count]),
    lyrics: (track, lookup) => call('lyrics', [{ id: track.id, title: track.title, artist: track.artist, album: track.album, duration: track.duration }, lookup]),
    reportPlay: (trackId, event) => call('reportPlay', [trackId, event]),
    savedQueue: () => call('savedQueue', []),
    saveQueue: (trackIds, currentIndex, positionSeconds) => call('saveQueue', [trackIds, currentIndex, positionSeconds]),
    rate: (target, id, rating) => call('rate', [target, id, rating]),
    coverUrl: (coverArt, size) => (!pageConnection && shippedCover(coverArt, size)) || (coverBase ? `${coverBase}&id=${encodeURIComponent(coverArt)}&size=${Math.round(size)}` : ''),
    artistInfo: artistId => call('artistInfo', [artistId]),
    songsByGenre: (genre, offset, size) => call('songsByGenre', [genre, offset, size]),
    nowPlaying: () => call('nowPlaying', []),
    createShare: (ids, description, expiresAt) => call('createShare', [ids, description ?? null, expiresAt ?? null]),
    shares: () => call('shares', []),
    deleteShare: id => call('deleteShare', [id]),
    radioStations: () => call('radioStations', []),
  };

  const session: DirectBridge['session'] = {
    async status(): Promise<WebSessionStatus> {
      return {
        required: false,
        signedIn: true,
        connected: !!client,
        serverName,
        pageConnection,
      };
    },
    async connect(input): Promise<Result<{ serverName: string } | Extract<ConnectOutcome, { type: 'plain-http' }>>> {
      const decoded = Schema.decodeUnknownEither(ConnectionSchema)(input);
      if (Either.isLeft(decoded)) return { ok: false, error: 'Enter the server address, username, and password.' };
      const attempt = await Effect.runPromise(Effect.either(Effect.gen(function* () {
        const address = yield* resolveServerAddress(decoded.right, makeClient).pipe(
          Effect.mapError(error => error.message.startsWith('No Navidrome server answered') ? new Unreachable(error.message) : error),
        );
        if (address.type === 'plain-http') return address;
        const candidate = yield* Effect.try({
          try: () => makeClient(address.connection),
          catch: error => error instanceof Error ? error : new Error('Check the server address.'),
        });
        const info = yield* candidate.ping();
        return { type: 'ready' as const, candidate, info };
      })));
      if (Either.isLeft(attempt)) {
        const err = attempt.left;
        const msg = err instanceof Unreachable
          ? 'That server could not be reached from this page. It has to use HTTPS and allow requests from other sites. The desktop app needs neither.'
          : (err instanceof Error && err.message ? err.message : 'Could not connect. Check the address, username, and password.');
        return { ok: false, error: msg };
      }
      if (attempt.right.type === 'plain-http') return { ok: true, value: attempt.right };
      const { candidate } = attempt.right;
      pageConnection = candidate.baseUrl !== demo.baseUrl || decoded.right.username.trim().toLowerCase() !== DEMO_CONNECTION.username;
      client = pageConnection ? candidate : demo;
      coverBase = client.coverArtBase();
      serverName = pageConnection ? hostName(client, attempt.right.info.name) : DEMO_SERVER_NAME;
      reach.leave();
      return { ok: true, value: { serverName } };
    },
    async disconnect(): Promise<Result> {
      client = startConnect ? null : demo;
      coverBase = client?.coverArtBase() ?? null;
      serverName = client ? DEMO_SERVER_NAME : null;
      pageConnection = false;
      reach.leave();
      return { ok: true, value: undefined };
    },
    async signIn(): Promise<Result> { return { ok: true, value: undefined }; },
    async signOut(): Promise<Result> { return { ok: true, value: undefined }; },
  };

  const webReach: DirectBridge['reach'] = {
    get: () => reach.state,
    subscribe(listener) { reachListeners.add(listener); return () => { reachListeners.delete(listener); }; },
    retry: (passive = false) => reach.retry(passive),
    leave: () => reach.leave(),
  };

  function streamUrl(track: Track, mp3 = false): string {
    const current = client;
    if (!current) return '';
    if (isStation(track)) return current.knownStationLocation(stationIdOf(track)) ?? '';
    return current.streamLocation(track.id, mp3 ? 'mp3' : 'raw');
  }

  return { library, session, reach: webReach, streamUrl };
}
