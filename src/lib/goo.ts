import type { FileHandle } from "node:fs/promises";

/**
 * Reads a `.goo` file, the sliced format of ELEGOO's resin printers, enough to
 * say whether it is one, whether it is whole, and what it claims about itself.
 *
 * Untrusted input, up to hundreds of megabytes. So nothing is read by a length
 * the file gives: the header has a fixed size, and the walk over the layers
 * reads the same few bytes for each and only ever steps forward. The pixels are
 * never decoded; the printer does that, and checks the file its own way too.
 *
 * Only the published V3.0 layout is accepted. V5 files put tables after the
 * header that nothing here could check, so they are refused by name.
 *
 * Layout: ELEGOO's published "GOO file format" document. Big-endian throughout.
 */

const HEADER = 0x2fb95;
const MAGIC = Buffer.from([0x07, 0, 0, 0, 0x44, 0x4c, 0x50, 0]);
const CRLF = 0x0d0a;
/** A layer's settings, a line break, and the length of its image. */
const LAYER_HEAD = 64 + 2 + 4;
const ENDING = Buffer.from([0, 0, 0, 0x07, 0, 0, 0, 0x44, 0x4c, 0x50, 0]);
const PREVIEW = { at: 0x69e4, side: 290 };
/** Far past any real print: 100,000 layers of 0.01 mm are a meter. */
const MAX_LAYERS = 100_000;

export type SlicedAbout = {
  resolutionX: number;
  resolutionY: number;
  layers: number;
  /** Null for any of these the file gives no usable number for. */
  layerHeightMm: number | null;
  exposureS: number | null;
  bottomExposureS: number | null;
  bottomLayers: number | null;
  printSeconds: number | null;
  volumeMl: number | null;
  /** The machine and resin profile it was sliced for, in its own words. */
  machine: string;
  resin: string;
  software: string;
};

export type GooProblem = "not_goo" | "version" | "damaged";

export const GOO_PROBLEM: Record<GooProblem, string> = {
  not_goo: "That is not a .goo file.",
  version: "That .goo file is not version 3.0, the only one this can check. Export it as V3.0.",
  damaged: "That .goo file is cut short or damaged. Slice it again.",
};

/** Text up to the first NUL, without anything that is not printable ASCII. */
const text = (head: Buffer, at: number, size: number) => {
  const raw = head.subarray(at, at + size);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? size : end).toString("latin1").replace(/[^\x20-\x7e]/g, "").trim();
};

const positive = (n: number, max: number) => (Number.isFinite(n) && n > 0 && n <= max ? Number(n.toPrecision(6)) : null);

export async function readGoo(
  file: FileHandle,
  size: number,
): Promise<{ ok: true; about: SlicedAbout } | { ok: false; problem: GooProblem }> {
  const no = (problem: GooProblem) => ({ ok: false, problem }) as const;

  const head = Buffer.alloc(HEADER);
  const got = await fill(file, head, 0);
  if (got < 12 || !head.subarray(4, 12).equals(MAGIC)) return no("not_goo");
  if (head.toString("latin1", 0, 4) !== "V3.0") return no("version");
  if (got < HEADER || head.readUInt16BE(0x69e2) !== CRLF || head.readUInt16BE(0x2faec) !== CRLF) return no("damaged");
  if (head.readUInt32BE(0x2fb8e) !== HEADER) return no("damaged");

  const layers = head.readUInt32BE(0x2faee);
  const resolutionX = head.readUInt16BE(0x2faf2);
  const resolutionY = head.readUInt16BE(0x2faf4);
  if (layers < 1 || layers > MAX_LAYERS || !resolutionX || !resolutionY) return no("damaged");

  // From layer to layer by their lengths, which must lead exactly to the end.
  let at = HEADER;
  const step = Buffer.alloc(LAYER_HEAD + 1);
  const tail = Buffer.alloc(2);
  for (let i = 0; i < layers; i++) {
    if ((await fill(file, step, at)) < step.length) return no("damaged");
    const length = step.readUInt32BE(66);
    // An image is at least its marker and its checksum.
    if (step.readUInt16BE(64) !== CRLF || length < 2 || step[LAYER_HEAD] !== 0x55) return no("damaged");
    at += LAYER_HEAD + length;
    if (at + 2 + ENDING.length > size) return no("damaged");
    if ((await fill(file, tail, at)) < 2 || tail.readUInt16BE(0) !== CRLF) return no("damaged");
    at += 2;
  }
  const ending = Buffer.alloc(ENDING.length);
  if (at + ENDING.length !== size || (await fill(file, ending, at)) < ending.length || !ending.equals(ENDING)) {
    return no("damaged");
  }

  return {
    ok: true,
    about: {
      resolutionX,
      resolutionY,
      layers,
      layerHeightMm: positive(head.readFloatBE(0x2fb04), 10),
      exposureS: positive(head.readFloatBE(0x2fb08), 3600),
      bottomExposureS: positive(head.readFloatBE(0x2fb29), 3600),
      bottomLayers: positive(head.readUInt32BE(0x2fb2d), layers),
      printSeconds: positive(head.readUInt32BE(0x2fb76), 60 * 86_400),
      volumeMl: positive(head.readFloatBE(0x2fb7a), 100_000),
      software: text(head, 0x0c, 32),
      machine: text(head, 0x7c, 32) || text(head, 0x5c, 32),
      resin: text(head, 0x9c, 32),
    },
  };
}

/** The larger of the two pictures in the header, as rows of RGB. */
export async function readGooPreview(file: FileHandle): Promise<{ side: number; rgb: Buffer } | null> {
  const { at, side } = PREVIEW;
  const raw = Buffer.alloc(side * side * 2);
  if ((await fill(file, raw, at)) < raw.length) return null;
  const rgb = Buffer.alloc(side * side * 3);
  for (let i = 0; i < side * side; i++) {
    const v = raw.readUInt16BE(i * 2);
    rgb[i * 3] = ((v >> 11) & 31) * 255 / 31;
    rgb[i * 3 + 1] = ((v >> 5) & 63) * 255 / 63;
    rgb[i * 3 + 2] = (v & 31) * 255 / 31;
  }
  return { side, rgb };
}

/** Fills `into` from `position`, and says how much there was. */
export async function fill(file: FileHandle, into: Buffer, position: number): Promise<number> {
  let done = 0;
  while (done < into.length) {
    const { bytesRead } = await file.read(into, done, into.length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}
