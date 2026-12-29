import "server-only";
import { closeSync, openSync, readSync, fstatSync } from "node:fs";

import type { Soup } from "@/lib/mesh-volume";
import { binaryStlLength, binaryStlSoup, facesOf } from "@/lib/models";
import { drawPicture } from "@/lib/picture";
import { pathFor, pictureKeyFor, putModel, readModel } from "@/lib/storage";
import { MAX_TRIANGLES } from "@/lib/upload-limits";
import { acquireSlot, releaseSlot } from "@/lib/upload-slots";

/**
 * The library's pictures: when they are drawn, and where they are kept.
 *
 * A picture is made when a model is added, or replaces another, from the
 * triangles that were read to measure it. A model that has none, because it was added before there were
 * pictures or because the app stopped halfway, gets one the first time
 * somebody's page asks. Either way it is kept beside the model under the
 * model's own key, so there is no column to migrate, nothing to run after an
 * upgrade, and deleting the one deletes the other (src/lib/storage.ts). An
 * entry's new file has a new key, so it can never be shown with the picture of
 * the old one.
 */

/** Long enough for a slow disk not to be read a triangle at a time. */
const WINDOW = 1024 * 1024;

/**
 * What requests share: the pictures being drawn now, the one queue they stand
 * in, and the models that could not be drawn. On `globalThis` for the reason
 * `upload-slots.ts` gives.
 *
 * `undrawable` is forgotten on a restart, which is the retry.
 */
type Studio = { drawing: Map<string, Promise<Drawn>>; last: Promise<unknown>; undrawable: Set<string> };
const KEY = Symbol.for("ppp.library-pictures");
const holder = globalThis as unknown as Record<symbol, Studio | undefined>;
const studio: Studio = (holder[KEY] ??= { drawing: new Map(), last: Promise.resolve(), undrawable: new Set() });

/** The PNG; or "none", there will not be one; or "busy", ask again later. */
type Drawn = Uint8Array | "none" | "busy";

/**
 * Draw a model that an entry has just been given. Never throws: a model with no picture is
 * still a model, and its card has the button it always had.
 */
export async function drawAdded(storageKey: string, faces: () => Soup[] | null): Promise<void> {
  try {
    await keep(storageKey, faces());
  } catch (error) {
    console.error("[library] no picture was made of", storageKey, error);
  }
}

/**
 * The picture of a stored model, drawn now if there is none yet.
 *
 * One at a time, however many are asked for: a page of two dozen without
 * pictures asks for all of them at once, and each may be a file of a hundred
 * megabytes. The rest wait their turn, and two people asking for the same one
 * share it.
 */
export async function pictureOf(storageKey: string): Promise<Drawn> {
  const kept = await readModel(pictureKeyFor(storageKey));
  if (kept) return kept;
  if (studio.undrawable.has(storageKey)) return "none";

  let drawing = studio.drawing.get(storageKey);
  if (!drawing) {
    drawing = studio.last.then(() => drawStored(storageKey)).finally(() => studio.drawing.delete(storageKey));
    studio.drawing.set(storageKey, drawing);
    studio.last = drawing.catch(() => {});
  }
  return drawing;
}

async function drawStored(storageKey: string): Promise<Drawn> {
  const file = openBinaryStl(storageKey);
  if (file) {
    try {
      return await keep(storageKey, [file.soup]);
    } finally {
      file.close();
    }
  }

  // The other formats have to be held whole to be read, as on an upload, so
  // this takes one of the same slots and the two together stay bounded.
  if (!(await acquireSlot())) return "busy";
  try {
    const bytes = await readModel(storageKey);
    if (!bytes) throw new Error(`an entry names a file that is not on disk: ${storageKey}`);
    let faces: Soup[] | null = null;
    try {
      faces = facesOf(storageKey, bytes);
    } catch (error) {
      console.error("[library] could not be read for a picture", storageKey, error);
    }
    return await keep(storageKey, faces);
  } finally {
    releaseSlot();
  }
}

/** Draw it and store it. What cannot be drawn is not tried again. */
async function keep(storageKey: string, faces: Soup[] | null): Promise<Drawn> {
  let png: Uint8Array | null = null;
  try {
    png = faces && (await drawPicture(faces));
  } catch (error) {
    console.error("[library] could not be drawn", storageKey, error);
  }
  if (!png) {
    studio.undrawable.add(storageKey);
    return "none";
  }
  // Shown even if it cannot be kept; the next visit draws it again.
  await putModel(pictureKeyFor(storageKey), png).catch((error) =>
    console.error("[library] a picture was not stored", storageKey, error));
  return png;
}

/**
 * A stored binary STL, read a window at a time and never held. Null when the
 * file is something else. Most of a library is these, and the largest files
 * are, so this is what keeps the first visit after an upgrade cheap.
 *
 * The reads are synchronous because a triangle's reader is. Each is a megabyte
 * from a local disk, and the drawing lets others in between.
 */
function openBinaryStl(storageKey: string): { soup: Soup; close: () => void } | null {
  if (!storageKey.endsWith(".stl")) return null;
  const fd = openSync(pathFor(storageKey), "r");
  const close = () => closeSync(fd);
  try {
    const { size } = fstatSync(fd);
    const count = Buffer.alloc(4);
    readSync(fd, count, 0, 4, 80);
    const triangles = count.readUInt32LE(0);
    if (triangles > MAX_TRIANGLES || size !== binaryStlLength(triangles)) {
      close();
      return null;
    }

    const held = Buffer.alloc(Math.min(size, WINDOW));
    const view = new DataView(held.buffer, held.byteOffset, held.byteLength);
    let start = 0, end = 0;
    const soup = binaryStlSoup(triangles, (from, to) => {
      if (from < start || to > end) {
        start = from;
        end = from + readSync(fd, held, 0, held.length, from);
        if (end < to) throw new Error(`${storageKey} is shorter than it was`);
      }
      return { view, start };
    });
    return { soup, close };
  } catch (error) {
    close();
    throw error;
  }
}
