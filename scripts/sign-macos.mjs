import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchPinned } from './fetch-common.mjs';

// SHA-256 files from the apple-codesign/0.29.0 release, indexed by the build host's CPU.
const version = '0.29.0';
const hosts = {
  x64: ['x86_64', 'dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002'],
  arm64: ['aarch64', '4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f'],
};

// electron-builder 26.15 still calls afterSign when its native Mac signer skips Linux.
// afterPack is too early: flipping the fuses invalidates Electron Framework's signature.
export async function afterSign({ appOutDir, packager }) {
  if (process.platform !== 'linux' || !hosts[process.arch]) throw new Error('Cross-signing requires Linux x64 or arm64.');
  const [cpu, sha256] = hosts[process.arch];
  const name = `apple-codesign-${version}-${cpu}-unknown-linux-musl`;
  const url = `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/${version}/${name}.tar.gz`;
  const input = await fetchPinned(url, `${name}.tar.gz`, { sha256 });
  const work = mkdtempSync(join(tmpdir(), 'squiggly-sign-'));
  try {
    execFileSync('tar', ['-xz', '-C', work, '--strip-components=1', `${name}/rcodesign`], { input });
    const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
    execFileSync(join(work, 'rcodesign'), ['sign', '-C', '/dev/null', app], { stdio: 'inherit' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function checkMacSignatures(app) {
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
    return;
  }
  // Off a Mac we can check for the app and framework seals, but can't run Apple's verifier.
  const contents = join(app, 'Contents');
  const framework = join(contents, 'Frameworks', 'Electron Framework.framework', 'Versions', 'Current');
  for (const dir of [contents, framework]) {
    if (!existsSync(join(dir, '_CodeSignature', 'CodeResources'))) throw new Error(`Missing macOS signature in ${dir}`);
  }
}
