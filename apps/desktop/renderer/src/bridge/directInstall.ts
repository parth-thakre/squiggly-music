import { createDirectBridge } from './directLibrary';

// Imported before the app, so previewLibrary.ts and player.ts find the bridge as they load.
window.squigglyDirect = createDirectBridge();

// Inside the website, the page around the app moves to the music. Hearing a song from another
// server takes a cross-origin request for it, asked before the player makes its audio elements.
export const elements: HTMLAudioElement[] = [];
if (new URLSearchParams(location.search).get('embed') === '1') {
  window.Audio = class extends Audio {
    constructor(src?: string) { super(src); this.crossOrigin = 'anonymous'; elements.push(this); }
  };
}

// ?album=<id> opens a record, and the page inside the website opens on Records rather than Home,
// which on a shared demo account shows what strangers played. route.ts reads the place from here.
const params = new URLSearchParams(location.search);
const album = params.get('album');
const route = album ? { view: 'album', id: album } : params.get('embed') === '1' ? { view: 'records' } : null;
if (route && !history.state) history.replaceState({ squiggly: 'site', depth: 0, route }, '');
