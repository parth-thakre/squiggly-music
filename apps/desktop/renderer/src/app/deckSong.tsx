import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ArtistRef, Track } from '../../../../../packages/core/contracts';
import { isStation } from '../../../../../packages/core/stations';
import { DeckLyrics } from './lyrics';
import { nav } from './route';
import { splitTitle } from './ui';

// Match a whole credit in any order. Prefer artist ids when both exist so distinct people who
// share a name aren't conflated; fall back to normalized names only when an id is absent.
const normalized = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const samePerson = (artist: ArtistRef, person: ArtistRef) =>
  artist.id && person.id ? artist.id === person.id : normalized(artist.name) === normalized(person.name);
function samePeople(artists: readonly ArtistRef[], credits: readonly ArtistRef[]) {
  if (artists.length !== credits.length) return false;
  const remaining = [...artists];
  return credits.every(person => {
    const index = remaining.findIndex(artist => samePerson(artist, person));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

// Who made the playing song, and the record it's on, every name a link. Wide windows only.
export function DeckPeople({ track, announced }: { track: Track; announced: string | null }) {
  if (isStation(track)) return <dl className="deck-people"><Row label="On air">{announced ?? 'Internet radio'}</Row></dl>;
  const artists = track.artists?.length ? track.artists : [{ id: track.artistId ?? '', name: track.artist }];
  const { albumId, year } = track;
  const album = splitTitle(track.album).main;
  return <dl className="deck-people">
    <Row label={artists.length > 1 ? 'Artists' : 'Artist'}><Names people={artists} /></Row>
    {!!track.composers?.length && !samePeople(artists, track.composers) && <Row label="Music"><Names people={track.composers} /></Row>}
    {!!track.lyricists?.length && !samePeople(artists, track.lyricists) && <Row label="Words"><Names people={track.lyricists} /></Row>}
    {album && <Row label="Record">
      {albumId ? <button type="button" className="link" title={track.album} data-warm={`album:${albumId}`} onClick={() => nav.go({ view: 'album', id: albumId })}>{album}</button> : album}
      {!!year && <>, <button type="button" className="link" title={`Records from ${year}`} onClick={() => nav.go({ view: 'records', year })}>{year}</button></>}
    </Row>}
  </dl>;
}
const Row = ({ label, children }: { label: string; children: ReactNode }) => <><dt>{label}</dt><dd>{children}</dd></>;

// One name to a line. A long credit shows the first two until asked for the rest.
const MOST = 3;
function Names({ people }: { people: readonly ArtistRef[] }) {
  const [all, setAll] = useState(false);
  const shown = all || people.length <= MOST ? people : people.slice(0, MOST - 1);
  return <>
    {shown.map((person, i) => <span key={`${person.id}-${i}`} className="deck-person">
      {person.id ? <button type="button" className="link" data-warm={`artist:${person.id}`} onClick={() => nav.go({ view: 'artist', id: person.id })}>{person.name}</button> : person.name}
    </span>)}
    {shown.length < people.length && <button type="button" className="link deck-person-more" onClick={() => setAll(true)}>{people.length - shown.length} more</button>}
  </>;
}

// The room between the song and the controls, for synced lyrics when there are any.
export function DeckRoom({ upNext }: { upNext: Track | undefined }) {
  const box = useRef<HTMLDivElement>(null);
  const [spare, setSpare] = useState(0);
  useLayoutEffect(() => {
    const view = box.current!;
    const measure = () => setSpare(view.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  return <div ref={box} className="deck-room">
    <DeckLyrics spare={spare}>
      {upNext && <button type="button" className="link deck-next" title={[upNext.title, upNext.artist].filter(Boolean).join(' — ')} onClick={() => nav.go({ view: 'queue' })}>
        <span>Up next</span> <span>{splitTitle(upNext.title).main}</span>
        {upNext.artist && <span className="deck-next-artist">— {upNext.artist}</span>}
      </button>}
    </DeckLyrics>
  </div>;
}
