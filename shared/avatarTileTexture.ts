// The Tinted avatar tile (ACH-127, ACH-D165): the dark, mottled tile from the user's reference, with
// light from the upper right and darker edges, in each agent's hue. The texture is the reference's own
// tile, lifted in docs/demos/ACH-127 and kept here as its brown (avatarTileTextureData.ts, 48 x 48).
// Each pixel keeps its OKLab lightness and chroma, and its hue turns by one angle, from the brown to
// the agent's colour. So every tile has the reference's darkness, mottle, light and edges, and only the
// hue changes. The image is a PNG built here once per colour, with no canvas and no compression, so it
// works the same in the app and in Node.
import { TILE_TEXTURE_BROWN, TILE_TEXTURE_BROWN_HUE, TILE_TEXTURE_SIZE } from './avatarTileTextureData.ts';

export { TILE_TEXTURE_SIZE };
/** The reference's corner: 4 on the 32 grid (the Dark tile keeps the logo's 7, AVATAR_TILE_BOX). */
export const TINTED_TILE_RX = 4;

// ---- OKLab (Björn Ottosson's) ----
const toLinear = (v: number) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const toByte = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));

export function oklab(r: number, g: number, b: number): [number, number, number] {
  const [R, G, B] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function fromOklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [toByte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), toByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), toByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}

const hexRgb = (hex: string): [number, number, number] => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16)) as [number, number, number];
/** A colour's OKLab hue, in radians. */
export function oklabHue(hex: string): number {
  const [, a, b] = oklab(...hexRgb(hex));
  return Math.atan2(b, a);
}

function decodeBase64(text: string): Uint8Array {
  const raw = atob(text), out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function encodeBase64(bytes: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}

let brownLab: [number, number, number][] | null = null;
/** The brown texture in OKLab, decoded once. */
function brown(): [number, number, number][] {
  if (!brownLab) {
    const rgb = decodeBase64(TILE_TEXTURE_BROWN);
    brownLab = Array.from({ length: TILE_TEXTURE_SIZE * TILE_TEXTURE_SIZE }, (_, p) => oklab(rgb[p * 3], rgb[p * 3 + 1], rgb[p * 3 + 2]));
  }
  return brownLab;
}

/** The tile in a colour's hue (a hex, as AVATAR_FILL has them), as RGB rows of TILE_TEXTURE_SIZE. Pure. */
export function tintedTilePixels(colour: string): Uint8Array {
  const turn = oklabHue(colour) - TILE_TEXTURE_BROWN_HUE, cos = Math.cos(turn), sin = Math.sin(turn);
  const out = new Uint8Array(TILE_TEXTURE_SIZE * TILE_TEXTURE_SIZE * 3);
  brown().forEach(([L, a, b], p) => out.set(fromOklab(L, a * cos - b * sin, a * sin + b * cos), p * 3));
  return out;
}

// ---- a PNG with stored (uncompressed) deflate blocks: no zlib, the same bytes everywhere ----
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function u32(n: number): number[] { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function chunk(type: string, data: Uint8Array): number[] {
  const body = new Uint8Array([...type].map(ch => ch.charCodeAt(0)).concat([...data]));
  return [...u32(data.length), ...body, ...u32(crc32(body))];
}
export function rgbPng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const raw = new Uint8Array(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const zlib: number[] = [0x78, 0x01];
  for (let at = 0; at < raw.length || at === 0; at += 0xffff) {
    const block = raw.subarray(at, at + 0xffff), last = at + 0xffff >= raw.length;
    zlib.push(last ? 1 : 0, block.length & 255, block.length >>> 8, ~block.length & 255, (~block.length >>> 8) & 255, ...block);
    if (last) break;
  }
  let s1 = 1, s2 = 0;
  for (const byte of raw) { s1 = (s1 + byte) % 65521; s2 = (s2 + s1) % 65521; }
  zlib.push(...u32(((s2 << 16) | s1) >>> 0));
  const ihdr = new Uint8Array([...u32(width), ...u32(height), 8, 2, 0, 0, 0]);
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', ihdr), ...chunk('IDAT', new Uint8Array(zlib)), ...chunk('IEND', new Uint8Array(0))]);
}

const urls = new Map<string, string>();
/** The tile in a colour's hue as a PNG data URL, built once per colour. */
export function tintedTileUrl(colour: string): string {
  let url = urls.get(colour);
  if (!url) {
    url = `data:image/png;base64,${encodeBase64(rgbPng(TILE_TEXTURE_SIZE, TILE_TEXTURE_SIZE, tintedTilePixels(colour)))}`;
    urls.set(colour, url);
  }
  return url;
}
