// accent: marks and large type (3:1 against ground and deck). accentText: normal-weight text
// (4.5:1 against ground, deck, and selected-row tint).
// deck: the left deck surface, the ground a shade darker.
// neutralAccent: true when the sleeve has no vivid colour, so the page's play disc
// takes the ink instead of a muted grey.
// line: a fixed theme may set its own rule and selected-row colour; otherwise it is ink over ground.
export interface Palette {
  ground: string;
  deck?: string;
  ink: string;
  soft: string;
  accent: string;
  accentText?: string;
  line?: string;
  neutralAccent?: boolean;
  scheme?: 'dark' | 'light';
}

// Lines and selected rows are ink laid over the ground at this opacity.
export const LINE_ALPHA = .16;
// The minimums every palette meets. Text is checked on ground, deck, and selected rows.
export const TEXT_CONTRAST = 4.5;
export const MARK_CONTRAST = 3;

// Before any sleeve: a warm charcoal room with a deeper deck rail.
export const neutral: Palette = {
  ground: '#1d1a1c', deck: '#151315', ink: '#f9f0e6', soft: '#c9bfb9',
  accent: '#ffb599', accentText: '#ffc3a9', scheme: 'dark',
};

type Hsl = [number, number, number];
type Oklch = [number, number, number];

function rgbToHsl(r: number, g: number, b: number): Hsl {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, s = l > .5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToHex([h, s, l]: Hsl) {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return `#${[f(0), f(8), f(4)].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}
const hslOf = (hex: string) => { const n = parseInt(hex.slice(1), 16); return rgbToHsl(n >> 16, (n >> 8) & 255, n & 255); };

// OKLab / OKLCH conversions (Björn Ottosson) for perceptually even rooms.
const srgbToLinear = (c: number) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const linearToSrgb = (c: number) => c <= 0.0031308 ? 12.92 * c : 1.055 * (Math.max(0, c) ** (1 / 2.4)) - 0.055;

function rgbToOklch(r: number, g: number, b: number): Oklch {
  const lr = srgbToLinear(r / 255), lg = srgbToLinear(g / 255), lb = srgbToLinear(b / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const bv = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const C = Math.hypot(a, bv);
  const H = C < 1e-6 ? 0 : (Math.atan2(bv, a) * 180 / Math.PI + 360) % 360;
  return [L, C, H];
}

function oklchToLinearRgb(L: number, C: number, H: number): [number, number, number] {
  const rad = H * Math.PI / 180;
  const a = C * Math.cos(rad), b = C * Math.sin(rad);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function oklchToHex([L, C, H]: Oklch): string {
  const lc = Math.max(0, Math.min(1, L));
  let lo = 0, hi = Math.max(0, C);
  const inGamut = (c: number) => {
    const [r, g, b] = oklchToLinearRgb(lc, c, H);
    return r >= -1e-4 && r <= 1.0001 && g >= -1e-4 && g <= 1.0001 && b >= -1e-4 && b <= 1.0001;
  };
  let best = hi;
  if (!inGamut(hi)) {
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(mid)) lo = mid; else hi = mid;
    }
    best = lo;
  }
  const [lr, lg, lb] = oklchToLinearRgb(lc, best, H);
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(linearToSrgb(Math.max(0, Math.min(1, v))) * 255)));
  return `#${[byte(lr), byte(lg), byte(lb)].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

const oklchOf = (hex: string): Oklch => {
  const n = parseInt(hex.slice(1), 16);
  return rgbToOklch(n >> 16, (n >> 8) & 255, n & 255);
};

function luminance(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
  return .2126 * r + .7152 * g + .0722 * b;
}
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + .05) / (y + .05);
}
// What the browser paints for `over` at `alpha` on top of `under` (sRGB compositing).
export function blend(under: string, over: string, alpha: number) {
  const a = parseInt(under.slice(1), 16), b = parseInt(over.slice(1), 16);
  return `#${[16, 8, 0].map(shift => Math.round(((a >> shift) & 255) * (1 - alpha) + ((b >> shift) & 255) * alpha).toString(16).padStart(2, '0')).join('')}`;
}
// The background of a selected or hovered row.
export const selectedTint = (palette: Pick<Palette, 'ground' | 'ink'>) => blend(palette.ground, palette.ink, LINE_ALPHA);

