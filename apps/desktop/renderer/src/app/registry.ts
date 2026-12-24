import type { ComponentType } from 'react';
import type { Album, Artist, Playlist, Track } from '../../../../../packages/core/contracts';

// The seam extensions will plug into. Built-in features register here the same way an
// extension will, so the API stays honest: nothing below is special-cased for built-ins.
//
// Lifecycle rules:
// - Every contribution has an owner ("builtin", or an extension's name). Its stored id is
//   namespaced as `owner:id`, so "play" registered by the built-ins is "builtin:play".
// - Collisions are refused, not resolved: adding an id that is already live throws a
//   RegistryCollision naming both owners. Nobody can silently shadow a built-in or another
//   extension; to replace something, dispose it first and register again.
// - Disposers are idempotent and identity-checked. Calling one twice does nothing the second
//   time, and disposing an old registration never removes a newer one with the same id.
// - `registry.scope(owner)` hands an extension its own add functions and one dispose() that
//   removes everything it registered, so an extension can be unloaded in one call.

export type MenuTarget =
  | { kind: 'tracks'; tracks: Track[]; indexes?: number[]; from?: { playlist?: Playlist; queue?: boolean };
      // Present when one song in an editable list is targeted: move it without dragging.
      reorder?: { index: number; length: number; move(to: number): void } }
  | { kind: 'album'; album: Album }
  | { kind: 'artist'; artist: Pick<Artist, 'id' | 'name'> & Partial<Artist> }
  | { kind: 'playlist'; playlist: Playlist };

export interface MenuItem {
  id: string;
  // Set by the registry: who contributed this item. Items built on the fly (submenu entries) have none.
  owner?: string;
  // Items are grouped by section, then kept in registration order.
  section: number;
  label: string | ((target: MenuTarget) => string);
  when?(target: MenuTarget): boolean;
  run?(target: MenuTarget): void | Promise<void>;
  // A nested list, such as the playlists to add to.
  submenu?(target: MenuTarget): MenuItem[] | Promise<MenuItem[]>;
  // A one-line text field in place of the item, such as a new playlist's name. Returns an error to show, if any.
  input?: { placeholder: string; submit(target: MenuTarget, value: string): Promise<string | void> };
  // Plain information lines, not actions.
  note?: boolean;
  danger?: boolean;
  // A choice among its siblings, such as a rating: shown ticked when true. Leave it out for plain actions.
  checked?: boolean;
}

// Commands appear in the command palette (Ctrl+K) and can be bound to keys.
export interface Command {
  id: string;
  owner?: string;
  // Sentence case, starting with a verb where it can: “Play or pause”, “Go to records”.
  title: string;
  // Groups the palette and the key list in Settings: Playback, Go to, Queue, Radio, View, Library, App.
  category?: string;
  // Hidden from the palette, and its keys do nothing, while this returns false. A predicate
  // that throws counts as false.
  when?(): boolean;
  // Default keys, such as "ctrl+k", "shift+right", or the chord "g r". The user's
  // keybindings.json can add to or remove them.
  keys?: string[];
  // Whether holding the key down repeats the command (seeking and volume do; play/pause doesn't).
  repeat?: boolean;
  run(): void | Promise<void>;
}

// A small component in the deck (and the phone's now-playing sheet): under the title, under the
// controls, or on the quiet line beside the signal path. The mini player shows quiet lines only.
// Shown while a song is loaded; the component gets that song, and ctx.player.use for the rest.
export type DeckPlacement = 'under-title' | 'under-controls' | 'quiet-line';
const DECK_PLACEMENTS: readonly DeckPlacement[] = ['under-title', 'under-controls', 'quiet-line'];
export interface DeckSlotProps { track: Track }
export interface DeckSlot {
  id: string;
  owner?: string;
  placement: DeckPlacement;
  component: ComponentType<DeckSlotProps>;
  // Set by the registry: a new number per registration, so a re-registered slot starts fresh.
  serial?: number;
}

// A section on the Playlists page, below Automatic.
export interface Section {
  id: string;
  owner?: string;
  title: string;
  component: ComponentType;
  serial?: number;
}

export class RegistryCollision extends Error {
  constructor(kind: 'menu item' | 'command' | 'theme' | 'page' | 'deck slot' | 'section', id: string, owner: string) {
    super(`The ${kind} “${id}” is already registered by ${owner}. Dispose it before registering it again.`);
    this.name = 'RegistryCollision';
  }
}

type Dispose = () => void;
const OWNER = /^[a-z][a-z0-9._-]*$/;
export const assertOwner = (owner: string) => {
  if (!OWNER.test(owner)) throw new Error(`“${owner}” is not a valid owner name. Use lowercase letters, digits, dots, dashes, or underscores.`);
};
const namespaced = (owner: string, id: string) => {
  assertOwner(owner);
  if (!id || id.includes(':')) throw new Error(`“${id}” is not a valid id. The registry adds the owner prefix itself.`);
  return `${owner}:${id}`;
};

// Menu items keep registration order, so they live in an array; each entry is its own object,
// which is what the disposer checks for.
const menuItems: MenuItem[] = [];
const commands = new Map<string, Command>();

