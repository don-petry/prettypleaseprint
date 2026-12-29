/**
 * A still picture of a mesh, as a PNG, drawn on the server.
 *
 * Pure: no database, no file format, no GPU and no browser. `models.ts` reads
 * the file and hands over triangles; `library-picture.ts` decides when to draw
 * and where the result is kept.
 *
 * It is a plain software rasterizer with a depth buffer. It holds the picture
 * and never the mesh: triangles are read one at a time, three times over (how
 * big, where on the page, then drawn), so what it costs in memory is the same
 * 10 MB for twelve triangles and for eight million.
 *
 * Two things bound the time, because a file can be built to be slow. It gives
 * up after `limitMs`, which counts the pixels covered and not only the
 * triangles. And it lets go of the thread every few milliseconds, so a page
 * somebody else asked for does not wait for a picture.
 */
import { constants, crc32, deflate } from "node:zlib";
import { promisify } from "node:util";

import type { Soup } from "@/lib/mesh-volume";

/** Twice the size of a card's frame, for a phone's screen. */
export const PICTURE_WIDTH = 640;
export const PICTURE_HEIGHT = 480;

/** Drawn at twice that and averaged, which is what smooths the outline. */
const FINE = 2;
const W = PICTURE_WIDTH * FINE;
const H = PICTURE_HEIGHT * FINE;
const MARGIN = 0.04;

export const PICTURE_LIMIT_MS = 15_000;
/** How long the thread is held at a time. */
const HOLD_MS = 12;

// ---------------------------------------------------------------------------
// Where it is seen from
// ---------------------------------------------------------------------------

/*
 * From in front, a little to one side and above, with Z up. The 3D view
 * (src/components/model-viewer.tsx) opens on the front from about that height
 * and turns, passing this side of the model in its first seconds, so the
 * picture and what it opens agree. Its stand is also tipped a little, which
 * reads as leaning when nothing moves, so that is left out here.
 */
const TURN = 0.45; // radians to the left of straight in front
const RISE = 0.52; // and above level
/** In lengths of the model's longest side; about the viewer's. */
const DISTANCE = 2;

type Vec = [number, number, number];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec): Vec => {
  const length = Math.hypot(...a);
  return [a[0] / length, a[1] / length, a[2] / length];
};

/** The camera's own axes, in the file's: towards it, to its right, and up. */
const BACK: Vec = [-Math.sin(TURN) * Math.cos(RISE), -Math.cos(TURN) * Math.cos(RISE), Math.sin(RISE)];
const RIGHT = unit(cross([0, 0, 1], BACK));
const ABOVE = cross(BACK, RIGHT);
const EYE = BACK.map((v) => v * DISTANCE) as Vec;

// ---------------------------------------------------------------------------
// How it is lit
// ---------------------------------------------------------------------------

/*
 * In the colour the viewer gives a model that has none, aqua, written out
 * because a picture is a file and cannot read a CSS variable. The background
 * is left clear, so the card's own colour shows through.
 *
 * The lights are not the viewer's. Those are set for something that turns; on
 * a still they leave the top and the front of a box the same shade. This one
 * lamp gives the top, the front and the side three.
 */
const AQUA = [0x14, 0xb3, 0xae] as const; // --color-aqua
const LAMP = unit([0.34, -0.36, 0.85]);

const light = (n: Vec): number => 0.25 + 0.08 * n[2] + 0.72 * Math.max(0, dot(n, LAMP));

/** Shades on the page, 1 being darkest. Evenly spaced to the eye, not in light. */
const SHADES = 63;
const GAMMA = 2.2;
const shadeOf = (amount: number) => Math.min(SHADES, Math.max(1, Math.round(Math.min(1, amount) ** (1 / GAMMA) * SHADES)));

/** How much darker the line is where one thing passes in front of another. */
const LINE = 0.72;
/** The jump in depth, as a share of the depth there, that draws one. */
const LINE_STEP = 0.012;

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/** Thrown out of the drawing when its time is up. */
class TooSlow extends Error {}

/** Counts work, looks at the clock now and then, and gives others a turn. */
function pacer(limitMs: number) {
  const until = performance.now() + limitMs;
  let holdUntil = performance.now() + HOLD_MS;
  let work = 0;
  return {
    /** Whether `amount` more makes it time to `rest`. */
    due: (amount: number) => (work += amount) > 60_000,
    async rest() {
      work = 0;
      const now = performance.now();
      if (now > until) throw new TooSlow();
      if (now < holdUntil) return;
      await new Promise((resolve) => setImmediate(resolve));
      holdUntil = performance.now() + HOLD_MS;
    },
  };
}

/**
 * The picture, or `null` when there is none to be had: nothing in the mesh has
 * an area to show, or it took longer than `limitMs`.
 */
export async function drawPicture(faces: readonly Soup[], limitMs = PICTURE_LIMIT_MS): Promise<Uint8Array | null> {
  const canvas = spare ?? { depth: new Float32Array(W * H), shades: new Uint8Array(W * H) };
  spare = null;
  canvas.depth.fill(0);
  canvas.shades.fill(0);
  try {
    return (await rasterize(faces, pacer(limitMs), canvas)) ? await encode(canvas.shades) : null;
  } catch (error) {
    if (error instanceof TooSlow) return null;
    throw error;
  } finally {
    spare = canvas;
  }
}