// Walk lightness away from the grounds in OKLCH until the colour meets the contrast minimum on all of them.
function readableOklch([L, C, H]: Oklch, grounds: string[], minimum: number): string {
  let l = L;
  for (let step = 0; step < 80; step++) {
    const hex = oklchToHex([l, C, H]);
    if (grounds.every(ground => contrast(hex, ground) >= minimum)) return hex;
    l = Math.min(1, l + 0.015);
  }
  return '#ffffff';
}

function readable([h, s, l]: Hsl, grounds: string[], minimum: number, dark: boolean): string {
  for (let step = 0; step < 60; step++) {
    const hex = hslToHex([h, s, l]);
    if (grounds.every(ground => contrast(hex, ground) >= minimum)) return hex;
    l = dark ? Math.min(1, l + .02) : Math.max(0, l - .02);
  }
  return dark ? '#ffffff' : '#000000';
}

const angleGap = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

// Yellow turns to olive and mud when it's dark enough to read white words on. A room of such a hue
// takes the nearest one that stays itself in the dark: brick for the golds, green for the limes.
const MUD: [from: number, to: number] = [44, 134];
const TURN = 106;
export function clearHue(h: number) {
  if (h <= MUD[0] || h >= MUD[1]) return h;
  return h < TURN ? 34 + (h - MUD[0]) / (TURN - MUD[0]) * 10 : MUD[1] + (h - TURN) / (MUD[1] - TURN) * 8;
}
const muddy = (h: number) => clearHue(h) !== h;

interface HueBin { weight: number; count: number; x: number; y: number; ox: number; oy: number; C: number; L: number }

