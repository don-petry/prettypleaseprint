import { z } from "zod";

/**
 * Whether a model fits the printer: the build volume, a model's stored size,
 * and the rule that compares them.
 *
 * Pure — no database, no request — so `verify:models` holds the rule to its
 * cases directly. Where the volume comes from is `src/lib/settings.ts`.
 *
 * The answer is only ever a warning. A model can be scaled, tilted or cut in
 * the slicer, so not fitting as supplied is a thing to say, not a reason to
 * refuse a request.
 */

/** Millimetres. Width is the model's x, depth its y, height its z. */
export type BuildVolume = { width: number; depth: number; height: number };
/** A model's bounding box in millimetres, as `inspectModel` measures it. */
export type ModelSize = { x: number; y: number; z: number };

/** Three metres is past any printer this app is for, and catches a slipped digit. */
export const MAX_BUILD_MM = 3000;

/**
 * As it is stored and as the form sends it: width, depth, height — all three,
 * or none at all, which means "not set". A plate with no height is not
 * something to check a model against.
 */
export const BuildVolumeInput = z
  .array(z.number().min(1).max(MAX_BUILD_MM))
  .refine((list) => list.length === 0 || list.length === 3, { message: "width, depth and height, or none" });

export function toBuildVolume(list: readonly number[] | null | undefined): BuildVolume | null {
  const parsed = BuildVolumeInput.safeParse(list ?? []);
  if (!parsed.success || parsed.data.length === 0) return null;
  const [width, depth, height] = parsed.data as [number, number, number];
  return { width, depth, height };
}

/** `BUILD_VOLUME`: "220x220x250", with `x` or `×`. `null` when it is not that. */
export function parseBuildVolume(raw: string): BuildVolume | null {
  const parts = raw.split(/[x×]/i).map((part) => part.trim());
  return parts.every((part) => /^\d+(\.\d+)?$/.test(part)) ? toBuildVolume(parts.map(Number)) : null;
}

type StoredSize = { sizeX: number | null; sizeY: number | null; sizeZ: number | null };

/**
 * The measured size as the ticket's columns. A box that is not three finite
 * numbers — a file can hold any coordinate it likes — is stored as unmeasured
 * rather than as something neither JSON nor a comparison can use.
 */
export function sizeColumns(size: ModelSize): StoredSize {
  const finite = [size.x, size.y, size.z].every(Number.isFinite);
  return finite ? { sizeX: size.x, sizeY: size.y, sizeZ: size.z } : { sizeX: null, sizeY: null, sizeZ: null };
}

/** A ticket's size, or `null` for one filed before sizes were stored. */
export function storedSize(story: StoredSize): ModelSize | null {
  const { sizeX: x, sizeY: y, sizeZ: z } = story;
  return x === null || y === null || z === null ? null : { x, y, z };
}

export type Dimension = keyof BuildVolume;
export type Misfit = {
  /** Each dimension that is too large, with what the printer takes. */
  over: { dimension: Dimension; size: number; limit: number }[];
  /** True when turning it 90° on the plate makes the whole model fit. */
  fitsTurned: boolean;
};

const tenth = (mm: number) => Math.round(mm * 10) / 10;

/**
 * What is too large, or `null` when the model fits — or when there is nothing
 * to compare: no volume set, or no size stored.
 *
 * Exactly the size of the printer fits. Sizes are measured to a tenth of a
 * millimetre, so the volume is compared at a tenth too: otherwise a 118.37 mm
 * model, measured as 118.4, would be too deep for a 118.37 mm plate.
 */
export function checkFit(size: ModelSize | null, volume: BuildVolume | null): Misfit | null {
  if (!size || !volume) return null;
  const tooLarge = (mm: number, limit: number) => tenth(mm) > tenth(limit);

  const over = (
    [
      { dimension: "width", size: size.x, limit: volume.width },
      { dimension: "depth", size: size.y, limit: volume.depth },
      { dimension: "height", size: size.z, limit: volume.height },
    ] as const
  ).filter((d) => tooLarge(d.size, d.limit));
  if (over.length === 0) return null;

  return {
    over,
    fitsTurned:
      !tooLarge(size.y, volume.width) && !tooLarge(size.x, volume.depth) && !tooLarge(size.z, volume.height),
  };
}
