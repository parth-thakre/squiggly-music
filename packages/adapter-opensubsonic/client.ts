import { Effect, Either, Option, Schema } from 'effect';
import type {
  Album, AlbumDetail, AlbumListType, Artist, ArtistDetail, Connection, ConnectOutcome, Genre, LibraryApi, LibraryItems, Lyrics, LyricsQuery,
  Playlist, PlaylistDetail, RandomSongOptions, Result, SavedQueue, StarTarget, Track, TrackPage, TrackSort,
  AlbumYears, ArtistInfo, DiscTitle, RadioStation, SearchOptions, SearchResults, Share,
  NowPlayingEntry,
} from '../core/contracts';
import { STATION_ID_MAX, stationTrack } from '../core/stations';
import type { PlayableTrack } from '../player-mpv/protocol';
import { Metrics } from '../core/metrics';
import { IdSchema, LibraryRequestSchemas } from '../core/validation';
import { type LrclibOptions, lrclibLyrics, parseLrc } from '../lyrics/lrclib';
import { timeWords } from '../lyrics/words';
import { md5Hex, randomSalt } from './auth';
import { LyricsListSchema, structuredLyrics } from './lyrics';

const DurationSchema = Schema.Number.pipe(Schema.finite(), Schema.nonNegative());
const CountSchema = DurationSchema.pipe(Schema.int());
// OpenSubsonic fields may carry a default zero when the source value is unknown.
const KnownCountSchema = Schema.transform(Schema.NullOr(CountSchema), Schema.NullOr(CountSchema.pipe(Schema.positive())), {
  strict: true, decode: value => value === 0 ? null : value, encode: value => value,
});
// Cover art and cross-reference IDs are opaque. Servers send '' when there is none.
const ReferenceSchema = Schema.String.pipe(Schema.maxLength(256));
// OpenSubsonic lists each credited artist with an id when the server splits a credit such as
// "A & B" (Navidrome does, by its tag settings). Older servers leave it out.
const ArtistRefsSchema = Schema.optional(Schema.Array(Schema.Struct({ id: ReferenceSchema, name: Schema.String })).pipe(Schema.maxItems(50)));
// The account's rating, 1 to 5; 0 or absent is unrated. Anything else is ignored rather than
// failing the whole response (see rated()).
const RatingSchema = Schema.optional(Schema.Number);
// The file's path as the server reports it (Navidrome: relative to the library, or a made-up
// artist/album/track path unless it is set to report the real one). Only written to playlist files.
const PathSchema = Schema.String.pipe(Schema.maxLength(4096));
const SongSchema = Schema.Struct({
  id: IdSchema, title: Schema.String,
  artist: Schema.optional(Schema.String), album: Schema.optional(Schema.String),
  duration: Schema.optional(DurationSchema), suffix: Schema.optional(Schema.String),
  samplingRate: Schema.optional(KnownCountSchema), bitDepth: Schema.optional(KnownCountSchema),
  albumId: Schema.optional(ReferenceSchema), artistId: Schema.optional(ReferenceSchema), coverArt: Schema.optional(ReferenceSchema),
  track: Schema.optional(KnownCountSchema), discNumber: Schema.optional(KnownCountSchema), year: Schema.optional(KnownCountSchema),
  genre: Schema.optional(Schema.String), starred: Schema.optional(Schema.String), artists: ArtistRefsSchema,
  userRating: RatingSchema,
  // OpenSubsonic: the record's artist as its credit reads, on each song.
  displayAlbumArtist: Schema.optional(Schema.String),
  // OpenSubsonic: everyone else credited, by role. Read loosely (contributed()): a credit that
  // can't be read never fails the response.
  contributors: Schema.optional(Schema.Unknown),
  path: Schema.optional(PathSchema),
  // The file's size in bytes, when the server reports it.
  size: Schema.optional(CountSchema),
  // When it was added, how often and when it was last played: only sortHere reads them, so they
  // are read loosely and anything unexpected counts as not known.
  created: Schema.optional(Schema.Unknown), playCount: Schema.optional(Schema.Unknown), played: Schema.optional(Schema.Unknown),
});
const AlbumFields = {
  id: IdSchema, name: Schema.String, artist: Schema.optional(Schema.String), songCount: Schema.optional(CountSchema),
  artistId: Schema.optional(ReferenceSchema), year: Schema.optional(KnownCountSchema), genre: Schema.optional(Schema.String),
  duration: Schema.optional(DurationSchema), coverArt: Schema.optional(ReferenceSchema), starred: Schema.optional(Schema.String),
  artists: ArtistRefsSchema,
  userRating: RatingSchema,
  playCount: Schema.optional(Schema.Unknown),
};
const AlbumSchema = Schema.Struct({ ...AlbumFields, song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(500))),
  // OpenSubsonic: the names some releases give their discs.
  discTitles: Schema.optional(Schema.Array(Schema.Struct({ disc: CountSchema, title: Schema.optional(Schema.String.pipe(Schema.maxLength(1024))) })).pipe(Schema.maxItems(500))),
});
const ArtistFields = {
  id: IdSchema, name: Schema.String, albumCount: Schema.optional(CountSchema),
  coverArt: Schema.optional(ReferenceSchema), starred: Schema.optional(Schema.String),
  userRating: RatingSchema,
};
const ArtistSchema = Schema.Struct(ArtistFields);
const PlaylistFields = {
  id: IdSchema, name: Schema.String, comment: Schema.optional(Schema.String), owner: Schema.optional(Schema.String),
  songCount: Schema.optional(CountSchema), duration: Schema.optional(DurationSchema), coverArt: Schema.optional(ReferenceSchema),
  readonly: Schema.optional(Schema.Boolean), changed: Schema.optional(Schema.String),
};
const PlaylistSchema = Schema.Struct({ ...PlaylistFields, entry: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(5000))) });
const EnvelopeSchema = Schema.Struct({ 'subsonic-response': Schema.Unknown });
const StatusSchema = Schema.Struct({
  status: Schema.Literal('ok', 'failed'),
  type: Schema.optional(Schema.String),
  error: Schema.optional(Schema.Struct({ code: Schema.Number })),
});
const AlbumsSchema = Schema.Struct({
  albumList2: Schema.Struct({ album: Schema.optional(Schema.Array(Schema.Struct(AlbumFields)).pipe(Schema.maxItems(500))) }),
});
const AlbumResponseSchema = Schema.Struct({ album: AlbumSchema });
const ArtistsSchema = Schema.Struct({ artists: Schema.Struct({
  index: Schema.optional(Schema.Array(Schema.Struct({ artist: Schema.optional(Schema.Array(ArtistSchema).pipe(Schema.maxItems(10_000))) })).pipe(Schema.maxItems(1000))),
}) });
const ArtistResponseSchema = Schema.Struct({ artist: Schema.Struct({ ...ArtistFields, album: Schema.optional(Schema.Array(Schema.Struct(AlbumFields)).pipe(Schema.maxItems(2000))) }) });
const PlaylistsSchema = Schema.Struct({ playlists: Schema.Struct({ playlist: Schema.optional(Schema.Array(Schema.Struct(PlaylistFields)).pipe(Schema.maxItems(5000))) }) });
const PlaylistResponseSchema = Schema.Struct({ playlist: PlaylistSchema });
// OpenSubsonic returns the new playlist; legacy Subsonic servers return an empty body.
const CreatedPlaylistSchema = Schema.Struct({ playlist: Schema.optional(PlaylistSchema) });
const GenresSchema = Schema.Struct({ genres: Schema.Struct({ genre: Schema.optional(Schema.Array(Schema.Struct({
  value: Schema.String, songCount: Schema.optional(CountSchema), albumCount: Schema.optional(CountSchema),
})).pipe(Schema.maxItems(10_000))) }) });
const itemsSchema = (artists: number, albums: number, songs: number) => Schema.Struct({
  artist: Schema.optional(Schema.Array(ArtistSchema).pipe(Schema.maxItems(artists))),
  album: Schema.optional(Schema.Array(Schema.Struct(AlbumFields)).pipe(Schema.maxItems(albums))),
  song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(songs))),
});
const StarredSchema = Schema.Struct({ starred2: itemsSchema(5000, 5000, 5000) });
// A kind asked for 0 times may still come back from a server that ignores the 0; it is dropped, not refused.
const SearchSchema = (pages: SearchPages) => Schema.Struct({ searchResult3: itemsSchema(pages.artistCount || 500, pages.albumCount || 500, pages.songCount || 500) });
// The library's song count, where the server gives it (Subsonic 1.15).
const ScanStatusSchema = Schema.Struct({ scanStatus: Schema.Struct({ count: Schema.optional(CountSchema) }) });
const SongPageSchema = Schema.Struct({ searchResult3: Schema.Struct({ song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(500))) }) });
// Navidrome's own API (/api/song), which can sort. Its song is model.MediaFile as JSON.
const NativeSongSchema = Schema.Struct({
  id: IdSchema, title: Schema.String, artist: Schema.optional(Schema.String), album: Schema.optional(Schema.String),
  albumArtist: Schema.optional(Schema.String),
  duration: Schema.optional(DurationSchema), suffix: Schema.optional(Schema.String),
  sampleRate: Schema.optional(KnownCountSchema), bitDepth: Schema.optional(KnownCountSchema),
  albumId: Schema.optional(ReferenceSchema), artistId: Schema.optional(ReferenceSchema),
  hasCoverArt: Schema.optional(Schema.Boolean), imageHash: Schema.optional(ReferenceSchema),
  trackNumber: Schema.optional(KnownCountSchema), discNumber: Schema.optional(KnownCountSchema), year: Schema.optional(KnownCountSchema),
  genre: Schema.optional(Schema.String), starred: Schema.optional(Schema.Boolean), starredAt: Schema.optional(Schema.String),
  playCount: Schema.optional(CountSchema), playDate: Schema.optional(Schema.NullOr(Schema.String)),
  participants: Schema.optional(Schema.Struct({ artist: ArtistRefsSchema, composer: Schema.optional(Schema.Unknown), lyricist: Schema.optional(Schema.Unknown) })),
  rating: Schema.optional(Schema.NullOr(Schema.Number)),
  path: Schema.optional(PathSchema),
  size: Schema.optional(CountSchema),
});
const NativeSongsSchema = Schema.Array(NativeSongSchema).pipe(Schema.maxItems(500));
const NativeLoginSchema = Schema.Struct({ token: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(8192)) });
type NativeSong = Schema.Schema.Type<typeof NativeSongSchema>;
// Navidrome's sort names (persistence/mediafile_repository.go). recently_added is created_at with
// the id to break ties, so pages don't overlap.
const nativeSorts: Record<TrackSort, [sort: string, order: 'asc' | 'desc']> = {
  newest: ['recently_added', 'desc'], alphabeticalByName: ['title', 'asc'], alphabeticalByArtist: ['artist', 'asc'],
  frequent: ['play_count', 'desc'], recent: ['play_date', 'desc'], random: ['random', 'asc'],
  highest: ['rating', 'desc'],
};
// The same song as Subsonic describes it, so it maps to the same Track. Subsonic truncates the
// duration, and names cover art as model.MediaFile.CoverArtID does: the song's own art, else its
// disc's, else its album's. This API leaves out the album art's hash, a cache key that
// getCoverArt doesn't need.
const nativeHash = (id: string, hash: string | undefined) => hash ? `${id}_${hash}` : id;
const fromNative = (song: NativeSong): Song => ({
  id: song.id, title: song.title, artist: song.artist, album: song.album, displayAlbumArtist: song.albumArtist,
  duration: song.duration === undefined ? undefined : Math.trunc(song.duration), suffix: song.suffix,
  samplingRate: song.sampleRate, bitDepth: song.bitDepth, albumId: song.albumId, artistId: song.artistId,
  coverArt: song.hasCoverArt ? nativeHash(`mf-${song.id}`, song.imageHash)
    : !song.albumId ? undefined : song.discNumber ? nativeHash(`dc-${song.albumId}:${song.discNumber}`, song.imageHash) : `al-${song.albumId}`,
  track: song.trackNumber, discNumber: song.discNumber, year: song.year, genre: song.genre,
  starred: song.starred ? song.starredAt ?? 'starred' : undefined, artists: song.participants?.artist,
  contributors: (['composer', 'lyricist'] as const).flatMap(role => {
    const people = song.participants?.[role];
    return Array.isArray(people) ? people.map((artist: unknown) => ({ role, artist })) : [];
  }),
  userRating: song.rating ?? undefined,
  playCount: song.playCount,
  path: song.path,
  size: song.size,
});
const RandomSongsSchema = Schema.Struct({ randomSongs: Schema.Struct({ song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(500))) }) });
const ExtensionsSchema = Schema.Struct({ openSubsonicExtensions: Schema.Array(Schema.Struct({
  name: Schema.String.pipe(Schema.maxLength(256)), versions: Schema.Array(CountSchema).pipe(Schema.maxItems(100)),
})).pipe(Schema.maxItems(500)) });
const SongListSchema = Schema.Struct({ song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(200))) });
const SimilarSongsSchema = Schema.Struct({ similarSongs: SongListSchema });
const TopSongsSchema = Schema.Struct({ topSongs: SongListSchema });
const SongsByGenreSchema = Schema.Struct({ songsByGenre: Schema.Struct({ song: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(500))) }) });
// Shares: public links. Their entries are songs, or a record as a directory (title is its name).
const ShareFieldText = Schema.optional(Schema.String.pipe(Schema.maxLength(1024)));
const ShareSchema = Schema.Struct({
  id: IdSchema, url: Schema.String.pipe(Schema.maxLength(2048)), description: ShareFieldText, username: ShareFieldText,
  created: ShareFieldText, expires: ShareFieldText, lastVisited: ShareFieldText, visitCount: Schema.optional(CountSchema),
  entry: Schema.optional(Schema.Array(Schema.Struct({ id: IdSchema, title: Schema.optional(Schema.String.pipe(Schema.maxLength(1024))), name: ShareFieldText })).pipe(Schema.maxItems(5000))),
});
const SharesSchema = Schema.Struct({ shares: Schema.optional(Schema.Struct({ share: Schema.optional(Schema.Array(ShareSchema).pipe(Schema.maxItems(5000))) })) });
// Navidrome fills these from its Last.fm and Spotify agents; with the agents off, or nothing
// found, every field is missing or empty. Similar artists outside the library have no id.
const TextFieldSchema = Schema.optional(Schema.String.pipe(Schema.maxLength(100_000)));
const ArtistInfoSchema = Schema.Struct({ artistInfo2: Schema.Struct({
  biography: TextFieldSchema, musicBrainzId: Schema.optional(ReferenceSchema), lastFmUrl: TextFieldSchema,
  smallImageUrl: TextFieldSchema, mediumImageUrl: TextFieldSchema, largeImageUrl: TextFieldSchema,
  similarArtist: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.optional(ReferenceSchema), name: Schema.String.pipe(Schema.maxLength(1024)) })).pipe(Schema.maxItems(200))),
}) });
// getNowPlaying: each player on the server with the song it last started, and whose it is.
const NowPlayingSchema = Schema.Struct({ nowPlaying: Schema.optional(Schema.Struct({ entry: Schema.optional(Schema.Array(Schema.Struct({
  ...SongSchema.fields, username: Schema.optional(Schema.String.pipe(Schema.maxLength(256))),
})).pipe(Schema.maxItems(500))) })) });
// Internet radio stations, as the server's administrators entered them. Older Navidrome releases
// spell the home page homepageUrl.
const StationTextSchema = Schema.optional(Schema.String.pipe(Schema.maxLength(4096)));
const RadioStationsSchema = Schema.Struct({ internetRadioStations: Schema.Struct({ internetRadioStation: Schema.optional(Schema.Array(Schema.Struct({
  id: IdSchema, name: StationTextSchema, streamUrl: StationTextSchema, homePageUrl: StationTextSchema, homepageUrl: StationTextSchema,
})).pipe(Schema.maxItems(1000))) }) });
const LegacyLyricsSchema = Schema.Struct({ lyrics: Schema.optional(Schema.Struct({ value: Schema.optional(Schema.String.pipe(Schema.maxLength(200_000))) })) });
// Saved queues. Positions are milliseconds. Legacy servers name the current song; indexBasedQueue gives its index.
const QueueFields = {
  position: Schema.optional(DurationSchema), changed: Schema.optional(Schema.String.pipe(Schema.maxLength(256))),
  changedBy: Schema.optional(Schema.String.pipe(Schema.maxLength(256))), entry: Schema.optional(Schema.Array(SongSchema).pipe(Schema.maxItems(5000))),
};
const QueueByIndexSchema = Schema.Struct({ playQueueByIndex: Schema.Struct({ ...QueueFields, currentIndex: Schema.optional(CountSchema) }) });
const QueueSchema = Schema.Struct({ playQueue: Schema.optional(Schema.Struct({ ...QueueFields, current: Schema.optional(Schema.Union(IdSchema, CountSchema)) })) });
type QueueValue = Schema.Schema.Type<Schema.Struct<typeof QueueFields>>;
type Song = Schema.Schema.Type<typeof SongSchema>;
type Params = Record<string, string | readonly string[]>;
// Raster formats only: the desktop serves these bytes to the renderer under its own scheme.
// Local files' embedded pictures (apps/desktop/main/localFiles.ts) are held to the same list.
export const coverTypes: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']);
const clamp = (value: number, min: number, max: number) => Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;
// Response bodies as one byte array, and as text. The BOM is kept, as Node's Buffer did.
const EMPTY_BYTES = new Uint8Array(0);
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  if (total === 0) return EMPTY_BYTES;
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only.buffer instanceof ArrayBuffer && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) {
      return only as Uint8Array<ArrayBuffer>;
    }
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}
const utf8 = (body: Uint8Array<ArrayBuffer>) => utf8Decoder.decode(body);

