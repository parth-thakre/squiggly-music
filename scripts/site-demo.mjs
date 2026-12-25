// Refreshes site/demo/, the part of Navidrome's demo library the website brings with it: the
// list of records, their sleeves, and the songs of the records the front page plays. The app on
// the page opens from these at once, however slow the shared demo server is. The music itself
// always comes from that server (apps/desktop/renderer/src/bridge/directLibrary.ts).
//   node scripts/site-demo.mjs
import { mkdirSync, writeFileSync } from 'node:fs';

const SERVER = 'https://demo.navidrome.org/rest/';
const OUT = new URL('../site/demo/', import.meta.url);
// The records site/ offers by name. The first is on the deck when the page opens.
const FEATURED = [
  '2rRMBoWZLXXnWKg3W7qFuM', '63nvdrijlJDyqZ4adVKc2c', '5zd0ZviSlLJr7U1hmx1ivh', '5gMe1SlZZzuOMkRVWJaodV',
  '7GZYpfn8wypaTR00LWeNI4', '6dGMsiesuYw9lti9yGIGWY', '2h5JJXNsEdrYbwM5b7hbAS', '1PzQ7ahygHNPRAOSa8la67',
];

async function ask(endpoint, params) {
  const query = new URLSearchParams({ u: 'demo', p: 'demo', v: '1.16.1', c: 'squiggly-site', f: 'json', ...params });
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${SERVER}${endpoint}.view?${query}`, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`${endpoint} answered ${response.status}`);
      if (endpoint === 'getCoverArt') {
        if (!response.headers.get('content-type')?.startsWith('image/')) throw new Error('No picture came back');
        return Buffer.from(await response.arrayBuffer());
      }
      const answer = (await response.json())['subsonic-response'];
      if (answer.status !== 'ok') throw new Error(answer.error?.message ?? `${endpoint} was refused`);
      return answer;
    } catch (error) {
      if (attempt === 4) throw error;
    }
  }
}
// What other visitors to the shared account played, starred, and rated stays behind.
const plain = ({ starred, played, playCount, userRating, averageRating, ...rest }) => rest;

mkdirSync(new URL('covers/', OUT), { recursive: true });
const { albumList2 } = await ask('getAlbumList2', { type: 'newest', size: '500' });
const records = albumList2.album.map(plain);
const albums = {};
for (const id of FEATURED) {
  const { album } = await ask('getAlbum', { id });
  albums[id] = { ...plain(album), song: album.song.map(song => ({ ...plain(song), coverArt: album.coverArt })) };
  console.log(`${album.name}: ${album.song.length} songs`);
}
writeFileSync(new URL('library.json', OUT), JSON.stringify({ records, albums }));
for (const { id, coverArt } of records) {
  writeFileSync(new URL(`covers/${id}.jpg`, OUT), await ask('getCoverArt', { id: coverArt, size: '320' }));
  if (FEATURED.includes(id)) writeFileSync(new URL(`covers/${id}-large.jpg`, OUT), await ask('getCoverArt', { id: coverArt, size: '640' }));
}
console.log(`${records.length} records in site/demo/`);