function vividBins(data: Uint8ClampedArray): HueBin[] {
  const bins: HueBin[] = Array.from({ length: 18 }, () => ({ weight: 0, count: 0, x: 0, y: 0, ox: 0, oy: 0, C: 0, L: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    const [ph, ps, pl] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
    if (ps < .3 || pl < .18 || pl > .82) continue;
    const [oL, oC, oH] = rgbToOklch(data[i], data[i + 1], data[i + 2]);
    const bin = bins[Math.floor(ph / 20) % 18];
    bin.count++; bin.weight += ps;
    const phRad = ph * Math.PI / 180, oHRad = oH * Math.PI / 180;
    bin.x += Math.cos(phRad); bin.y += Math.sin(phRad);
    bin.ox += Math.cos(oHRad); bin.oy += Math.sin(oHRad);
    bin.C += oC; bin.L += oL;
  }
  return bins;
}

// The room a playing record makes: the colour its own page would take (picturePalette), dimmer,
// with the deck a shade under it.
export function paletteFromPixels(data: Uint8ClampedArray): Palette {
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const key = (data[i] >> 4) << 8 | (data[i + 1] >> 4) << 4 | data[i + 2] >> 4;
    const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++; bucket.r += data[i]; bucket.g += data[i + 1]; bucket.b += data[i + 2];
    buckets.set(key, bucket);
  }
  const total = data.length / 4;
  const colors = [...buckets.values()].map(b => {
    const r = b.r / b.count, g = b.g / b.count, bl = b.b / b.count;
    return { share: b.count / total, hsl: rgbToHsl(r, g, bl), oklch: rgbToOklch(r, g, bl) };
  }).sort((a, b) => b.share - a.share);

  const [h0, s0] = colors[0]?.hsl ?? [0, 0, .5];
  const [L0] = colors[0]?.oklch ?? [0.335, 0, 65];

  // Vivid hue families, for the accent.
  const bins = vividBins(data);
  const [, litC, gH] = oklchOf(picturePalette(data).ground);
  const isNeutralGround = litC < .02;

  // Keep a steady dark background across tracks, including white and pastel sleeves. Preserve
  // some extra lightness for cyan to keep the hue recognisable.
  const groundL = isNeutralGround ? (L0 < .24 ? .205 : .265) : angleGap(gH, 220) < 22 ? .325 : .305;
  const groundC = isNeutralGround ? litC * .6 : Math.min(.105, litC * .8);

  const candidates = bins.filter(b => b.count / total > .015).map(b => ({
    share: b.count / total,
    weight: b.weight,
    hslHue: (Math.atan2(b.y, b.x) * 180 / Math.PI + 360) % 360,
    oklch: [b.L / b.count, b.C / b.count, (Math.atan2(b.oy, b.ox) * 180 / Math.PI + 360) % 360] as Oklch,
  })).sort((a, b) => b.weight - a.weight);

  const ground = oklchToHex([groundL, groundC, gH]);
  const deck = oklchToHex([Math.max(.14, groundL - .07), groundC * .82, gH]);

  const ink = readableOklch([0.96, isNeutralGround ? 0.008 : 0.018, gH], [ground, deck], 9.5);
  const groundTint = selectedTint({ ground, ink });
  const deckTint = blend(deck, ink, LINE_ALPHA);
  const surfaces = [ground, deck, groundTint, deckTint];
  const soft = readableOklch([0.80, isNeutralGround ? 0.014 : 0.038, gH], surfaces, TEXT_CONTRAST + .3);

  // Accent: distinct vivid hue when available, otherwise strongest vivid family.
  const vivid = candidates.find(b => s0 < .15 || angleGap(b.hslHue, h0) > 30) ?? candidates[0];
  let accent: string;
  let accentText: string;
  let neutralAccent = false;
  if (vivid) {
    const [vL, vC, vH] = vivid.oklch;
    const targetC = Math.min(0.175, Math.max(vC, 0.105));
    const startL = Math.max(vL, 0.72);
    accent = readableOklch([startL, targetC, vH], surfaces, MARK_CONTRAST + .2);
    const accentOklch = oklchOf(accent);
    accentText = readableOklch([accentOklch[0], targetC, vH], surfaces, TEXT_CONTRAST + .15);
    neutralAccent = accentOklch[1] < 0.04;
  } else {
    accent = ink;
    accentText = ink;
    neutralAccent = true;
  }

  return { ground, deck, ink, soft, accent, accentText, neutralAccent, scheme: 'dark' };
}

// The colour an artist's page takes from their picture, stronger than a room's: the page is lit by
// one photograph for as long as it's open, not by every sleeve that plays. Colours are weighed by
// how vivid they are and how much of the picture they fill. Skin is in most portraits and says
// little about them, so a backdrop or clothes of another colour win over it. So do colours that stay
// clear in the dark over the golds and limes (clearHue) that film posters are full of.
export function picturePalette(data: Uint8ClampedArray): Palette {
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, count: 0, skin: 0, x: 0, y: 0, C: 0 }));
  let total = 0, a = 0, b = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const [L, C, H] = rgbToOklch(data[i], data[i + 1], data[i + 2]);
    const turn = H * Math.PI / 180;
    total++; a += C * Math.cos(turn); b += C * Math.sin(turn);
    if (C < .03 || L < .12 || L > .97) continue;
    const skin = H > 28 && H < 84 && C < .14;
    const bin = bins[Math.floor(H / 15) % 24], weight = C * (skin ? .2 : 1);
    bin.weight += weight; bin.count++; bin.C += C; if (skin) bin.skin++;
    bin.x += Math.cos(turn) * weight; bin.y += Math.sin(turn) * weight;
  }
  // A colour can straddle two bins, so each is judged with its neighbours.
  const near = (i: number) => [bins[(i + 23) % 24], bins[i], bins[(i + 1) % 24]];
  const sum = (group: typeof bins, key: 'weight' | 'count' | 'skin' | 'x' | 'y' | 'C') => group.reduce((value, bin) => value + bin[key], 0);
  const worth = (group: typeof bins) => sum(group, 'weight') * (muddy((Math.atan2(sum(group, 'y'), sum(group, 'x')) * 180 / Math.PI + 360) % 360) ? .28 : 1);
  const best = bins.map((_, i) => near(i)).sort((one, other) => worth(other) - worth(one))[0];
  const count = sum(best, 'count');
  const colourful = total > 0 && count / total > .05;
  // Only skin to go by: a warm charcoal, not a brown page. Where those colours fill the picture
  // they are its light (a gilded room, a sunset), and count as any other.
  const onlySkin = colourful && sum(best, 'skin') / count > .6 && count / total < .55;
  // Black and white, or close to it: a charcoal leaning the way the whole picture does.
  const seen = ((colourful ? Math.atan2(sum(best, 'y'), sum(best, 'x')) : Math.atan2(b, a)) * 180 / Math.PI + 360) % 360;
  const H = colourful ? clearHue(seen) : seen;
  const C = colourful ? onlySkin ? .026 : Math.min(.132, Math.max(.075, sum(best, 'C') / count * 1.25)) : total ? Math.min(.012, Math.hypot(a, b) / total) : 0;
  // Strong brick and red tire the eye over a whole page before other colours do.
  const warm = colourful && (H < 60 || H > 350);
  const ground = oklchToHex([onlySkin ? .32 : warm ? .345 : colourful ? .37 : .3, warm ? Math.min(C, .092) : C, H]);
  const ink = readableOklch([.965, Math.min(.018, C), H], [ground], 7);
  const soft = readableOklch([.85, Math.min(.04, C), H], [ground, selectedTint({ ground, ink })], TEXT_CONTRAST + .3);
  // Marks in the ink: the colour is the page itself.
  return { ground, deck: ground, ink, soft, accent: ink, accentText: ink, neutralAccent: true, scheme: 'dark' };
}
// Whether a palette is a charcoal, its picture having no colour to give.
export const isQuiet = (palette: Palette) => oklchOf(palette.ground)[1] < .04;
export function picturePaletteOf(image: HTMLImageElement): Palette {
  if (paletteCtx === undefined) paletteCtx = scratchContext(48, true);
  const context = paletteCtx!;
  context.clearRect(0, 0, 48, 48);
  context.drawImage(image, 0, 0, 48, 48);
  return picturePalette(context.getImageData(0, 0, 48, 48).data);
}