// Only locally authored messages can cross the desktop boundary. Server error
// text and fetch errors may contain credentials or authenticated URLs.
export class ServerError extends Error { constructor(message: string, readonly code?: number) { super(message); } }
// No answer came: the connection failed or dropped, the request timed out, or a gateway in front of
// the server said it is down (HTTP 502, 503, 504). Anything that did answer, even to refuse, is not
// this. The messages are the same as before; only the class tells them apart.
export class Unreachable extends ServerError {}
export const reachOf = (error: unknown): 'unreachable' | 'refused' => error instanceof Unreachable ? 'unreachable' : 'refused';
const requestFailed = 'Server request failed. Check the address, connection, and Navidrome/OpenSubsonic compatibility.';
const timedOut = (seconds: number) => `The server did not respond within ${seconds} seconds. Check your connection and try again.`;
// How long a request may take to answer. Similar songs get longer: Navidrome finds them by asking
// Last.fm, Deezer, and the rest about each similar artist in turn, which can take well past the usual
// limit, and they're asked for in the background (radio and autoplay) while a song plays. Giving
// up early cancels the server's work, so the next ask starts it over.
const ANSWER_SECONDS = 15;
const SIMILAR_SECONDS = 60;
const gatewayDown = (status: number) => status === 502 || status === 503 || status === 504;
// A rejected fetch is no answer, except a redirect refused by redirect: 'error', which is an answer
// (a proxy sending the request to a login page, say), and a certificate that isn't trusted: the
// server answered, and it is never a reason to try plain HTTP or to wait for it to come back.
// Redirected tells a refused redirect apart for Navidrome's own API, where a proxy's sign-in page
// means the API isn't reachable this way (NativeMissing).
class Redirected extends ServerError {}
const fetchFailure = (error: unknown) => error instanceof ServerError ? error
  : untrusted(error) ? certificateError()
  : ((error as { cause?: { message?: unknown } } | null)?.cause?.message === 'unexpected redirect' ? new Redirected(requestFailed) : new Unreachable(requestFailed));
