import { useEffect, useState, type ReactNode } from 'react';
import type { Track } from '../../../../../packages/core/contracts';
import { configApi } from './config';
import { api, onLibraryReset } from './library';
import { LitPage } from './litPage';
import { isQuiet, type Palette, picturePaletteOf } from './palette';
import { useActiveTheme, themePalette } from './theme';

// The listener's own picture of an artist, from <config>/artists on the desktop or on the browser
// build's host. The Android app and the website's demo have no such folder.
// `width` asks for a smaller copy where the host can make one (the desktop can).
const changed = new Map<string, number>();
// Artists found to have no picture of the listener's, so a wall of them doesn't ask again.
const without = new Set<string>();
// Those whose picture is the blank one: none is wanted, not even the server's (isPlain).
const blank = new Set<string>();
// Decoded local artist photos cached by name, so revisiting Home or an artist renders without jumping.
const seenPhotos = new Map<string, Seen>();
onLibraryReset(() => { without.clear(); blank.clear(); seenPhotos.clear(); });
export const hasNoPicture = (name: string) => without.has(name);
export const wantsNoPicture = (name: string) => blank.has(name);
export const noPicture = (name: string) => { without.add(name); seenPhotos.delete(name); };
export const blankPicture = (name: string) => { noPicture(name); blank.add(name); };
export function pictureUrl(name: string, width?: number): string | null {
  if (window.squigglyAndroid || window.squigglyDirect) return null;
  // A picture changed while the app runs gets a new address, or the page would keep the old one.
  const query = new URLSearchParams({ ...(width ? { width: String(width) } : {}), ...(changed.has(name) ? { v: String(changed.get(name)) } : {}) });
  if (window.squiggly) return `squiggly-art://artist/${encodeURIComponent(name)}${query.size ? `?${query}` : ''}`;
  query.set('name', name);
  return `/api/artist-picture?${query}`;
}

// A picture one pixel wide says to show none, not even the server's (often a film's poster).
export const isPlain = (image: HTMLImageElement) => image.naturalWidth <= 1;

class Blank extends Error {}
export type Seen = { url: string; palette: Palette | null };
async function see(url: string): Promise<Seen> {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = url;
  await image.decode();
  if (isPlain(image)) throw new Blank('No picture is wanted.');
  let palette: Palette | null = null;
  try { palette = picturePaletteOf(image); } catch { /* The picture still shows; the page keeps the room's colours. */ }
  return { url, palette };
}

// The colours a page takes from one sleeve. Null while it's read, when it can't be, and under a
// theme with colours of its own, which keeps them.
function useSleevePalette(coverArt: string | null): Palette | null {
  const fixed = themePalette(useActiveTheme()) !== null;
  const [seen, setSeen] = useState<{ id: string; palette: Palette | null } | null>(null);
  useEffect(() => {
    if (!coverArt) return;
    let live = true;
    void see(api.coverUrl(coverArt, 300)).then(({ palette }) => { if (live) setSeen({ id: coverArt, palette }); }, () => undefined);
    return () => { live = false; };
  }, [coverArt]);
  return !fixed && seen && seen.id === coverArt ? seen.palette : null;
}

// A page in the colour of one record's sleeve.
export function SleeveRoom({ coverArt, children }: { coverArt: string | null; children: ReactNode }) {
  return <LitPage className="record-page" palette={useSleevePalette(coverArt)}>{children}</LitPage>;
}

// Sleeves side by side need a few to read as a banner; one or two stretched that wide don't.
const STRIP = 3, STRIP_MOST = 5;
const stripOf = (covers: readonly (string | null | undefined)[]) => [...new Set(covers.filter((id): id is string => !!id))].slice(0, STRIP_MOST);

// One sleeve in a strip. One that can't be shown leaves its room to the others.
export function StripSleeve({ id, size = 600, onFail }: { id: string; size?: number; onFail?: () => void }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <img src={api.coverUrl(id, size)} alt="" loading="lazy" decoding="async" onError={() => { setFailed(true); onFail?.(); }} />;
}
// A sleeve for each record these songs are on: songs carry covers of their own, which look the same.
export function sleevesOf(tracks: readonly Track[]): string[] {
  const records = new Map<string, string>();
  for (const track of tracks) if (track.coverArt && !records.has(track.albumId ?? track.album ?? track.id)) records.set(track.albumId ?? track.album ?? track.id, track.coverArt);
  return [...records.values()];
}

