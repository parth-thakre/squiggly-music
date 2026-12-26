// The records the page offers, with the colours the app takes from each sleeve (palette.ts), so the
// page can change the moment one is pressed. The songs and sleeves are in demo/ (scripts/site-demo.mjs).
const record = (id, title, artist, [deck, ground, ink, soft, accent, accentText]) => ({
  id, title, artist, cover: `demo/covers/${id}-large.jpg`,
  room: { '--deck': deck, '--ground': ground, '--ink': ink, '--soft': soft, '--accent': accent, '--accent-text': accentText },
});
export const records = [
  record('2rRMBoWZLXXnWKg3W7qFuM', 'Shaking The Habitual', 'The Knife', ['#00221e', '#4e122f', '#fdedf2', '#d3b4bf', '#42bbab', '#54c9ba']),
  record('63nvdrijlJDyqZ4adVKc2c', 'Chillhop Essentials, Summer 2016', 'Chillhop Music', ['#401c0d', '#3f3a0a', '#f4f3e5', '#dad7bb', '#fb9367', '#ffc5ad']),
  record('5zd0ZviSlLJr7U1hmx1ivh', 'Future, Sex, Computers', 'The Polish Ambassador', ['#1f1d00', '#0d2f4a', '#e8f3fe', '#afc6da', '#e5d94c', '#e5d94d']),
  record('5gMe1SlZZzuOMkRVWJaodV', 'Kosmonaut', 'Ugress', ['#340d06', '#4c1b0f', '#feeeea', '#d5b6ae', '#e9856e', '#ffa792']),
  record('7GZYpfn8wypaTR00LWeNI4', 'Retroconnaissance', 'Ugress', ['#241232', '#372049', '#f5effb', '#c9bcd6', '#b792d7', '#d4aef5']),
  record('6dGMsiesuYw9lti9yGIGWY', 'Life, The Universe & Everything', 'netBloc Vol. 42', ['#002832', '#003b48', '#e5f5fa', '#b2d3dd', '#56c2dc', '#70daf5']),
  record('2h5JJXNsEdrYbwM5b7hbAS', 'Big House', 'CrumbSnatchers', ['#3e1118', '#1a3945', '#e6f5fb', '#b3d2df', '#ff8190', '#ffbabf']),
  record('1PzQ7ahygHNPRAOSa8la67', 'Chillhop Essentials, Fall 2016', 'Chillhop Music', ['#251a00', '#472100', '#fcefe7', '#d7bdab', '#e78b42', '#ffab6e']),
];
