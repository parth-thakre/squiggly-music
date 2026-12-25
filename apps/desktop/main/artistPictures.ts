import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

// The listener's own pictures of artists: <config>/artists/<artist name>.jpg. Nothing is looked up
// online; the folder is the whole source. File names can't hold every character an artist's name
// can ("AC/DC", "*NSYNC"), so names are compared by their letters and digits alone.
const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' };
export const PICTURE_EXTENSIONS = Object.keys(TYPES).map(extension => extension.slice(1));
const PICTURE_LIMIT = 20 * 1024 * 1024;
export const artistKey = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// The files that name this artist. Only names the folder itself lists are ever returned, so what
// the page asks for can't reach outside it.
export async function artistPictureFiles(dir: string, name: string): Promise<string[]> {
  const key = artistKey(name);
  if (!key) return [];
  let files: string[];
  try { files = await readdir(dir); } catch { return []; }
  return files.filter(file => {
    const extension = extname(file);
    return !file.startsWith('.') && extension.toLowerCase() in TYPES && artistKey(file.slice(0, -extension.length)) === key;
  }).sort().map(file => join(dir, file));
}

export async function artistPicture(dir: string, name: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null> {
  for (const file of await artistPictureFiles(dir, name)) {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > PICTURE_LIMIT) continue;
      return { bytes: new Uint8Array(await readFile(file)), contentType: TYPES[extname(file).toLowerCase()] };
    } catch { /* Unreadable, or gone since it was listed: the next one. */ }
  }
  return null;
}

// Copies a picture in under the artist's name. `discard` takes the ones it replaces.
export async function setArtistPicture(dir: string, name: string, from: string, discard: (file: string) => Promise<void>): Promise<void> {
  const extension = extname(from).toLowerCase();
  if (!artistKey(name)) throw new Error('This artist has no name to save a picture under.');
  if (!(extension in TYPES)) throw new Error('Choose a JPEG, PNG, WebP, or AVIF picture.');
  if ((await stat(from)).size > PICTURE_LIMIT) throw new Error(`Choose a picture under ${PICTURE_LIMIT / 1024 / 1024} MB.`);
  await mkdir(dir, { recursive: true });
  // Read before anything is discarded: the chosen file may be the one being replaced.
  const old = await artistPictureFiles(dir, name);
  if (old.includes(from)) return;
  for (const file of old) await discard(file);
  // Windows refuses these characters, and a trailing dot or space.
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[. ]+$/, '') || artistKey(name);
  await copyFile(from, join(dir, safe + extension));
}