function addMenuItem(item: MenuItem, owner: string): Dispose {
  const entry: MenuItem = { ...item, id: namespaced(owner, item.id), owner };
  const live = menuItems.find(existing => existing.id === entry.id);
  if (live) throw new RegistryCollision('menu item', entry.id, live.owner ?? 'unknown');
  menuItems.push(entry);
  return () => { const at = menuItems.indexOf(entry); if (at >= 0) menuItems.splice(at, 1); };
}
function addCommand(command: Command, owner: string): Dispose {
  const entry: Command = { ...command, id: namespaced(owner, command.id), owner };
  const live = commands.get(entry.id);
  if (live) throw new RegistryCollision('command', entry.id, live.owner ?? 'unknown');
  commands.set(entry.id, entry);
  changed();
  return () => { if (commands.get(entry.id) === entry) { commands.delete(entry.id); changed(); } };
}
// Command changes (an extension loading or unloading, a theme file added or removed) rebuild
// the key table and the palette.
// Notified in a microtask, so registering fifty commands rebuilds once.
const commandListeners = new Set<() => void>();
let commandVersion = 0, notifying = false;
function changed() {
  commandVersion++;
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => { notifying = false; commandListeners.forEach(listener => listener()); });
}

// Deck slots and sections: kept in registration order, published as a new array on every change
// so components can read them with useSyncExternalStore.
let serial = 0;
function listed<T extends { id: string; owner?: string; serial?: number; component: unknown }>(kind: 'deck slot' | 'section', check: (entry: T) => void) {
  const entries = new Map<string, T>();
  let list: T[] = [];
  const listeners = new Set<() => void>();
  const publish = () => { list = [...entries.values()]; listeners.forEach(listener => listener()); };
  return {
    add(given: T, owner: string): Dispose {
      if (!given || typeof given !== 'object') throw new Error(`A ${kind} needs an id and a component.`);
      const entry: T = { ...given, id: namespaced(owner, given.id), owner, serial: ++serial };
      if (typeof entry.component !== 'function' && (typeof entry.component !== 'object' || entry.component === null)) throw new Error(`The ${kind} “${given.id}” needs a React component.`);
      check(entry);
      const live = entries.get(entry.id);
      if (live) throw new RegistryCollision(kind, entry.id, live.owner ?? 'unknown');
      entries.set(entry.id, entry);
      publish();
      return () => { if (entries.get(entry.id) === entry) { entries.delete(entry.id); publish(); } };
    },
    all: () => list,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
const deckSlots = listed<DeckSlot>('deck slot', slot => {
  if (!DECK_PLACEMENTS.includes(slot.placement)) throw new Error(`The deck slot “${slot.id}” needs a placement: ${DECK_PLACEMENTS.join(', ')}.`);
});
const sections = listed<Section>('section', section => {
  if (typeof section.title !== 'string' || !section.title.trim()) throw new Error(`The section “${section.id}” needs a title.`);
  section.title = section.title.trim().slice(0, 80);
});

interface Scope {
  readonly owner: string;
  menu(item: MenuItem): Dispose;
  command(command: Command): Dispose;
  deck(slot: DeckSlot): Dispose;
  section(section: Section): Dispose;
  // Removes everything registered through this scope. Safe to call more than once.
  dispose(): void;
}

export const registry = {
  menu: {
    add: (item: MenuItem, owner = 'builtin') => addMenuItem(item, owner),
    // A predicate that throws hides its item and is reported, instead of breaking the whole menu.
    for(target: MenuTarget, onError: (item: MenuItem, error: unknown) => void = () => {}) {
      return menuItems.filter(item => {
        if (!item.when) return true;
        try { return item.when(target); } catch (error) { onError(item, error); return false; }
      }).sort((a, b) => a.section - b.section);
    },
  },
  commands: {
    add: (command: Command, owner = 'builtin') => addCommand(command, owner),
    get: (id: string) => commands.get(id),
    all: () => [...commands.values()],
    // Whether the command may run now: registered, and its `when` (if any) says yes.
    available(id: string) {
      const command = commands.get(id);
      if (!command) return false;
      try { return command.when ? command.when() : true; } catch { return false; }
    },
    subscribe(listener: () => void) { commandListeners.add(listener); return () => { commandListeners.delete(listener); }; },
    // Bumps on every add and dispose, for useSyncExternalStore.
    version: () => commandVersion,
  },
  deck: {
    add: (slot: DeckSlot, owner = 'builtin') => deckSlots.add(slot, owner),
    all: (): readonly DeckSlot[] => deckSlots.all(),
    subscribe: deckSlots.subscribe,
  },
  sections: {
    add: (section: Section, owner = 'builtin') => sections.add(section, owner),
    all: (): readonly Section[] => sections.all(),
    subscribe: sections.subscribe,
  },
  scope(owner: string): Scope {
    namespaced(owner, 'check');
    const disposers = new Set<Dispose>();
    const track = (dispose: Dispose): Dispose => {
      let done = false;
      const once = () => { if (done) return; done = true; disposers.delete(once); dispose(); };
      disposers.add(once);
      return once;
    };
    return {
      owner,
      menu: item => track(addMenuItem(item, owner)),
      command: command => track(addCommand(command, owner)),
      deck: slot => track(deckSlots.add(slot, owner)),
      section: section => track(sections.add(section, owner)),
      dispose() { for (const dispose of [...disposers]) dispose(); },
    };
  },
};

export const labelOf = (item: MenuItem, target: MenuTarget) => typeof item.label === 'function' ? item.label(target) : item.label;