/** `depth` is 1/depth, so larger is nearer and 0 is nothing; `shades` as `shadeOf`. */
type Canvas = { depth: Float32Array; shades: Uint8Array };
/**
 * The last one used, 6 MB, kept for the next. A page of two dozen drawn one
 * after another would otherwise leave 150 MB waiting to be collected.
 */
let spare: Canvas | null = null;

/** False when nothing was drawn. */
async function rasterize(faces: readonly Soup[], pace: ReturnType<typeof pacer>, { depth, shades }: Canvas): Promise<boolean> {
  const t = new Float64Array(9);

  // How big it is, and where its middle is.
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const soup of faces) {
    for (let i = 0; i < soup.triangles; i++) {
      soup.read(i, t);
      for (let c = 0; c < 9; c++) {
        const v = t[c]!, axis = c % 3;
        if (!Number.isFinite(v)) continue;
        if (v < min[axis]!) min[axis] = v;
        if (v > max[axis]!) max[axis] = v;
      }
      if (pace.due(10)) await pace.rest();
    }
  }
  const size = [max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!] as Vec;
  const largest = Math.max(...size);
  if (!(largest > 0) || !Number.isFinite(largest)) return false;
  const middle = [min[0]! + size[0] / 2, min[1]! + size[1] / 2, min[2]! + size[2] / 2] as Vec;

  // The model is drawn one unit across, so the camera is further away than its
  // corners reach and nothing is ever behind it.
  /** Page position and 1/depth of the corners in `t`, into `p`. */
  const p = new Float64Array(9);
  const project = (soup: Soup, i: number) => {
    soup.read(i, t);
    for (let c = 0; c < 9; c += 3) {
      const x = (t[c] = (t[c]! - middle[0]) / largest);
      const y = (t[c + 1] = (t[c + 1]! - middle[1]) / largest);
      const z = (t[c + 2] = (t[c + 2]! - middle[2]) / largest);
      const near = 1 / (DISTANCE - (x * BACK[0] + y * BACK[1] + z * BACK[2]));
      p[c] = (x * RIGHT[0] + y * RIGHT[1] + z * RIGHT[2]) * near;
      p[c + 1] = -(x * ABOVE[0] + y * ABOVE[1] + z * ABOVE[2]) * near;
      p[c + 2] = near;
    }
    // One number that is not finite makes the sum so.
    return Number.isFinite(p[0]! + p[1]! + p[2]! + p[3]! + p[4]! + p[5]! + p[6]! + p[7]! + p[8]!);
  };

  // Where that puts it on the page, so that it fills the frame.
  let left = Infinity, top = Infinity, rightmost = -Infinity, bottom = -Infinity;
  for (const soup of faces) {
    for (let i = 0; i < soup.triangles; i++) {
      if (project(soup, i)) {
        for (let c = 0; c < 9; c += 3) {
          left = Math.min(left, p[c]!); rightmost = Math.max(rightmost, p[c]!);
          top = Math.min(top, p[c + 1]!); bottom = Math.max(bottom, p[c + 1]!);
        }
      }
      if (pace.due(20)) await pace.rest();
    }
  }
  const room = 1 - 2 * MARGIN;
  const scale = Math.min((W * room) / (rightmost - left), (H * room) / (bottom - top));
  if (!(scale > 0) || !Number.isFinite(scale)) return false;
  const moveX = W / 2 - ((left + rightmost) / 2) * scale;
  const moveY = H / 2 - ((top + bottom) / 2) * scale;

  let drawn = false;
  for (const soup of faces) {
    for (let i = 0; i < soup.triangles; i++) {
      if (pace.due(20)) await pace.rest();
      if (!project(soup, i)) continue;
      const x0 = p[0]! * scale + moveX, y0 = p[1]! * scale + moveY, d0 = p[2]!;
      const x1 = p[3]! * scale + moveX, y1 = p[4]! * scale + moveY, d1 = p[5]!;
      const x2 = p[6]! * scale + moveX, y2 = p[7]! * scale + moveY, d2 = p[8]!;
      const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (area === 0) continue;

      // Pixels whose middle may be inside. Often none: a fine mesh has more
      // triangles than the picture has pixels.
      const fromX = Math.max(0, Math.ceil(Math.min(x0, x1, x2) - 0.5)), toX = Math.min(W - 1, Math.floor(Math.max(x0, x1, x2) - 0.5));
      const fromY = Math.max(0, Math.ceil(Math.min(y0, y1, y2) - 0.5)), toY = Math.min(H - 1, Math.floor(Math.max(y0, y1, y2) - 0.5));
      if (fromX > toX || fromY > toY) continue;

      const e1: Vec = [t[3]! - t[0]!, t[4]! - t[1]!, t[5]! - t[2]!];
      const e2: Vec = [t[6]! - t[0]!, t[7]! - t[1]!, t[8]! - t[2]!];
      const normal = unit(cross(e1, e2));
      // Both sides are drawn, each as if it faced the camera: which way a file
      // winds its triangles is not to be relied on, and an open one has insides.
      if (dot(normal, [EYE[0] - t[0]!, EYE[1] - t[1]!, EYE[2] - t[2]!]) < 0) normal.forEach((v, axis) => (normal[axis] = -v));
      const amount = light(normal);
      if (!Number.isFinite(amount)) continue;
      const shade = shadeOf(amount);

      // Weights of corners 1 and 2 at a pixel, and how they change along a row.
      const w1x = (y2 - y0) / area, w1y = -(x2 - x0) / area;
      const w2x = -(y1 - y0) / area, w2y = (x1 - x0) / area;
      for (let y = fromY; y <= toY; y++) {
        const dy = y + 0.5 - y0;
        let w1 = (fromX + 0.5 - x0) * w1x + dy * w1y;
        let w2 = (fromX + 0.5 - x0) * w2x + dy * w2y;
        for (let x = fromX, at = y * W + fromX; x <= toX; x++, at++, w1 += w1x, w2 += w2x) {
          if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue;
          const d = d0 + w1 * (d1 - d0) + w2 * (d2 - d0);
          if (d <= depth[at]!) continue;
          depth[at] = d;
          shades[at] = shade;
          drawn = true;
        }
      }
      if (pace.due((toX - fromX + 1) * (toY - fromY + 1))) await pace.rest();
    }
  }
  if (drawn) outline(depth, shades);
  return drawn;
}

