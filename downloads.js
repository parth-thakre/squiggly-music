// Puts the visitor's own system first and fills the download links from the latest GitHub release.
// Without an answer, every link already points at the release page.
const PATTERNS = {
  setup: /-windows-x64-setup\.exe$/i, portable: /-windows-x64-portable\.exe$/i,
  macArm: /-macos-arm64\.zip$/i, macIntel: /-macos-x64\.zip$/i,
  appimage: /-x86_64\.AppImage$/i, deb: /_amd64\.deb$/i, rpm: /\.x86_64\.rpm$/i,
  sums: /^SHA256SUMS$/,
};

const agent = `${navigator.userAgentData?.platform ?? navigator.platform ?? ''} ${navigator.userAgent}`;
// iPads say they are Macs, but have a touch screen. Neither they nor iPhones have a build.
const apple = /iphone|ipad|ipod/i.test(agent) || (/mac/i.test(agent) && navigator.maxTouchPoints > 1);
const system = apple ? 'browser' : /android/i.test(agent) ? 'android' : /mac/i.test(agent) ? 'mac' : /linux|x11/i.test(agent) ? 'linux' : 'windows';
const mine = document.querySelector(`[data-os="${system}"]`);
mine?.parentElement.prepend(mine);

try {
  const answer = await fetch('https://api.github.com/repos/parth-thakre/squiggly-music/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
  if (answer.ok) {
    const { tag_name, assets = [] } = await answer.json(), version = String(tag_name ?? '').replace(/^v/, '');
    if (version) document.querySelector('[data-version]').textContent = version;
    for (const [key, pattern] of Object.entries(PATTERNS)) {
      const url = String(assets.find(asset => pattern.test(asset.name))?.browser_download_url);
      if (url.startsWith('https://github.com/')) document.querySelector(`[data-asset="${key}"]`).href = url;
    }
  }
} catch { /* The links already point at the release page. */ }