// An HTTP status other than 200 from a Subsonic endpoint. Navidrome answers 501 for the share
// endpoints when sharing is off.
class HttpError extends ServerError { constructor(message: string, readonly status: number) { super(message); } }
// Navidrome's own API isn't there (another server, or a proxy that passes only /rest), or won't
// take this sign-in (the server signs people in some other way).
class NativeMissing extends ServerError {}
class NativeSignedOut extends ServerError {}
// Navidrome's own sign-in would send the password over plain HTTP beyond this network.
class NativeWithheld extends ServerError {}
// The server speaks TLS but can't be trusted. Never a reason to try plain HTTP instead.
class CertificateError extends ServerError {}
// Node's fetch names why it failed in its cause's code (the Android fetch does too, http.ts).
// These say the certificate (self-signed, expired, another name's) or the TLS handshake failed.
// A reply that isn't TLS at all is plain HTTP on that port: a server without HTTPS.
const notTls = new Set(['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PACKET_LENGTH_TOO_LONG']);
function untrusted(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
  return !notTls.has(code) && /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH$|INVALID_CA$)/.test(code);
}
const certificateError = () => new CertificateError('This server\'s HTTPS certificate isn\'t trusted (it may be self-signed, expired, or for another address), so Squiggly won\'t connect to it. Check the address, or fix the certificate on the server.');
function protocolError(code: number | undefined): ServerError {
  const messages: Record<number, string> = {
    20: 'This server requires a newer Subsonic API version.',
    30: 'This server uses an older Subsonic API version. Update the server.',
    40: 'Incorrect username or password. Check your Navidrome login and try again.',
    41: 'This server does not support token authentication.',
    50: 'Your account does not have permission to perform this action.',
    70: 'This album or track is no longer available. Refresh the library.',
  };
  return new ServerError(messages[code ?? -1] ?? 'The server rejected the request. Check your account and server settings.', code);
}

// An address typed without a scheme ("music.example.com") is tried as HTTPS, then HTTP, which
// is only used once the person agrees (resolveServerAddress).
export const hasScheme = (input: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim());
export function serverUrlCandidates(input: string): string[] {
  const trimmed = input.trim();
  return hasScheme(trimmed) ? [trimmed] : [`https://${trimmed}`, `http://${trimmed}`];
}

export function normalizeServerUrl(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); }
  catch { throw new ServerError('Enter your server\'s address, such as music.example.com.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS server URL without embedded credentials, query parameters, or a fragment.');
  }
  url.search = ''; url.hash = '';
  // Only an explicit API endpoint identifies a suffix we can remove. Bare
  // /app and /rest may be the configured server base path, not UI/API routes.
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/rest\/[a-zA-Z0-9]+\.view$/, '');
  return url.href.replace(/\/+$/, '');
}

