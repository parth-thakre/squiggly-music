import { useLayoutEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import type { Palette } from './palette';
import { paletteStyle } from './transport';
import { useWide } from './ui';

// The page lit by one picture that is showing: its colours, null while it has none of its own.
// Undefined when the page showing isn't one. The bar above it reads this to match.
let showing: { palette: Palette | null } | undefined;
const listeners = new Set<() => void>();
const show = (next: typeof showing) => { showing = next; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

const litStyle = (palette: Palette | null): CSSProperties | undefined =>
  palette ? { ...paletteStyle(palette), colorScheme: palette.scheme } : undefined;

// On phones the bar's rows sit apart from the page, around the deck, and keep the room's colours.
export function useLitBar(): { palette: Palette | null; className: string; style: CSSProperties | undefined } {
  const lit = useSyncExternalStore(subscribe, () => showing);
  const wide = useWide();
  const palette = wide && lit ? lit.palette : null;
  return { palette, className: wide && lit ? 'bar lit' : 'bar', style: litStyle(palette) };
}

export function LitPage({ palette, className, children }: { palette: Palette | null; className?: string; children: ReactNode }) {
  // Before paint, so the bar and the page change together.
  useLayoutEffect(() => {
    const own = { palette };
    show(own);
    return () => { if (showing === own) show(undefined); };
  }, [palette]);
  return <div className={`lit-page lit${className ? ` ${className}` : ''}`} style={litStyle(palette)}>{children}</div>;
}
