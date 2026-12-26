import { copyFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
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
  try { files = (await readdir(dir, { withFileTypes: true })).filter(item => !item.isDirectory()).map(item => item.name); } catch { return []; }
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
// The new file is staged first and old ones are only discarded after it is safely in place.
export async function setArtistPicture(dir: string, name: string, from: string, discard: (file: string) => Promise<void>): Promise<void> {
  const extension = extname(from).toLowerCase();
  const key = artistKey(name);
  if (!key) throw new Error('This artist has no name to save a picture under.');
  if (!(extension in TYPES)) throw new Error('Choose a JPEG, PNG, WebP, or AVIF picture.');
  const source = await stat(from);
  if (!source.isFile()) throw new Error('Choose a picture file.');
  if (source.size > PICTURE_LIMIT) throw new Error(`Choose a picture under ${PICTURE_LIMIT / 1024 / 1024} MB.`);
  await mkdir(dir, { recursive: true });
  // Read before anything is moved: the chosen file may be the one being replaced.
  const old = await artistPictureFiles(dir, name);
  if (old.includes(from)) return;
  // Windows refuses these characters, a trailing dot or space, and its device names ("Con", "Aux.1"). A
  // leading dot (".38 Special") would hide the file. Keep the full alphanumeric key
  // intact so artistPictureFiles can always find the saved file again.
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  const trimmed = cleaned.slice(0, 120).replace(/[. ]+$/, '');
  const safe = artistKey(trimmed) === key ? trimmed : artistKey(cleaned) === key && cleaned.length <= 240 ? cleaned : key.slice(0, 240);
  const reserved = /^(con|prn|aux|nul|(com|lpt)[\d¹²³]) *(\.|$)/i.test(safe);
  if (artistKey(safe) !== key) throw new Error('This artist name is too long to save a picture under.');
  const dest = join(dir, (reserved ? '_' : '') + safe + extension);
  const staged = join(dir, `.tmp-${randomUUID()}${extension}`);
  await copyFile(from, staged);
  const moved: { original: string; backup: string }[] = [];
  try {
    for (const file of old) {
      const backup = join(dir, `.old-${randomUUID()}${extname(file)}`);
      await rename(file, backup);
      moved.push({ original: file, backup });
    }
    await rename(staged, dest);
  } catch (error) {
    await unlink(staged).catch(() => undefined);
    for (const { original, backup } of moved.reverse()) await rename(backup, original).catch(() => undefined);
    throw error;
  }
  for (const { backup } of moved) {
    // One that can't go to the trash stays beside the new one, under its hidden name.
    await discard(backup).catch(() => undefined);
  }
}