// Tracks failed cover ids in a sleeve strip so a strip whose images all fail collapses cleanly.
function useLiveStrip(covers: readonly (string | null | undefined)[]) {
  const strip = stripOf(covers);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const markFailed = (id: string) => setFailed(prev => prev.has(id) ? prev : new Set([...prev, id]));
  const live = strip.filter(id => !failed.has(id));
  return { strip, live, markFailed };
}

// A page under a strip of sleeves, in the first one's colour (a genre's).
export function StripRoom({ covers, children }: { covers: readonly (string | null | undefined)[]; children: ReactNode }) {
  const { strip, live, markFailed } = useLiveStrip(covers);
  return <LitPage palette={useSleevePalette(live[0] ?? strip[0] ?? null)}>
    {strip.length >= STRIP && live.length > 0 && <div className="lit-banner with-strip">{live.map(id => <StripSleeve key={id} id={id} onFail={() => markFailed(id)} />)}</div>}
    {children}
  </LitPage>;
}

// The listener's picture of an artist: undefined while it's looked for, null when there is none.
// Cached photos and known-absent artists resolve synchronously on mount to avoid layout jumps.
function usePhoto(name: string | null, version = 0): Seen | null | undefined {
  const cached: Seen | null | undefined = !name || !pictureUrl(name) || hasNoPicture(name) ? null : seenPhotos.get(name);
  const [found, setFound] = useState<{ name: string | null; version: number; photo: Seen | null } | null>(null);
  useEffect(() => {
    const url = name ? pictureUrl(name) : null;
    if (!url || hasNoPicture(name!)) { setFound({ name, version, photo: null }); return; }
    if (version === 0 && seenPhotos.has(name!)) { setFound({ name, version, photo: seenPhotos.get(name!)! }); return; }
    let live = true;
    void see(url).then(photo => {
      if (name) seenPhotos.set(name, photo);
      if (live) setFound({ name, version, photo });
    }, error => {
      if (name) (error instanceof Blank ? blankPicture : noPicture)(name);
      if (live) setFound({ name, version, photo: null });
    });
    return () => { live = false; };
  }, [name, version]);
  if (found && found.name === name && found.version === version) return found.photo;
  return version === 0 ? cached : undefined;
}

// Home, in the colour of whoever leads it: their picture's, or the sleeve's when there is no
// picture or no colour in it.
export function LeadRoom({ name, coverArt, className, children }: { name: string | null; coverArt: string | null; className: string; children(photo: Seen | null | undefined): ReactNode }) {
  const fixed = themePalette(useActiveTheme()) !== null;
  const photo = usePhoto(name);
  const quiet = photo === null || (!!photo && (!photo.palette || isQuiet(photo.palette)));
  const sleeve = useSleevePalette(quiet ? coverArt : null);
  return <LitPage className={className} palette={fixed ? null : quiet ? sleeve : photo?.palette ?? null}>{children(photo)}</LitPage>;
}

// An artist's page under their picture, in its colour. Without a picture, their sleeves make the
// banner.
export function ArtistRoom({ name, covers, children }: { name: string; covers: readonly (string | null | undefined)[]; children: ReactNode }) {
  const fixed = themePalette(useActiveTheme()) !== null;
  const [version, setVersion] = useState(0);
  const photo = usePhoto(name, version);
  const [problem, setProblem] = useState<string | null>(null);
  const { strip, live, markFailed } = useLiveStrip(covers);
  const sleeve = useSleevePalette(photo === null ? live[0] ?? strip[0] ?? null : null);
  const change = async () => {
    setProblem(null);
    try {
      const result = await configApi!.chooseArtistPicture(name);
      if (!result.ok) setProblem(result.error); else if (result.value) { without.delete(name); blank.delete(name); seenPhotos.delete(name); changed.set(name, Date.now()); setVersion(v => v + 1); }
    } catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
  };
  const button = configApi && photo !== undefined && <button type="button" className="artist-picture-change" onClick={() => void change()}>{photo ? 'Change picture' : 'Add a picture'}</button>;
  const hasStrip = photo === null && strip.length >= STRIP && live.length > 0;
  const banner = !!photo || hasStrip;
  return <LitPage className="artist-page" palette={fixed ? null : photo ? photo.palette : sleeve}>
    {banner ? <div className={`lit-banner ${photo ? 'with-photo' : 'with-strip'}`}>
      {photo ? <img key={photo.url} className="artist-photo" src={photo.url} alt="" />
        : live.map(id => <StripSleeve key={id} id={id} onFail={() => markFailed(id)} />)}
      {button}
    </div> : button}
    {problem && <p className="note" role="alert">{problem}</p>}
    {children}
  </LitPage>;
}