/**
 * Darken the far side of every edge where the depth jumps. Without it a raised
 * letter on a plate is the same colour as the plate, and cannot be read.
 *
 * 1/depth runs in a straight line across a flat face however it is tilted, so
 * a pixel that is off the line between its neighbours is at a real edge.
 */
function outline(depth: Float32Array, shades: Uint8Array) {
  for (let y = 1; y < H - 1; y++) {
    for (let at = y * W + 1; at < (y + 1) * W - 1; at++) {
      const here = depth[at]!;
      if (here === 0) continue;
      const step = here * LINE_STEP;
      const l = depth[at - 1]!, r = depth[at + 1]!, u = depth[at - W]!, d = depth[at + W]!;
      if (l + r - 2 * here > step || u + d - 2 * here > step) shades[at] = Math.max(1, Math.round(shades[at]! * LINE));
    }
  }
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

/** Colour 0 is clear; the rest are each shade at each share of a pixel covered. */
const COVERED = FINE * FINE;
const paletteIndex = (shade: number, covered: number) => (covered - 1) * SHADES + shade;

function palette(): { colours: Buffer; clear: Buffer } {
  const count = COVERED * SHADES + 1;
  const colours = Buffer.alloc(count * 3);
  const clear = Buffer.alloc(count);
  for (let covered = 1; covered <= COVERED; covered++) {
    for (let shade = 1; shade <= SHADES; shade++) {
      const index = paletteIndex(shade, covered);
      AQUA.forEach((channel, c) => (colours[index * 3 + c] = Math.round((channel * shade) / SHADES)));
      clear[index] = Math.round((255 * covered) / COVERED);
    }
  }
  return { colours, clear };
}

function chunk(name: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(name, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** An indexed PNG: one byte a pixel before compression, and nothing to add. */
async function encode(shades: Uint8Array): Promise<Uint8Array> {
  const rows = Buffer.alloc((PICTURE_WIDTH + 1) * PICTURE_HEIGHT); // each led by filter 0, "as it is"
  for (let y = 0; y < PICTURE_HEIGHT; y++) {
    for (let x = 0; x < PICTURE_WIDTH; x++) {
      let covered = 0, sum = 0;
      for (let fy = 0; fy < FINE; fy++) {
        for (let fx = 0; fx < FINE; fx++) {
          const shade = shades[(y * FINE + fy) * W + x * FINE + fx]!;
          if (shade === 0) continue;
          covered++;
          sum += shade;
        }
      }
      if (covered > 0) rows[y * (PICTURE_WIDTH + 1) + 1 + x] = paletteIndex(Math.round(sum / covered), covered);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(PICTURE_WIDTH, 0);
  header.writeUInt32BE(PICTURE_HEIGHT, 4);
  header.set([8, 3, 0, 0, 0], 8); // 8 bits, indexed, and the only way to do the rest
  const { colours, clear } = palette();
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("PLTE", colours),
    chunk("tRNS", clear),
    chunk("IDAT", await promisify(deflate)(rows, { level: constants.Z_BEST_COMPRESSION })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Square and in full colour: the picture a sliced file carries (src/lib/goo.ts). */
export async function encodeRgb(side: number, rgb: Buffer): Promise<Uint8Array> {
  const rows = Buffer.alloc((side * 3 + 1) * side); // led by filter 0, as above
  for (let y = 0; y < side; y++) rgb.copy(rows, y * (side * 3 + 1) + 1, y * side * 3, (y + 1) * side * 3);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", await promisify(deflate)(rows)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
