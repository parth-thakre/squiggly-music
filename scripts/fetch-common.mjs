// Shared download cache for the runtime fetch scripts.
// Every archive is checked against a digest committed in the calling script. Cached
// archives are rehashed on every run, and a mismatch is deleted and downloaded again.
// Live upstream metadata (SHASUMS256.txt, registry documents) is never trusted here.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const downloads = resolve('.local/downloads');

export function digest(algorithm, data, encoding = 'hex') {
  return createHash(algorithm).update(data).digest(encoding);
}

// expected: { sha256: 'hex' } or { sha512: 'base64' } (npm integrity without the prefix).
function matches(data, expected) {
  if (expected.sha256) return digest('sha256', data) === expected.sha256;
  if (expected.sha512) return digest('sha512', data, 'base64') === expected.sha512;
  throw new Error('No pinned digest given.');
}

// Koffi's and esbuild's binaries for another platform must match the JavaScript that npm installed
// from the lockfile. pins: [js package, binary package, version, sha512] each.
export function checkBinaryPins(pins, script) {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
  for (const [js, binary, version, sha512] of pins) {
    const installed = JSON.parse(readFileSync(`node_modules/${js}/package.json`, 'utf8')).version;
    const locked = lock[`node_modules/${binary}`];
    if (installed !== version || locked?.version !== version || locked?.integrity !== `sha512-${sha512}`) {
      throw new Error(`${js} changed (installed ${installed}, locked ${binary} ${locked?.version}). Update its version and SHA-512 in ${script}.`);
    }
  }
}

// bsdtar (macOS, Windows) and GNU tar (Linux) both read .tar.xz and .tgz. On Windows, use the
// system bsdtar: Git's GNU tar can shadow it on PATH and reads "C:\..." as a remote host.
export const TAR = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

// Returns the verified archive bytes, from the cache when its digest still matches.
export async function fetchPinned(url, fileName, expected) {
  mkdirSync(downloads, { recursive: true });
  const cached = join(downloads, fileName);
  if (existsSync(cached)) {
    const data = readFileSync(cached);
    if (matches(data, expected)) {
      console.log(`Verified cached ${fileName}`);
      return data;
    }
    console.warn(`Cached ${fileName} does not match its pinned digest. Downloading it again.`);
    rmSync(cached);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (!matches(data, expected)) {
    throw new Error(`Checksum mismatch for ${fileName} from ${url}. Expected ${JSON.stringify(expected)}, got sha256 ${digest('sha256', data)}.`);
  }
  // Write then rename, so an interrupted run never leaves a partial file under the final name.
  writeFileSync(`${cached}.partial`, data);
  renameSync(`${cached}.partial`, cached);
  console.log(`Downloaded and verified ${fileName}`);
  return data;
}
