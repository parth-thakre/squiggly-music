// Shared by the Windows and macOS runtime scripts. Kept out of fetch-common.mjs, which is part of
// the Windows libmpv cache key (.github/workflows/release.yml): a change there rebuilds libmpv.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
