import { z } from "zod";

import { VOLUME_UNKNOWN } from "@/lib/mesh-volume";

/**
 * Roughly how long a resin print takes and what it costs.
 *
 * Pure — no database, no request — so `verify:models` holds the arithmetic to
 * its cases directly. Where the settings come from is `src/lib/settings.ts`.
 *
 * Only resin, because only there does the app hold enough to say something. A
 * masked resin printer cures a whole layer at once, so the time follows from
 * the height, and the material from the volume, without knowing how a slicer
 * would fill the model. Filament has neither property (see "Why there is no
 * print-time estimate" in docs/architecture.md).
 *
 * A figure needs every part of it: with a setting or a measurement missing
 * the answer is `null`, never a zero and never an assumed default.
 */

const between = (min: number, max: number) => z.number().min(min).max(max);

/**
 * How the printer lays a layer. Seconds are the whole of a layer, exposure
 * and lift together: the time from one layer to the next.
 */
const Timing = z.strictObject({
  layerMm: between(0.005, 1),
  layerSeconds: between(0.1, 600),
  bottomLayers: between(0, 200).int(),
  bottomSeconds: between(0, 3600),
  finishMinutes: between(0, 1440),
});
export type ResinTiming = z.infer<typeof Timing>;

const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

/** What a litre costs, and how much more than the model itself is used up. */
const Cost = z.strictObject({
  price: between(0.01, 100_000_000),
  currency: z.string().toUpperCase().refine((code) => CURRENCIES.has(code), { message: "not a currency code" }),
  extraPercent: between(0, 500),
});
export type ResinCost = z.infer<typeof Cost>;

export const TIMING_FIELDS = ["layerMm", "layerSeconds", "bottomLayers", "bottomSeconds", "finishMinutes"] as const;
export const COST_FIELDS = ["price", "currency", "extraPercent"] as const;

/**
 * Both are written the same way in the environment and in the settings row:
 * `layerMm=0.05 layerSeconds=9 …`, every name once, in any order. One text
 * and one parser, so a value pinned from outside and one saved on the page
 * cannot be held to different rules. `null` when it is not exactly that.
 */
function parse<T>(schema: z.ZodType<T>, raw: string): T | null {
  const values: Record<string, unknown> = {};
  for (const pair of raw.trim().split(/[\s,]+/)) {
    const [, name, value] = /^([a-zA-Z]+)=([\w.]+)$/.exec(pair) ?? [];
    if (name === undefined || value === undefined || Object.hasOwn(values, name)) return null;
    // Four decimals at most, so that writing a figure back never needs "1e-7".
    values[name] = /^\d+(\.\d{1,4})?$/.test(value) ? Number(value) : value;
  }
  const parsed = schema.safeParse(values);
  return parsed.success ? parsed.data : null;
}

export const parseResinTiming = (raw: string): ResinTiming | null => parse(Timing, raw);
export const parseResinCost = (raw: string): ResinCost | null => parse(Cost, raw);

const write = (fields: readonly string[], values: Record<string, unknown>) =>
  fields.map((name) => `${name}=${String(values[name])}`).join(" ");
export const writeResinTiming = (timing: ResinTiming): string => write(TIMING_FIELDS, timing);
export const writeResinCost = (cost: ResinCost): string => write(COST_FIELDS, cost);

/**
 * What a form sent, in the order of `fields`, as that text. All empty is "not
 * set". Some empty is a text that does not parse, so that a forgotten field is
 * refused rather than read as a zero.
 */
export function resinText(fields: readonly string[], typed: readonly string[]): string | null {
  const values = typed.map((v) => v.trim());
  if (values.every((v) => v === "")) return null;
  if (values.length !== fields.length) return "incomplete";
  return fields.map((name, i) => `${name}=${values[i]}`).join(" ");
}

/** The stored text, held to the parser and put in one form. */
const stored = <T>(read: (raw: string) => T | null, put: (value: T) => string) =>
  z.string().max(200).transform((raw, ctx) => {
    const value = read(raw);
    if (value !== null) return put(value);
    ctx.addIssue({ code: "custom", message: "not complete, or out of range" });
    return z.NEVER;
  });
export const ResinTimingText = stored(parseResinTiming, writeResinTiming);
export const ResinCostText = stored(parseResinCost, writeResinCost);

// ---------------------------------------------------------------------------
// The estimates
// ---------------------------------------------------------------------------

export type TimeEstimate = {
  /** Printing, washing and curing, for one plate. */
  minutes: number;
  /** How much of that is washing and curing. */
  finishMinutes: number;
  layers: number;
};