// A steady colour for a name with no picture to take one from.
export function nameColour(name: string): string {
  let sum = 0;
  for (const letter of name) sum = (sum * 31 + letter.codePointAt(0)!) % 3600;
  return oklchToHex([.4, .095, clearHue(sum / 10)]);
}

// For fixed theme colours: the colour itself when it already reads at `minimum` on every
// ground, otherwise the same hue walked away from the grounds until it does.
export function ensureContrast(color: string, grounds: string[], minimum: number): string {
  if (grounds.every(ground => contrast(color, ground) >= minimum)) return color;
  const dark = contrast('#ffffff', grounds[0]) > contrast('#000000', grounds[0]);
  return readable(hslOf(color), grounds, minimum, dark);
}

// A server with no picture of an artist hands out a stock one: a pale grey figure on flat pale
// grey. Told apart from a photograph (a black-and-white one too) by having no colour and only two
// tones, and from a black-and-white logo by those two tones being light and close together.
export function isStandIn(pixels: Uint8ClampedArray | readonly number[]): boolean {
  const tones = new Map<number, number>();
  let count = 0, grey = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    count++;
    if (Math.max(r, g, b) - Math.min(r, g, b) <= 14) grey++;
    const tone = Math.floor((r * 299 + g * 587 + b * 114) / 24000);
    tones.set(tone, (tones.get(tone) ?? 0) + 1);
  }
  if (!count || grey / count < .97) return false;
  const [[tone, first], [other, second] = [-1, 0]] = [...tones].sort((a, b) => b[1] - a[1]);
  if ((first + second) / count < .85) return false;
  return tone >= 5 && (second === 0 || (other >= 5 && Math.abs(tone - other) <= 2));
}
// Reusable scratch canvases avoid allocating 2D contexts on every image sample or colour check.
let standInCtx: CanvasRenderingContext2D | null | undefined;
let paletteCtx: CanvasRenderingContext2D | null | undefined;
let hexCtx: CanvasRenderingContext2D | null | undefined;
function scratchContext(size: number, readFrequently: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  return canvas.getContext('2d', readFrequently ? { willReadFrequently: true } : undefined);
}

// Reads a picture the page has already loaded (with crossOrigin set), so nothing is fetched for it.
export function standInOf(image: HTMLImageElement): boolean {
  if (standInCtx === undefined) standInCtx = scratchContext(32, true);
  const context = standInCtx;
  if (!context) return false;
  try {
    context.clearRect(0, 0, 32, 32);
    context.drawImage(image, 0, 0, 32, 32);
    return isStandIn(context.getImageData(0, 0, 32, 32).data);
  } catch { return false; }
}

export async function paletteFromImage(url: string): Promise<Palette> {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = url;
  await image.decode();
  if (paletteCtx === undefined) paletteCtx = scratchContext(48, true);
  const context = paletteCtx!;
  context.clearRect(0, 0, 48, 48);
  context.drawImage(image, 0, 0, 48, 48);
  return paletteFromPixels(context.getImageData(0, 0, 48, 48).data);
}

// Any CSS colour as #rrggbb, which is what the window's buttons and frame take. A canvas normalises it.
export function asHex(color: string) {
  if (hexCtx === undefined) hexCtx = scratchContext(1, false);
  const context = hexCtx;
  if (!context) return color;
  context.fillStyle = '#000'; context.fillStyle = color;
  return context.fillStyle;
}
