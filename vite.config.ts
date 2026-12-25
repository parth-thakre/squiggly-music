import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { androidNotices } from './scripts/android-notices';
import { devServerCsp } from './scripts/dev-csp';
import { navidromePreview } from './scripts/navidrome-preview';

// The Android app's page (`vite build --mode android`, see docs/android.md): the same renderer
// with apps/android/web/main.ts as its entry, which installs window.squigglyAndroid first.
// Capacitor copies out/android-web into the APK.
const androidEntry: Plugin = {
  name: 'squiggly-android-entry',
  // 'pre', so the swap happens before Vite collects the page's scripts.
  transformIndexHtml: { order: 'pre', handler: html => html.replace('src="/src/main.tsx"', 'src="../../android/web/main.ts"') },
};

// The website's copy of the app (`npm run build:site`, output in site/try/): static files that talk
// to Navidrome's demo server, or the visitor's own, from the page (src/bridge/directLibrary.ts).
const siteEntry: Plugin = {
  name: 'squiggly-site-entry',
  transformIndexHtml: {
    order: 'pre',
    handler: html => html
      .replace('src="/src/main.tsx"', 'src="/src/siteMain.ts"')
      .replace('href="/manifest.webmanifest"', 'href="./manifest.webmanifest"')
      .replace('href="/icon.svg"', 'href="./icon.svg"')
      .replace(
        /content="default-src 'self';[^"]*"/,
        'content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob: https: http:; media-src \'self\' blob: https: http:; connect-src \'self\' https: http:; object-src \'none\'; base-uri \'self\'; form-action \'none\'"',
      ),
  },
};

// The browser build talks to the library through scripts/navidrome-preview.ts. Both servers
// listen on 127.0.0.1 unless `--host` says otherwise; see that file before exposing them.
const allowedHosts = [hostname(), ...(process.env.SQUIGGLY_PREVIEW_HOST ? [process.env.SQUIGGLY_PREVIEW_HOST] : [])];
// Library answers kept on the phone are only shown by the version that wrote them (apps/android/web/stored.ts).
const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
export default defineConfig(({ mode }) => mode === 'android' ? {
  root: 'apps/desktop/renderer', plugins: [react(), androidEntry, androidNotices(), devServerCsp()],
  define: { __SQUIGGLY_VERSION__: JSON.stringify(version) },
  build: { outDir: resolve('out/android-web'), emptyOutDir: true },
} : mode === 'site' ? {
  base: './',
  root: 'apps/desktop/renderer', plugins: [react(), siteEntry],
  build: { outDir: resolve('site/try'), emptyOutDir: true },
} : {
  root: 'apps/desktop/renderer', plugins: [react(), navidromePreview(), devServerCsp()],
  build: { outDir: resolve('out/web'), emptyOutDir: true },
  preview: { host: '127.0.0.1', allowedHosts },
  server: { host: '127.0.0.1', allowedHosts },
});