// Whether an address stays on this computer or its own network: loopback, private (10/8,
// 172.16/12, 192.168/16, fc00::/7) or link-local (169.254/16, fe80::/10). A name other than
// localhost can't be told apart without looking it up, so it counts as beyond.
export function localAddress(url: string): boolean {
  const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  // An IPv4 address written as IPv6 (::ffff:192.168.1.2) is written in hex by URL.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  const v4 = mapped ? [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255] : /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)?.slice(1).map(Number);
  if (v4) {
    const [a, b] = v4;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
}

// Only credits that name more than one artist are kept: one is already artistId.
const artistRefs = (refs: readonly { id: string; name: string }[] | undefined) => {
  const named = (refs ?? []).filter(ref => ref.id && ref.name.trim()).map(ref => ({ id: ref.id, name: ref.name.trim() }));
  return named.length > 1 ? { artists: named } : {};
};
// The people credited in one role, each once, from OpenSubsonic's contributors.
const ContributorSchema = Schema.Struct({ role: Schema.String, artist: Schema.Struct({ id: ReferenceSchema, name: Schema.String.pipe(Schema.maxLength(4096)) }) });
const readContributor = Schema.decodeUnknownOption(ContributorSchema);
function contributed(contributors: unknown, role: 'composer' | 'lyricist') {
  const people = new Map<string, { id: string; name: string }>();
  for (const item of Array.isArray(contributors) ? contributors.slice(0, 200) : []) {
    const read = readContributor(item);
    if (Option.isNone(read) || read.value.role !== role) continue;
    const { id, name } = read.value.artist;
    if (id && name.trim() && people.size < 50) people.set(id, { id, name: name.trim() });
  }
  return [...people.values()];
}
const madeBy = (song: Song) => {
  const composers = contributed(song.contributors, 'composer'), lyricists = contributed(song.contributors, 'lyricist');
  return { ...(composers.length ? { composers } : {}), ...(lyricists.length ? { lyricists } : {}) };
};
// A whole number from 1 to 5, or nothing.
const rated = (rating: number | undefined) => rating !== undefined && Number.isInteger(rating) && rating >= 1 && rating <= 5 ? { userRating: rating } : {};
const playedCount = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 ? { playCount: value } : {};
function toAlbum(album: Schema.Schema.Type<Schema.Struct<typeof AlbumFields>>): Album {
  return {
    id: album.id, name: album.name, artist: album.artist ?? 'Unknown artist', songCount: album.songCount ?? 0,
    artistId: album.artistId || null, year: album.year ?? null, genre: album.genre || null, duration: album.duration ?? null,
    coverArt: album.coverArt || null, starred: Boolean(album.starred), ...artistRefs(album.artists),
    ...rated(album.userRating), ...playedCount(album.playCount),
  };
}
function toArtist(artist: Schema.Schema.Type<typeof ArtistSchema>): Artist {
  return { id: artist.id, name: artist.name, albumCount: artist.albumCount ?? 0, coverArt: artist.coverArt || null, starred: Boolean(artist.starred), ...rated(artist.userRating) };
}
function toTrack(song: Song, album?: { name: string; artist?: string }): Track {
  const albumArtist = (song.displayAlbumArtist || album?.artist)?.trim();
  return {
    id: song.id, title: song.title, artist: song.artist ?? album?.artist ?? 'Unknown artist', album: song.album ?? album?.name ?? '',
    duration: song.duration ?? null, source: 'navidrome', sourceFormat: song.suffix ?? null,
    sourceSampleRate: song.samplingRate ?? null, sourceBitDepth: song.bitDepth ?? null,
    albumId: song.albumId || null, artistId: song.artistId || null, coverArt: song.coverArt || null,
    trackNumber: song.track ?? null, discNumber: song.discNumber ?? null, year: song.year ?? null,
    genre: song.genre || null, starred: Boolean(song.starred), ...artistRefs(song.artists), ...madeBy(song),
    ...rated(song.userRating), ...playedCount(song.playCount),
    ...(song.path?.trim() ? { path: song.path } : {}),
    ...(song.size ? { size: song.size } : {}),
    ...(albumArtist ? { albumArtist } : {}),
  };
}
const songList = (songs: readonly Song[] | undefined, max: number) => (songs ?? []).length > max
  ? Effect.fail(new ServerError('The server returned more tracks than requested.')) : Effect.succeed((songs ?? []).map(song => toTrack(song)));
// Most and recently played list played tracks only, as Navidrome's own lists do, and top rated
// lists rated tracks only. Their order puts the rest last, so a page ends where they begin, and
// a short page is the last.
function played(sort: TrackSort, songs: readonly NativeSong[]) {
  const keep = sort === 'frequent' ? (song: NativeSong) => (song.playCount ?? 0) > 0 : sort === 'recent' ? (song: NativeSong) => !!song.playDate
    : sort === 'highest' ? (song: NativeSong) => (song.rating ?? 0) > 0 : null;
  const end = keep ? songs.findIndex(song => !keep(song)) : -1;
  return end < 0 ? songs : songs.slice(0, end);
}
// A server that can't sort tracks has them sorted here, as Navidrome's own API would, up to this
// many songs: the library is read whole through search3, 500 at a time, and kept for a minute.
export const SORT_HERE_LIMIT = 10_000;
const LIBRARY_FRESH_MS = 60_000;
// Not numeric: Navidrome's titles sort as text, so Coda 11 comes before Coda 2 either way.
const collator = new Intl.Collator(undefined, { sensitivity: 'base' });
const when = (value: unknown) => typeof value === 'string' ? Date.parse(value) || 0 : 0;
const times = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
// FNV-1a: the same seed shuffles the same way on every page.
const shuffleKey = (seed: string, id: string) => {
  let hash = 0x811c9dc5;
  for (const char of `${seed}:${id}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash;
};
export function sortHere(songs: readonly Song[], sort: TrackSort, seed: string): Song[] {
  const byId = (a: Song, b: Song) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const text = (a: string | undefined, b: string | undefined) => collator.compare(a ?? '', b ?? '');
  const order = (keep: ((song: Song) => boolean) | null, compare: (a: Song, b: Song) => number) =>
    (keep ? songs.filter(keep) : [...songs]).sort((a, b) => compare(a, b) || byId(a, b));
  const byKey = <K,>(list: readonly Song[], keyOf: (song: Song) => K, compare: (a: K, b: K) => number) =>
    list.map(song => ({ song, key: keyOf(song) })).sort((a, b) => compare(a.key, b.key) || byId(a.song, b.song)).map(item => item.song);
  switch (sort) {
    case 'newest': return byKey(songs, song => when(song.created), (a, b) => b - a);
    case 'alphabeticalByName': return order(null, (a, b) => text(a.title, b.title));
    case 'alphabeticalByArtist': return order(null, (a, b) => text(a.artist, b.artist) || text(a.album, b.album)
      || (a.discNumber ?? 0) - (b.discNumber ?? 0) || (a.track ?? 0) - (b.track ?? 0));
    // Played and rated tracks only, as Navidrome's lists are (played() above).
    case 'frequent': return byKey(songs.filter(song => times(song.playCount) > 0),
      song => [times(song.playCount), when(song.played)] as const, (a, b) => b[0] - a[0] || b[1] - a[1]);
    case 'recent': return byKey(songs.filter(song => when(song.played) > 0), song => when(song.played), (a, b) => b - a);
    case 'highest': return order(song => rated(song.userRating).userRating !== undefined, (a, b) => (b.userRating ?? 0) - (a.userRating ?? 0));
    case 'random': return byKey(songs, song => shuffleKey(seed, song.id), (a, b) => a - b);
  }
}
const playlistEditMessages: Record<number, string> = {
  50: 'This playlist cannot be changed. Only its owner can edit it, and smart or imported playlists are read-only.',
  70: 'This playlist no longer exists. Refresh your playlists.',
};
// Last.fm's biographies arrive as HTML ending in a "Read more on Last.fm" link. The page shows
// text only: the link goes, then every tag, then the entities are decoded, then any tag the
// entities spelled out, and the spacing tidied.
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
// A tag runs from "<" and a letter, "/", "!" or "?" to the next ">", or to the end when it never
// closes, as a browser reads it. Every attempt either matches or fails at its second character,
// so the text is read once however many "<" it holds (the server allows 100,000 characters).
const tags = /<[a-z!?/][^>]*(?:>|$)/gi;
export function plainText(html: string): string | null {
  const text = html
    .replace(/<a\b[^<>]*>\s*Read more on Last\.fm\s*<\/a>\.?/gi, ' ')
    .replace(tags, ' ')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] !== '#') return entities[name.toLowerCase()] ?? entity;
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(tags, ' ')
    .replace(/\s+/g, ' ').trim();
  return text || null;
}
// Addresses to show or follow later: http(s) only, anything else is unknown.
const webAddress = (value: string | undefined) => {
  if (!value?.trim()) return null;
  try { return ['http:', 'https:'].includes(new URL(value.trim()).protocol) ? value.trim() : null; } catch { return null; }
};
// Only discs the files actually name; an album without any leaves the field out.
function discTitles(titles: readonly { disc: number; title?: string }[] | undefined): { discTitles?: DiscTitle[] } {
  const named = (titles ?? []).filter(item => item.title?.trim()).map(item => ({ disc: item.disc, title: item.title!.trim() }));
  return named.length ? { discTitles: named } : {};
}
// Shares need EnableSharing on Navidrome; without it the endpoints answer HTTP 501.
const shareMessages: Record<number, string> = {
  50: 'Your account is not allowed to share. Ask the server\'s administrator.',
  70: 'Something in this share is no longer on the server. Refresh the library.',
};
const shareError = (error: Error) => error instanceof HttpError && (error.status === 501 || error.status === 404)
  ? new ServerError('This server does not share links. On Navidrome, the administrator turns sharing on with EnableSharing.')
  : error instanceof ServerError && error.code !== undefined && shareMessages[error.code] ? new ServerError(shareMessages[error.code], error.code) : error;
function toShare(share: Schema.Schema.Type<typeof ShareSchema>): Share | null {
  const url = webAddress(share.url);
  if (!url) return null;
  return {
    id: share.id, url, description: share.description?.trim() || null, created: share.created || null, expires: share.expires || null,
    lastVisited: share.lastVisited || null, visitCount: share.visitCount ?? null,
    entries: (share.entry ?? []).map(entry => ({ id: entry.id, title: (entry.title ?? entry.name ?? '').trim() })),
  };
}
const toItems = (items: Schema.Schema.Type<ReturnType<typeof itemsSchema>>): LibraryItems => ({
  artists: (items.artist ?? []).map(toArtist), albums: (items.album ?? []).map(toAlbum), tracks: (items.song ?? []).map(song => toTrack(song)),
});
// search3's page for each kind, as asked: counts 0 to 200 (8 artists, 16 records, 40 songs when
// left out), offsets from 0.
export type SearchPages = Required<SearchOptions>;
export function searchPages(options: SearchOptions = {}): SearchPages {
  const count = (value: number | undefined, fallback: number) => value === undefined ? fallback : clamp(value, 0, 200);
  const offset = (value: number | undefined) => value === undefined ? 0 : clamp(value, 0, 1_000_000);
  return {
    artistCount: count(options.artistCount, 8), artistOffset: offset(options.artistOffset),
    albumCount: count(options.albumCount, 16), albumOffset: offset(options.albumOffset),
    songCount: count(options.songCount, 40), songOffset: offset(options.songOffset),
  };
}
// Subsonic has no totals: a kind that came back full may have more.
export function searchResults(items: LibraryItems, pages: SearchPages): SearchResults {
  const artists = pages.artistCount ? items.artists : [], albums = pages.albumCount ? items.albums : [], tracks = pages.songCount ? items.tracks : [];
  return { artists, albums, tracks, capped: {
    artists: pages.artistCount > 0 && artists.length >= pages.artistCount,
    albums: pages.albumCount > 0 && albums.length >= pages.albumCount,
    tracks: pages.songCount > 0 && tracks.length >= pages.songCount,
  } };
}

// A station as the connector knows it: with its stream address, which, like streamLocation's,
// stays with the desktop's main and audio processes, the browser build's host, and the Android
// player. LibraryApi.radioStations hands out RadioStation, without it.
export interface StationSource extends RadioStation { streamUrl: string }

// How the client reaches the server. The Android app passes a fetch that runs natively
// (bridge/android/http.ts), which has no CORS or mixed-content rules to satisfy.
export interface ClientOptions { fetch?: typeof globalThis.fetch; sortHereLimit?: number }

export class SubsonicClient {
  readonly baseUrl: string;
  private auth: { username: string; salt: string; token: string };
  private extensions: Effect.Effect<ReadonlyMap<string, readonly number[]>>;
  // Navidrome's own API, which sorts tracks: whether it's there (null until asked), the session
  // token it gave (in memory only, replaced by the fresh one each answer brings), and the
  // password it signs in with, which Subsonic's token authentication never needed to keep.
  readonly #password: string;
  #native: boolean | null = null;
  #jwt: string | null = null;
  #signingIn: Effect.Effect<string, Error> | null = null;
  // Each station's stream address, from the last station list.
  #stations = new Map<string, string>();
  // The whole library for sortHere (null: more songs than it sorts), and when it was read.
  #library: { songs: readonly Song[] | null; at: number } | null = null;
  #reading: Effect.Effect<readonly Song[] | null, Error> | null = null;
  // lrclib overrides the LRCLIB address and fetch for tests; it is only contacted when a lyrics lookup allows it.
  constructor(connection: Connection, private metrics: Metrics, private lrclib: LrclibOptions = {}, private options: ClientOptions = {}) {
    this.baseUrl = normalizeServerUrl(connection.url);
    this.#password = connection.password;
    const salt = randomSalt();
    this.auth = {
      username: connection.username, salt,
      // OpenSubsonic token authentication requires MD5(password + salt).
      token: md5Hex(connection.password + salt),
    };
    // Discovery is public and must use baseline GET before formPost is known.
    // Legacy servers may reject this endpoint; cache the safe GET fallback too.
    this.extensions = Effect.runSync(Effect.cached(
      this.exchange('getOpenSubsonicExtensions', ExtensionsSchema, {}, false, false).pipe(
        Effect.map(result => new Map(result.openSubsonicExtensions.map(extension => [extension.name, extension.versions] as const))),
        Effect.catchAll(() => Effect.succeed(new Map<string, readonly number[]>())),
      ),
    ));
  }
  private supports(extension: string, version = 1) {
    return this.extensions.pipe(Effect.map(extensions => extensions.get(extension)?.includes(version) ?? false));
  }
  private endpointUrl(endpoint: string) {
    const url = new URL(this.baseUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/rest/${endpoint}.view`;
    return url;
  }
  // Array values become repeated keys, as in createPlaylist's songId.
  private params(extra: Params = {}) {
    const params = new URLSearchParams({
      u: this.auth.username, t: this.auth.token, s: this.auth.salt,
      v: '1.16.1', c: 'squiggly', f: 'json',
    });
    for (const [key, value] of Object.entries(extra)) for (const item of typeof value === 'string' ? [value] : value) params.append(key, item);
    return params;
  }
  // accept() inspects headers before the body is read; parse() runs on the capped body.
  private transfer<A, B>(endpoint: string, extra: Params, formPost: boolean, authenticated: boolean, limitMB: number, accept: (response: Response) => B, parse: (body: Uint8Array<ArrayBuffer>, accepted: B) => A, seconds = ANSWER_SECONDS) {
    const url = this.endpointUrl(endpoint);
    const params = authenticated ? this.params(extra) : new URLSearchParams({ v: '1.16.1', c: 'squiggly', f: 'json' });
    if (!formPost) url.search = params.toString();
    return this.send(`server.${endpoint}`, url.href, { method: formPost ? 'POST' : 'GET', ...(formPost ? { body: params } : {}) }, limitMB, response => {
      const text = `Server returned HTTP ${response.status}. Check the server address and reverse proxy settings.`;
      if (!response.ok) throw gatewayDown(response.status) ? new Unreachable(text) : new HttpError(text, response.status);
      return accept(response);
    }, parse, seconds);
  }
  private send<A, B>(metric: string, url: string, init: RequestInit, limitMB: number, accept: (response: Response) => B, parse: (body: Uint8Array<ArrayBuffer>, accepted: B) => A, seconds = ANSWER_SECONDS) {
    const task = Effect.tryPromise({
      try: async signal => {
        const response = await (this.options.fetch ?? fetch)(url, { ...init, signal, redirect: 'error' }).catch(error => { throw fetchFailure(error); });
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
          const accepted = accept(response);
          // Cap response sizes before parsing untrusted server data.
          const declared = Number(response.headers.get('content-length'));
          if (Number.isFinite(declared) && declared > limitMB * 1024 * 1024) throw new ServerError(`Server response exceeded ${limitMB} MB.`);
          reader = response.body?.getReader();
          if (!reader) throw new ServerError('Server returned an empty response.');
          const chunks: Uint8Array[] = [];
          let total = 0;
          while (true) {
            // A body that stops arriving is a connection that dropped.
            const { done, value } = await reader.read().catch(error => { throw error instanceof ServerError ? error : new Unreachable(requestFailed); });
            if (done) break;
            total += value.byteLength;
            if (total > limitMB * 1024 * 1024) throw new ServerError(`Server response exceeded ${limitMB} MB.`);
            chunks.push(value);
          }
          return parse(concatBytes(chunks, total), accepted);
        } finally {
          // Release the transfer on HTTP errors, size limits, read failures, and success.
          if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
          else await response.body?.cancel().catch(() => {});
        }
      },
      // Never forward fetch errors containing authenticated URLs or server-provided text.
      catch: error => error instanceof ServerError ? error : untrusted(error) ? certificateError() : new ServerError(requestFailed),
    }).pipe(Effect.timeoutFail({ duration: `${seconds} seconds`, onTimeout: () => new Unreachable(timedOut(seconds)) }));
    return this.metrics.measure(metric, task);
  }
  private exchange<A, I>(endpoint: string, schema: Schema.Schema<A, I>, extra: Params, formPost: boolean, authenticated = true, seconds = ANSWER_SECONDS) {
    return this.transfer(endpoint, extra, formPost, authenticated, 8, () => undefined, body => {
      const result = Schema.decodeUnknownSync(EnvelopeSchema)(JSON.parse(utf8(body)))['subsonic-response'];
      const status = Schema.decodeUnknownSync(StatusSchema)(result);
      if (status.status !== 'ok') throw protocolError(status.error?.code);
      return Schema.decodeUnknownSync(schema)(result);
    }, seconds);
  }
  private request<A, I>(endpoint: string, schema: Schema.Schema<A, I>, extra: Params = {}, seconds = ANSWER_SECONDS) {
    return this.supports('formPost').pipe(Effect.flatMap(formPost => this.exchange(endpoint, schema, extra, formPost, true, seconds)));
  }
  // Whether a Subsonic server answers at this address, asked without credentials: any Subsonic
  // reply counts, even one refusing the request. Used to pick HTTPS or HTTP before signing in.
  probe() {
    return this.transfer('ping', {}, false, false, 1, () => undefined, body => {
      Schema.decodeUnknownSync(StatusSchema)(Schema.decodeUnknownSync(EnvelopeSchema)(JSON.parse(utf8(body)))['subsonic-response']);
      return true;
    });
  }
  ping() {
    return this.request('ping', StatusSchema).pipe(Effect.map(result => {
      const navidrome = result.type?.toLowerCase() === 'navidrome';
      // Tracks asks the same, so the first visit there needn't ping again.
      this.#native ??= navidrome;
      return { name: navidrome ? 'Navidrome' : 'OpenSubsonic' };
    }));
  }
  albumList(type: AlbumListType, offset: number, size: number, years?: AlbumYears) {
    const count = clamp(size, 1, 500);
    const range: Params = type === 'byYear' && years ? { fromYear: String(clamp(years.fromYear, 0, 9999)), toYear: String(clamp(years.toYear, 0, 9999)) } : {};
    return this.request('getAlbumList2', AlbumsSchema, { type, size: String(count), offset: String(clamp(offset, 0, Number.MAX_SAFE_INTEGER)), ...range }).pipe(Effect.flatMap(result => {
      const albums = result.albumList2.album ?? [];
      // Reject an oversized page rather than silently truncating it.
      return albums.length > count ? Effect.fail(new ServerError('The server returned more albums than requested.')) : Effect.succeed(albums.map(toAlbum));
    }));
  }
  album(id: string) {
    return this.request('getAlbum', AlbumResponseSchema, { id }).pipe(Effect.flatMap(({ album }) => album.id !== id
      ? Effect.fail(new ServerError('The server did not return the requested album. Refresh the library.'))
      : Effect.succeed<AlbumDetail>({ album: toAlbum({ ...album, songCount: album.songCount ?? album.song?.length }), tracks: (album.song ?? []).map(song => toTrack(song, album)), ...discTitles(album.discTitles) })));
  }
  artists() {
    return this.request('getArtists', ArtistsSchema).pipe(Effect.flatMap(result => {
      const artists = (result.artists.index ?? []).flatMap(index => index.artist ?? []);
      return artists.length > 10_000 ? Effect.fail(new ServerError('This library has more than 10,000 artists.')) : Effect.succeed(artists.map(toArtist));
    }));
  }
  artist(id: string) {
    return this.request('getArtist', ArtistResponseSchema, { id }).pipe(Effect.flatMap(({ artist }) => {
      if (artist.id !== id) return Effect.fail(new ServerError('The server did not return the requested artist. Refresh the library.'));
      const detail: ArtistDetail = { artist: toArtist(artist), albums: (artist.album ?? []).map(toAlbum) };
      return detail.albums.length ? Effect.succeed(detail)
        : this.creditedSongs(id, artist.name).pipe(Effect.map(appearsOn => appearsOn.tracks.length ? { ...detail, appearsOn } : detail));
    }));
  }
  // Navidrome lists only the records an artist is the record's artist of (getArtist; unless its
  // Subsonic.ArtistParticipations is on), so a singer heard only on soundtracks has none,
  // and neither has a composer or lyricist. search3
  // finds songs by the artist's name; those whose credits name this artist are kept, by id, so
  // another artist of the same name isn't. Up to 2,000 songs, in the order the server gives them.
  // Their records are put together from the songs, which is all the cards show.
  private creditedSongs(artistId: string, name: string) {
    const page = (offset: number) => this.request('search3', SongPageSchema, {
      query: name, artistCount: '0', albumCount: '0', songCount: '500', songOffset: String(offset),
    }).pipe(Effect.map(result => result.searchResult3.song ?? []));
    return Effect.gen(function* () {
      const songs: Song[] = [];
      while (songs.length < 2000) {
        const next = yield* page(songs.length);
        songs.push(...next);
        if (next.length < 500) break;
      }
      const credited = songs.filter(song => song.artistId === artistId || song.artists?.some(artist => artist.id === artistId)
        || (['composer', 'lyricist'] as const).some(role => contributed(song.contributors, role).some(person => person.id === artistId)));
      const albums = new Map<string, Album>();
      for (const song of credited) {
        if (!song.albumId || albums.has(song.albumId)) continue;
        albums.set(song.albumId, {
          id: song.albumId, name: song.album ?? '', artist: song.displayAlbumArtist || song.artist || 'Unknown artist', artistId: null,
          songCount: credited.filter(other => other.albumId === song.albumId).length, year: song.year ?? null, genre: song.genre || null,
          duration: null, coverArt: song.coverArt || null, starred: false,
        });
      }
      return { albums: [...albums.values()], tracks: credited.map(song => toTrack(song)) };
    });
  }
  private toPlaylist(playlist: Schema.Schema.Type<Schema.Struct<typeof PlaylistFields>>): Playlist {
    return {
      id: playlist.id, name: playlist.name, comment: playlist.comment || null, owner: playlist.owner || null,
      songCount: playlist.songCount ?? 0, duration: playlist.duration ?? 0, coverArt: playlist.coverArt || null,
      // Only the owner can edit a playlist, whatever the server reports.
      readonly: playlist.readonly === true || (playlist.owner !== undefined && playlist.owner.toLowerCase() !== this.auth.username.toLowerCase()),
      changed: playlist.changed || null,
    };
  }
  playlists() {
    return this.request('getPlaylists', PlaylistsSchema).pipe(Effect.map(result => (result.playlists.playlist ?? []).map(playlist => this.toPlaylist(playlist))));
  }
  playlist(id: string) {
    return this.request('getPlaylist', PlaylistResponseSchema, { id }).pipe(Effect.flatMap(({ playlist }) => playlist.id !== id
      ? Effect.fail(new ServerError('The server did not return the requested playlist. Refresh your playlists.'))
      : Effect.succeed<PlaylistDetail>({ playlist: this.toPlaylist(playlist), tracks: (playlist.entry ?? []).map(song => toTrack(song)) })));
  }
  genres() {
    return this.request('getGenres', GenresSchema).pipe(Effect.map(result => (result.genres.genre ?? []).map((genre): Genre => ({
      name: genre.value, songCount: genre.songCount ?? 0, albumCount: genre.albumCount ?? 0,
    }))));
  }
  starred() { return this.request('getStarred2', StarredSchema).pipe(Effect.map(result => toItems(result.starred2))); }
  randomSongs(options: RandomSongOptions) {
    const size = clamp(options.size, 1, 500);
    return this.request('getRandomSongs', RandomSongsSchema, {
      size: String(size), ...(options.genre ? { genre: options.genre } : {}),
      ...(options.fromYear !== undefined ? { fromYear: String(options.fromYear) } : {}), ...(options.toYear !== undefined ? { toYear: String(options.toYear) } : {}),
    }).pipe(Effect.flatMap(result => songList(result.randomSongs.song, size)));
  }
  search(query: string, options: SearchOptions = {}) {
    const pages = searchPages(options);
    const params: Record<string, string> = { query, artistCount: String(pages.artistCount), albumCount: String(pages.albumCount), songCount: String(pages.songCount) };
    // Offsets only when past the top, so a plain search asks what it always has.
    for (const key of ['artistOffset', 'albumOffset', 'songOffset'] as const) if (pages[key]) params[key] = String(pages[key]);
    return this.request('search3', SearchSchema(pages), params).pipe(Effect.map(result => searchResults(toItems(result.searchResult3), pages)));
  }
  // Every track. OpenSubsonic can't sort them: an empty search3 query answers with every song in
  // one fixed order (Navidrome's is the order it first scanned them). Navidrome's own API sorts,
  // so it's used where it's there, and search3 where it isn't.
  tracks(sort: TrackSort, offset: number, size: number, seed = ''): Effect.Effect<TrackPage, Error> {
    const count = clamp(size, 1, 500), start = clamp(offset, 0, Number.MAX_SAFE_INTEGER);
    const scan = this.request('search3', SongPageSchema, {
      query: '""', artistCount: '0', albumCount: '0', songCount: String(count), songOffset: String(start),
    }).pipe(Effect.flatMap(result => songList(result.searchResult3.song, count)), Effect.map((tracks): TrackPage => ({ tracks, sorted: false })));
    // Sorted here when the library is small enough; the server's order when it isn't. A first page
    // reads the library again once it's a minute old; later pages page through the same copy.
    const here = (plainHttp: boolean) => this.everySong(start === 0).pipe(Effect.flatMap(songs => songs
      ? Effect.succeed<TrackPage>({ tracks: sortHere(songs, sort, seed).slice(start, start + count).map(song => toTrack(song)), sorted: true })
      : scan.pipe(Effect.map((page): TrackPage => plainHttp ? { ...page, plainHttp: true } : page))));
    return this.navidrome().pipe(Effect.flatMap(navidrome => !navidrome ? here(false) : this.nativeTracks(sort, start, count, seed).pipe(
      Effect.map((tracks): TrackPage => ({ tracks, sorted: true })),
      Effect.catchIf(error => error instanceof NativeMissing, () => Effect.suspend(() => { this.#native = false; return here(false); })),
      Effect.catchIf(error => error instanceof NativeWithheld, () => here(true)),
    )));
  }
  // Every song through search3, or null past the limit, which is then kept for as long as this
  // connection lasts. The song count, where the server gives it, saves reading a library that's too
  // big. One read at a time; a failed one is tried again by the next page.
  private everySong(refresh: boolean): Effect.Effect<readonly Song[] | null, Error> {
    return Effect.suspend(() => {
      const kept = this.#library;
      if (kept && (kept.songs === null || !refresh || Date.now() - kept.at < LIBRARY_FRESH_MS)) return Effect.succeed(kept.songs);
      if (!this.#reading) {
        const limit = this.options.sortHereLimit ?? SORT_HERE_LIMIT;
        const counted = this.request('getScanStatus', ScanStatusSchema).pipe(
          Effect.map(result => result.scanStatus.count ?? null), Effect.orElseSucceed(() => null));
        const page = (offset: number) => this.request('search3', SongPageSchema, {
          query: '""', artistCount: '0', albumCount: '0', songCount: '500', songOffset: String(offset),
        }).pipe(Effect.map(result => result.searchResult3.song ?? []));
        const read: Effect.Effect<readonly Song[] | null, Error> = Effect.gen(function* () {
          if (limit <= 0) return null;
          const count = yield* counted;
          if (count !== null && count > limit) return null;
          const songs: Song[] = [];
          while (true) {
            const next = yield* page(songs.length);
            songs.push(...next);
            if (songs.length > limit) return null;
            if (next.length < 500) return songs;
          }
        });
        const attempt: Effect.Effect<readonly Song[] | null, Error> = Effect.runSync(Effect.cached(read.pipe(
          Effect.tap(songs => Effect.sync(() => { this.#library = { songs, at: Date.now() }; })),
          Effect.ensuring(Effect.sync(() => { if (this.#reading === attempt) this.#reading = null; })),
        )));
        this.#reading = attempt;
      }
      return this.#reading;
    });
  }
  // Navidrome, as its ping says, until its own API turns out to be missing.
  private navidrome() {
    return this.#native !== null ? Effect.succeed(this.#native) : this.request('ping', StatusSchema).pipe(Effect.map(result => {
      this.#native ??= result.type?.toLowerCase() === 'navidrome';
      return this.#native;
    }));
  }
  private nativeUrl(path: string) {
    const url = new URL(this.baseUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
    return url;
  }
  private nativeTracks(sort: TrackSort, offset: number, size: number, seed: string) {
    const [order, direction] = nativeSorts[sort];
    const url = this.nativeUrl('/api/song');
    url.search = new URLSearchParams({
      _sort: order, _order: direction, _start: String(offset), _end: String(offset + size), missing: 'false', ...(sort === 'random' && seed ? { seed } : {}),
    }).toString();
    const get = (token: string) => this.send('native.song', url.href, { headers: { 'x-nd-authorization': `Bearer ${token}` } }, 8, response => {
      if (response.status === 401) throw new NativeSignedOut('Navidrome did not accept the sign-in. Try again, or sign in again.');
      if (response.status === 404 || (response.status >= 300 && response.status < 400)) throw new NativeMissing('Navidrome\'s own API is not available.');
      if (!response.ok) { const text = `Server returned HTTP ${response.status}. Check the server address and reverse proxy settings.`; throw gatewayDown(response.status) ? new Unreachable(text) : new ServerError(text); }
      // Every answer brings the session token back with a later expiry.
      const fresh = response.headers.get('x-nd-authorization');
      if (fresh) this.#jwt = fresh;
    }, body => Schema.decodeUnknownSync(NativeSongsSchema)(JSON.parse(utf8(body)))).pipe(Effect.catchIf(error => error instanceof Redirected, () => Effect.fail(new NativeMissing('Navidrome\'s own API is not available.'))));
    // An expired session (or a server restarted with a new key) signs in again, once.
    return this.nativeSession().pipe(
      Effect.flatMap(get),
      Effect.catchIf(error => error instanceof NativeSignedOut, () => Effect.suspend(() => { this.#jwt = null; return this.nativeSession().pipe(Effect.flatMap(get)); })),
      Effect.flatMap(songs => songs.length > size ? Effect.fail(new ServerError('The server returned more tracks than requested.'))
        : Effect.succeed(played(sort, songs).map(song => toTrack(fromNative(song))))),
    );
  }
  // One sign-in at a time; a failed one is tried again by the next request.
  private nativeSession(): Effect.Effect<string, Error> {
    return Effect.suspend(() => {
      if (this.#jwt) return Effect.succeed(this.#jwt);
      if (!this.#signingIn) {
        const attempt: Effect.Effect<string, Error> = Effect.runSync(Effect.cached(this.nativeSignIn().pipe(
          Effect.tap(token => Effect.sync(() => { this.#jwt = token; })),
          Effect.ensuring(Effect.sync(() => { if (this.#signingIn === attempt) this.#signingIn = null; })),
        )));
        this.#signingIn = attempt;
      }
      return this.#signingIn;
    });
  }
  private nativeSignIn(): Effect.Effect<string, Error> {
    const missing = () => new NativeMissing('Navidrome\'s own API is not available.');
    // This sends the password itself, not a token made from it. Over plain HTTP it only goes to
    // this computer or its own network, where someone out on the internet can't read it.
    if (new URL(this.baseUrl).protocol === 'http:' && !localAddress(this.baseUrl)) {
      return Effect.fail(new NativeWithheld('Squiggly won\'t send your password to this server without HTTPS.'));
    }
    return this.send('native.login', this.nativeUrl('/auth/login').href, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: this.auth.username, password: this.#password }),
    }, 1, response => {
      // No such route, or a server that signs people in some other way (a proxy's own sign-in,
      // which the Android bridge hands back as the 3xx itself rather than refusing it).
      if ([401, 403, 404, 405].includes(response.status) || (response.status >= 300 && response.status < 400)) throw missing();
      if (!response.ok) throw new ServerError(`Server returned HTTP ${response.status}. Check the server address and reverse proxy settings.`);
    }, body => {
      try { return Schema.decodeUnknownSync(NativeLoginSchema)(JSON.parse(utf8(body))).token; }
      catch { throw missing(); }
    // A redirect is a proxy sending the sign-in to its own (Cloudflare Access, say), which lets
    // only /rest through. The redirect is never followed, so the password stays here.
    }).pipe(Effect.catchIf(error => error instanceof Redirected, () => Effect.fail(missing())));
  }
  star(target: StarTarget, id: string, starred: boolean) {
    const key = { track: 'id', album: 'albumId', artist: 'artistId' }[target];
    this.#library = null;
    return this.request(starred ? 'star' : 'unstar', StatusSchema, { [key]: id }).pipe(Effect.asVoid);
  }
  // Songs, albums, and artists share one id space here, so setRating takes any of them. 0 clears.
  setRating(id: string, rating: number) {
    this.#library = null;
    return this.request('setRating', StatusSchema, { id, rating: String(clamp(rating, 0, 5)) }).pipe(Effect.asVoid);
  }
  createPlaylist(name: string, trackIds: readonly string[]) {
    return this.request('createPlaylist', CreatedPlaylistSchema, { name, songId: trackIds }).pipe(Effect.flatMap(result => result.playlist
      ? Effect.succeed(this.toPlaylist(result.playlist))
      : Effect.fail(new ServerError('The playlist was created, but the server did not return it. Refresh your playlists.'))));
  }
  // Editing someone else's playlist, or a smart or imported one, fails with a playlist-specific message.
  private editPlaylist(endpoint: string, params: Params) {
    return this.request(endpoint, StatusSchema, params).pipe(Effect.asVoid, Effect.mapError(error =>
      error instanceof ServerError && error.code !== undefined && playlistEditMessages[error.code] ? new ServerError(playlistEditMessages[error.code], error.code) : error));
  }
  addToPlaylist(playlistId: string, trackIds: readonly string[]) { return this.editPlaylist('updatePlaylist', { playlistId, songIdToAdd: trackIds }); }
  updatePlaylist(playlistId: string, changes: { name?: string; comment?: string }) {
    return this.editPlaylist('updatePlaylist', {
      playlistId, ...(changes.name !== undefined ? { name: changes.name } : {}), ...(changes.comment !== undefined ? { comment: changes.comment } : {}),
    });
  }
  removeFromPlaylist(playlistId: string, indexes: readonly number[]) {
    return this.editPlaylist('updatePlaylist', { playlistId, songIndexToRemove: [...new Set(indexes)].map(index => String(clamp(index, 0, Number.MAX_SAFE_INTEGER))) });
  }
  // createPlaylist with an ID replaces the playlist's songs, which is the only way to reorder them.
  reorderPlaylist(playlistId: string, trackIds: readonly string[]) {
    return trackIds.length > 5000 ? Effect.fail(new ServerError('Playlists can hold at most 5,000 songs.'))
      : this.editPlaylist('createPlaylist', { playlistId, songId: trackIds });
  }
  deletePlaylist(playlistId: string) { return this.editPlaylist('deletePlaylist', { id: playlistId }); }
  // Accepts a song, album or artist ID. Servers without similarity data return no songs.
  similarSongs(id: string, count: number) {
    const size = clamp(count, 1, 200);
    return this.request('getSimilarSongs', SimilarSongsSchema, { id, count: String(size) }, SIMILAR_SECONDS).pipe(Effect.flatMap(result => songList(result.similarSongs.song, size)));
  }
  // topSongsByArtistId looks songs up by artist ID. Other servers only match by name, so this
  // resolves the name first and keeps songs by that artist; it degrades to no songs.
  topSongs(artistId: string, count: number) {
    const size = clamp(count, 1, 200);
    const top = (params: Params) => this.request('getTopSongs', TopSongsSchema, { ...params, count: String(size) }).pipe(Effect.flatMap(result => songList(result.topSongs.song, size)));
    // Only the name is needed, so not artist(), which looks for an artist without records' songs too.
    return this.supports('topSongsByArtistId').pipe(Effect.flatMap(byId => byId ? top({ id: artistId }) : this.request('getArtist', ArtistResponseSchema, { id: artistId }).pipe(
      Effect.flatMap(({ artist }) => artist.id === artistId ? top({ artist: artist.name }) : Effect.succeed<Track[]>([])),
      Effect.map(tracks => tracks.filter(track => !track.artistId || track.artistId === artistId)),
      Effect.catchAll(() => Effect.succeed<Track[]>([])),
    )));
  }
  // Server lyrics (embedded or sidecar .lrc) come first. LRCLIB is contacted only when lookup
  // is true and the server has none; it receives the song's title, artist, album and duration.
  lyrics(query: LyricsQuery, lookup: boolean) {
    // songLyrics version 2 adds word cues when asked for them (enhanced=true).
    const structured = Effect.all([this.supports('songLyrics'), this.supports('songLyrics', 2)]);
    const server = structured.pipe(Effect.flatMap(([v1, v2]) => v1 || v2
      ? this.request('getLyricsBySongId', LyricsListSchema, v2 ? { id: query.id, enhanced: 'true' } : { id: query.id })
        .pipe(Effect.map(result => structuredLyrics(result.lyricsList.structuredLyrics ?? [])))
      : this.request('getLyrics', LegacyLyricsSchema, { artist: query.artist, title: query.title }).pipe(Effect.map((result): Lyrics | null => {
        const parsed = result.lyrics?.value ? parseLrc(result.lyrics.value) : null;
        return parsed && { ...timeWords(parsed), source: 'server' };
      }))),
    // An unknown song simply has no server lyrics.
    Effect.catchIf(error => error instanceof ServerError && error.code === 70, () => Effect.succeed(null)));
    return server.pipe(Effect.flatMap(found => found || !lookup ? Effect.succeed(found) : this.metrics.measure('lyrics.lrclib', lrclibLyrics(query, this.lrclib))));
  }
  // Now playing when a song starts; a play count and scrobble when it finishes.
  // `at` is when the play finished (epoch ms), for plays that waited while the server was away.
  reportPlay(trackId: string, event: 'started' | 'finished', at?: number) {
    return this.request('scrobble', StatusSchema, event === 'started' ? { id: trackId, submission: 'false' } : { id: trackId, submission: 'true', time: String(at ?? Date.now()) }).pipe(Effect.asVoid);
  }
  private toSavedQueue(queue: QueueValue, index: number): SavedQueue | null {
    const tracks = (queue.entry ?? []).map(song => toTrack(song));
    if (!tracks.length) return null;
    // An unknown current song restarts the queue rather than resuming the wrong song mid-way.
    const known = index >= 0 && index < tracks.length;
    return {
      tracks, currentIndex: known ? index : 0, positionSeconds: known ? (queue.position ?? 0) / 1000 : 0,
      changed: queue.changed || null, changedBy: queue.changedBy || null,
    };
  }
  savedQueue(): Effect.Effect<SavedQueue | null, Error> {
    return this.supports('indexBasedQueue').pipe(Effect.flatMap(byIndex => byIndex
      ? this.request('getPlayQueueByIndex', QueueByIndexSchema).pipe(Effect.map(({ playQueueByIndex: queue }) => this.toSavedQueue(queue, queue.currentIndex ?? 0)))
      : this.request('getPlayQueue', QueueSchema).pipe(Effect.map(({ playQueue: queue }) => queue
        ? this.toSavedQueue(queue, queue.current === undefined ? 0 : (queue.entry ?? []).findIndex(song => song.id === String(queue.current)))
        : null)),
    ), Effect.catchIf(error => error instanceof ServerError && error.code === 70, () => Effect.succeed(null)));
  }
  // An empty list clears the saved queue. indexBasedQueue keeps duplicate songs distinct.
  saveQueue(trackIds: readonly string[], currentIndex: number, positionSeconds: number) {
    if (trackIds.length > 1000) return Effect.fail(new ServerError('The queue is too long to save. Queues of up to 1,000 songs are saved.'));
    const index = clamp(currentIndex, 0, Math.max(0, trackIds.length - 1));
    const position = String(Math.round(Number.isFinite(positionSeconds) ? Math.max(0, positionSeconds) * 1000 : 0));
    return this.supports('indexBasedQueue').pipe(Effect.flatMap(byIndex => this.request(byIndex ? 'savePlayQueueByIndex' : 'savePlayQueue', StatusSchema, !trackIds.length ? {}
      : byIndex ? { id: trackIds, currentIndex: String(index), position } : { id: trackIds, current: trackIds[index], position })), Effect.asVoid);
  }
  coverArt(id: string, size: number) {
    return this.supports('formPost').pipe(Effect.flatMap(formPost => this.transfer('getCoverArt', { id, size: String(clamp(size, 32, 1200)) }, formPost, true, 6, response => {
      // Failures arrive as a JSON envelope with HTTP 200. Its text is never forwarded.
      const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
      if (!coverTypes.has(contentType)) throw new ServerError('Cover art is not available.');
      return contentType;
    }, (body, contentType) => ({ contentType, bytes: body }))));
  }
  // The authenticated getCoverArt address without id and size, for the Android app's native
  // cover proxy, which adds both. Like streamLocation, it must stay out of the page's components.
  coverArtBase() {
    const location = this.endpointUrl('getCoverArt');
    location.search = this.params().toString();
    return location.href;
  }
  // Requests the original stream, but the UI does not claim the server honored it.
  // The location carries credentials and must stay inside the desktop and audio processes.
  // Browsers that cannot decode the original (ALAC, some DSD) ask for a 320 kbps MP3 instead, and
  // the desktop asks for a smaller MP3 on a slow connection (Settings › Streaming quality).
  streamLocation(id: string, format: 'raw' | 'mp3' = 'raw', kbps = 320) {
    const location = this.endpointUrl('stream');
    location.search = this.params(format === 'raw' ? { id, format } : { id, format, maxBitRate: String(kbps) }).toString();
    return location.href;
  }
  playable(track: Track): PlayableTrack { return { track, location: this.streamLocation(track.id) }; }
  // The original file (format=raw), to keep on the desktop. The caller reads the body. Errors are
  // the connector's own: no failure carries the address, which carries credentials. Subsonic
  // failures arrive as a JSON or XML envelope with HTTP 200, so text of any kind is refused.
  async original(id: string, signal: AbortSignal): Promise<Response> {
    const response = await (this.options.fetch ?? fetch)(this.streamLocation(id, 'raw'), { signal, redirect: 'error' })
      .catch(error => { throw signal.aborted ? new ServerError('Keeping was stopped.') : fetchFailure(error); });
    const text = `Server returned HTTP ${response.status}. Check the server address and reverse proxy settings.`;
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    const refused = !response.ok ? (gatewayDown(response.status) ? new Unreachable(text) : new HttpError(text, response.status))
      : !response.body ? new ServerError('Server returned an empty response.')
      : type.startsWith('text/') || type === 'application/json' || type === 'application/xml' ? new ServerError('The server sent an error instead of the song.') : null;
    if (refused) { await response.body?.cancel().catch(() => {}); throw refused; }
    return response;
  }
  // An artist's biography, links and similar artists, as the server's agents found them.
  artistInfo(artistId: string) {
    return this.request('getArtistInfo2', ArtistInfoSchema, { id: artistId, count: '20' }).pipe(Effect.map(({ artistInfo2: info }): ArtistInfo => {
      const seen = new Set<string>();
      return {
        biography: info.biography ? plainText(info.biography) : null,
        musicBrainzId: info.musicBrainzId?.trim() || null,
        lastFmUrl: webAddress(info.lastFmUrl),
        images: { small: webAddress(info.smallImageUrl), medium: webAddress(info.mediumImageUrl), large: webAddress(info.largeImageUrl) },
        similar: (info.similarArtist ?? []).flatMap(artist => {
          const name = artist.name.trim();
          if (!artist.id || !name || artist.id === artistId || seen.has(artist.id)) return [];
          seen.add(artist.id);
          return [{ id: artist.id, name }];
        }),
      };
    }));
  }
  songsByGenre(genre: string, offset: number, size: number) {
    const count = clamp(size, 1, 500);
    return this.request('getSongsByGenre', SongsByGenreSchema, { genre, count: String(count), offset: String(clamp(offset, 0, Number.MAX_SAFE_INTEGER)) })
      .pipe(Effect.flatMap(result => songList(result.songsByGenre.song, count)));
  }
  // What other accounts are playing. The server lists every account's players, this one's too;
  // those are left out, and so is a song someone has on two players at once.
  nowPlaying() {
    const self = this.auth.username.toLowerCase();
    return this.request('getNowPlaying', NowPlayingSchema).pipe(Effect.map(({ nowPlaying }): NowPlayingEntry[] => {
      const seen = new Set<string>();
      return (nowPlaying?.entry ?? []).flatMap(entry => {
        const username = entry.username?.trim();
        if (!username || username.toLowerCase() === self || seen.has(`${username}\n${entry.id}`)) return [];
        seen.add(`${username}\n${entry.id}`);
        return [{ username, track: toTrack(entry) }];
      });
    }));
  }
  // A public link to songs, a record, or a playlist. Without an expiry the server picks one.
  createShare(ids: readonly string[], description?: string | null, expiresAt?: number | null) {
    return this.request('createShare', SharesSchema, {
      id: ids, ...(description?.trim() ? { description: description.trim() } : {}),
      ...(expiresAt ? { expires: String(Math.round(expiresAt)) } : {}),
    }).pipe(Effect.mapError(shareError), Effect.flatMap(result => {
      const share = result.shares?.share?.[0];
      const made = share && toShare(share);
      return made ? Effect.succeed(made) : Effect.fail(new ServerError('The server made the share but did not return its link. See Settings, Shares.'));
    }));
  }
  // Shares without a usable web address are left out.
  shares() {
    return this.request('getShares', SharesSchema).pipe(Effect.mapError(shareError),
      Effect.map(result => (result.shares?.share ?? []).flatMap(share => toShare(share) ?? [])));
  }
  deleteShare(id: string) { return this.request('deleteShare', StatusSchema, { id }).pipe(Effect.mapError(shareError), Effect.asVoid); }
  // The server's internet radio stations, in its order. A station whose stream isn't an http(s)
  // address is left out, as is one whose id is too long to queue (stationTrack); a home page
  // that isn't one is unknown.
  radioStations(): Effect.Effect<StationSource[], Error> {
    return this.request('getInternetRadioStations', RadioStationsSchema).pipe(Effect.map(result => {
      const stations = new Map<string, StationSource>();
      for (const station of result.internetRadioStations.internetRadioStation ?? []) {
        const streamUrl = webAddress(station.streamUrl);
        if (!streamUrl || station.id.length > STATION_ID_MAX || stations.has(station.id)) continue;
        stations.set(station.id, {
          id: station.id, name: station.name?.trim() || 'Untitled station', streamUrl,
          homePageUrl: webAddress(station.homePageUrl ?? station.homepageUrl),
        });
      }
      this.#stations = new Map([...stations.values()].map(station => [station.id, station.streamUrl]));
      return [...stations.values()];
    }));
  }
  // A station's stream address, from the last station list, or from a fresh one when this client
  // hasn't listed the stations (or the station is new). It must stay where streamLocation's does.
  stationLocation(id: string): Effect.Effect<string, Error> {
    return Effect.suspend(() => {
      const known = this.#stations.get(id);
      if (known) return Effect.succeed(known);
      return this.radioStations().pipe(Effect.flatMap(() => {
        const found = this.#stations.get(id);
        return found ? Effect.succeed(found) : Effect.fail(new ServerError('This station is no longer on the server. Refresh the stations and try again.'));
      }));
    });
  }
  // The same, without asking the server: for the Android bridge, which builds the native queue
  // synchronously. Null when the station list hasn't been read.
  knownStationLocation(id: string): string | null { return this.#stations.get(id) ?? null; }
}

// Where to sign in: `ready` with the connection to use, or `plain-http` when an address typed
// without a scheme answered only over HTTP. Nothing is signed in to then: the caller asks the
// person, and connects again to `url`, with http:// written out, if they agree.
export type ServerAddress = { type: 'ready'; connection: Connection } | Extract<ConnectOutcome, { type: 'plain-http' }>;

// The address to sign in at: as typed, or, typed without a scheme, HTTPS where a server answers.
// That's asked without credentials, so the password only goes to an address that answered. An
// untrusted certificate is an error, never a reason to try HTTP. Otherwise HTTP is asked, and
// only offered: someone on the network could block HTTPS to get the password sent in the clear.
export function resolveServerAddress(connection: Connection, client: (connection: Connection) => SubsonicClient): Effect.Effect<ServerAddress, Error> {
  if (hasScheme(connection.url)) return Effect.succeed({ type: 'ready', connection });
  const [secure, plain] = serverUrlCandidates(connection.url);
  const probe = (url: string) => Effect.either(Effect.try(() => client({ ...connection, url })).pipe(Effect.flatMap(candidate => candidate.probe())));
  return Effect.gen(function* () {
    const attempt = yield* probe(secure);
    if (Either.isRight(attempt)) return { type: 'ready', connection: { ...connection, url: secure } } satisfies ServerAddress;
    if (attempt.left instanceof CertificateError) return yield* Effect.fail(attempt.left);
    if (Either.isRight(yield* probe(plain))) return { type: 'plain-http', url: plain } satisfies ServerAddress;
    return yield* Effect.fail(new Error(`No Navidrome server answered at ${connection.url.trim()} over HTTPS or HTTP. Check the address and your connection.`));
  });
}

export type LibraryMethod = Exclude<keyof LibraryApi, 'coverUrl'>;
type LibraryValue<K extends LibraryMethod> = Awaited<ReturnType<LibraryApi[K]>> extends Result<infer T> ? T : never;
interface LibraryEntry<A, R> {
  schema: Schema.Schema<A, any>;
  run(client: SubsonicClient, args: A): Effect.Effect<R, Error>;
  tracks(value: R): readonly Track[];
}
const entry = <A, I, R>(schema: Schema.Schema<A, I>, run: (client: SubsonicClient, args: A) => Effect.Effect<R, Error>, tracks: (value: R) => readonly Track[] = () => []): LibraryEntry<A, R> => ({ schema, run, tracks });
const library = {
  albums: entry(LibraryRequestSchemas.albums, (client, [type, offset, size, years]) => client.albumList(type, offset, size, years)),
  album: entry(LibraryRequestSchemas.album, (client, [id]) => client.album(id), value => value.tracks),
  artists: entry(LibraryRequestSchemas.artists, client => client.artists()),
  artist: entry(LibraryRequestSchemas.artist, (client, [id]) => client.artist(id), value => value.appearsOn?.tracks ?? []),
  playlists: entry(LibraryRequestSchemas.playlists, client => client.playlists()),
  playlist: entry(LibraryRequestSchemas.playlist, (client, [id]) => client.playlist(id), value => value.tracks),
  genres: entry(LibraryRequestSchemas.genres, client => client.genres()),
  starred: entry(LibraryRequestSchemas.starred, client => client.starred(), value => value.tracks),
  randomSongs: entry(LibraryRequestSchemas.randomSongs, (client, [options]) => client.randomSongs(options), value => value),
  tracks: entry(LibraryRequestSchemas.tracks, (client, [sort, offset, size, seed]) => client.tracks(sort, offset, size, seed), value => value.tracks),
  search: entry(LibraryRequestSchemas.search, (client, [query, options]) => client.search(query, options), value => value.tracks),
  star: entry(LibraryRequestSchemas.star, (client, [target, id, starred]) => client.star(target, id, starred)),
  createPlaylist: entry(LibraryRequestSchemas.createPlaylist, (client, [name, trackIds]) => client.createPlaylist(name, trackIds)),
  addToPlaylist: entry(LibraryRequestSchemas.addToPlaylist, (client, [playlistId, trackIds]) => client.addToPlaylist(playlistId, trackIds)),
  updatePlaylist: entry(LibraryRequestSchemas.updatePlaylist, (client, [playlistId, changes]) => client.updatePlaylist(playlistId, changes)),
  removeFromPlaylist: entry(LibraryRequestSchemas.removeFromPlaylist, (client, [playlistId, indexes]) => client.removeFromPlaylist(playlistId, indexes)),
  reorderPlaylist: entry(LibraryRequestSchemas.reorderPlaylist, (client, [playlistId, trackIds]) => client.reorderPlaylist(playlistId, trackIds)),
  deletePlaylist: entry(LibraryRequestSchemas.deletePlaylist, (client, [playlistId]) => client.deletePlaylist(playlistId)),
  similarSongs: entry(LibraryRequestSchemas.similarSongs, (client, [id, count]) => client.similarSongs(id, count), value => value),
  topSongs: entry(LibraryRequestSchemas.topSongs, (client, [artistId, count]) => client.topSongs(artistId, count), value => value),
  lyrics: entry(LibraryRequestSchemas.lyrics, (client, [query, lookup]) => client.lyrics(query, lookup)),
  reportPlay: entry(LibraryRequestSchemas.reportPlay, (client, [trackId, event]) => client.reportPlay(trackId, event)),
  savedQueue: entry(LibraryRequestSchemas.savedQueue, client => client.savedQueue(), value => value?.tracks ?? []),
  saveQueue: entry(LibraryRequestSchemas.saveQueue, (client, [trackIds, currentIndex, position]) => client.saveQueue(trackIds, currentIndex, position)),
  rate: entry(LibraryRequestSchemas.rate, (client, [, id, rating]) => client.setRating(id, rating)),
  artistInfo: entry(LibraryRequestSchemas.artistInfo, (client, [artistId]) => client.artistInfo(artistId)),
  songsByGenre: entry(LibraryRequestSchemas.songsByGenre, (client, [genre, offset, size]) => client.songsByGenre(genre, offset, size), value => value),
  nowPlaying: entry(LibraryRequestSchemas.nowPlaying, client => client.nowPlaying()),
  createShare: entry(LibraryRequestSchemas.createShare, (client, [ids, description, expiresAt]) => client.createShare(ids, description, expiresAt)),
  shares: entry(LibraryRequestSchemas.shares, client => client.shares()),
  deleteShare: entry(LibraryRequestSchemas.deleteShare, (client, [id]) => client.deleteShare(id)),
  // Stream addresses stay here. The station tracks let the desktop queue a station by its id.
  radioStations: entry(LibraryRequestSchemas.radioStations, client => client.radioStations().pipe(
    Effect.map(stations => stations.map(({ id, name, homePageUrl }): RadioStation => ({ id, name, homePageUrl })))), value => value.map(stationTrack)),
} satisfies { [K in LibraryMethod]: LibraryEntry<any, LibraryValue<K>> };
export const libraryMethods = Object.keys(library) as LibraryMethod[];
export const isLibraryMethod = (method: string): method is LibraryMethod => Object.hasOwn(library, method);

// Every track in an answer to method, as libraryCall gives them (for an answer kept on the device).
export const libraryTracks = (method: LibraryMethod, value: unknown): readonly Track[] => (library[method] as LibraryEntry<unknown, unknown>).tracks(value);

// Decodes positional LibraryApi arguments from an untrusted caller and runs the matching
// connector request. `tracks` lists every track in the value, for callers that queue by ID.
export function libraryCall(client: SubsonicClient, method: LibraryMethod, args: unknown): Effect.Effect<{ value: unknown; tracks: readonly Track[] }, Error> {
  const { schema, run, tracks } = library[method] as LibraryEntry<unknown, unknown>;
  return Schema.decodeUnknown(schema)(args).pipe(
    Effect.mapError(() => new Error('Invalid library request.')),
    Effect.flatMap(decoded => run(client, decoded)),
    Effect.map(value => ({ value, tracks: tracks(value) })),
  );
}