/**
 * One plate, however many copies are on it: a layer takes as long to cure
 * with six models in it as with one. `height` is as the file lies; tilting
 * the model or standing it on supports makes it taller.
 */
export function estimateTime(height: number | null, timing: ResinTiming | null): TimeEstimate | null {
  if (timing === null || height === null || !Number.isFinite(height) || height <= 0) return null;
  // A part layer is printed as a whole one. The nudge is for binary fractions:
  // 4.35 / 0.05 comes out a hair over 87, which is not an 88th layer.
  const layers = Math.ceil(height / timing.layerMm - 1e-6);
  const bottom = Math.min(layers, timing.bottomLayers);
  const seconds = bottom * timing.bottomSeconds + (layers - bottom) * timing.layerSeconds;
  return { minutes: Math.round(seconds / 60 + timing.finishMinutes), finishMinutes: timing.finishMinutes, layers };
}

export type CostEstimate = {
  /** In `currency`, for every copy. Not rounded to what a coin is worth. */
  amount: number;
  currency: string;
  /** Resin for every copy, with the allowance in it. */
  resinMl: number;
  extraPercent: number;
};

/** The same at both ends, for a model whose volume is a range. */
export type CostRange = {
  currency: string;
  extraPercent: number;
  min: { amount: number; resinMl: number };
  max: { amount: number; resinMl: number };
};

/** Why there is no cost: what the mesh says of itself, or that it was never asked. */
export const COST_UNKNOWN = [...VOLUME_UNKNOWN, "not_measured"] as const;
export type CostUnknown = (typeof COST_UNKNOWN)[number];

/** The model as a solid; hollowing it in the slicer uses less. */
export function estimateCost(volumeMm3: number | null, quantity: number, cost: ResinCost | null): CostEstimate | null {
  if (cost === null || volumeMm3 === null || !Number.isFinite(volumeMm3) || volumeMm3 <= 0) return null;
  const ml = (volumeMm3 / 1000) * quantity * (1 + cost.extraPercent / 100);
  const figures = (n: number) => Number(n.toPrecision(4));
  return {
    amount: figures((ml / 1000) * cost.price),
    currency: cost.currency,
    resinMl: figures(ml),
    extraPercent: cost.extraPercent,
  };
}

/** What a ticket keeps of its model's volume; a figure, a range, a reason or nothing. */
type StoredVolume = {
  volumeMm3: number | null;
  volumeMinMm3: number | null;
  volumeMaxMm3: number | null;
  volumeUnknown: string | null;
};

function estimateCostRange(story: StoredVolume, quantity: number, cost: ResinCost | null): CostRange | null {
  const min = estimateCost(story.volumeMinMm3, quantity, cost);
  const max = estimateCost(story.volumeMaxMm3, quantity, cost);
  if (!min || !max) return null;
  const end = ({ amount, resinMl }: CostEstimate) => ({ amount, resinMl });
  return { currency: min.currency, extraPercent: min.extraPercent, min: end(min), max: end(max) };
}

export type ResinSettings = { timing: ResinTiming | null; cost: ResinCost | null };
/**
 * Of `cost`, `costRange` and `costUnknown` one is set when the owner has given
 * a price, and none otherwise. A range is not put in `cost`, where whoever
 * reads only that would take one end of it for the answer.
 */
export type ResinEstimate = {
  time: TimeEstimate | null;
  cost: CostEstimate | null;
  costRange: CostRange | null;
  costUnknown: CostUnknown | null;
};

/** Once it is printed, or never will be, there is nothing left to estimate. */
const SETTLED: readonly string[] = ["Delivery", "Done", "Declined"];

/**
 * What a ticket shows, and what the API says about it — one rule for both.
 *
 * `resin` was copied from the material when the ticket was opened. The owner
 * marks materials as resin; nothing is read into what a material is called.
 */
export function resinEstimate(
  story: { resin: boolean; status: string; quantity: number; sizeZ: number | null } & StoredVolume,
  settings: ResinSettings,
): ResinEstimate | null {
  if (!story.resin || SETTLED.includes(story.status)) return null;
  const time = estimateTime(story.sizeZ, settings.timing);
  const cost = estimateCost(story.volumeMm3, story.quantity, settings.cost);
  const costRange = cost ? null : estimateCostRange(story, story.quantity, settings.cost);
  const costUnknown =
    settings.cost === null || cost || costRange
      ? null
      : (COST_UNKNOWN.find((reason) => reason === story.volumeUnknown) ?? "not_measured");
  return time || cost || costRange || costUnknown ? { time, cost, costRange, costUnknown } : null;
}
