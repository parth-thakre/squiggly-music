import { createHash } from 'node:crypto';
import { readdir, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

// What the caches kept per account share (answerStore.ts, lyricsCache.ts, coverCache.ts): one
// folder for the account signed in, with files named by a hash, the least recently shown going first.
const TOUCH_AFTER_MS = 3_600_000;
const STAT_BATCH = 32;

export const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

export async function removeOtherAccounts(base: string, name: string) {
  for (const other of await readdir(base).catch(() => [] as string[])) {
    if (other !== name) await rm(join(base, other), { recursive: true, force: true }).catch(() => undefined);
  }
}

export const jsonFiles = async (folder: string) => (await readdir(folder).catch(() => [] as string[])).filter(file => file.endsWith('.json'));

// Shown again: last to be removed, without hammering NTFS/ext4 on rapid reads.
export function touch(path: string, mtimeMs: number) {
  if (Date.now() - mtimeMs <= TOUCH_AFTER_MS) return;
  const now = new Date();
  void utimes(path, now, now).catch(() => undefined);
}

// Past `keep` files, the least recently shown are removed.
export async function trimOldest(folder: string, names: readonly string[], keep: number, removed: (name: string) => void) {
  if (names.length <= keep) return;
  const dated: { name: string; at: number }[] = [];
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    dated.push(...await Promise.all(names.slice(i, i + STAT_BATCH)
      .map(async name => ({ name, at: await stat(join(folder, name)).then(info => info.mtimeMs, () => 0) }))));
  }
  dated.sort((a, b) => a.at - b.at);
  for (const { name } of dated.slice(0, dated.length - keep)) {
    await rm(join(folder, name), { force: true }).catch(() => undefined);
    removed(name);
  }
}
