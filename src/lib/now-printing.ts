import "server-only";
import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { printerConfigured } from "@/lib/printer-address";
import { converse } from "@/lib/printing";
import { START_UNDER_WAY, storyRef, storyScope, type Actor } from "@/lib/scope";
import type { Status } from "@/lib/sdcp";

/**
 * What the printer is doing, for the page that shows its camera.
 *
 * Printers take few connections, so everybody watching shares one answer, and
 * the printer is asked again only once that is old. While a start is under way
 * it is not asked at all: that conversation matters more than this one.
 */
const FRESH_MS = 15_000;
/** After it did not answer. It is likely off. */
const SILENT_MS = 60_000;

type Asked = { until: number; status: Promise<Status | null> };
const KEY = Symbol.for("ppp.now-printing");
const holder = globalThis as unknown as Record<symbol, Asked | undefined>;

function printerStatus(): Promise<Status | null> {
  const last = holder[KEY];
  if (last && last.until > Date.now()) return last.status;
  const asked: Asked = {
    until: Date.now() + FRESH_MS,
    status: db.printStart.count({ where: { state: { in: [...START_UNDER_WAY] } } })
      .then((busy) => (busy ? null : converse((session) => session.status())))
      .catch(() => {
        asked.until = Date.now() + SILENT_MS;
        return null;
      }),
  };
  holder[KEY] = asked;
  return asked.status;
}

const PAUSED = [5, 6];

/**
 * The layer and the time left are for everybody who may watch. Whose print it is
 * and what it is called are for whoever may open that ticket, by the same rule
 * as the ticket itself. To anybody else it is a print.
 */
export async function nowPrinting(actor: Actor) {
  const status = printerConfigured() ? await printerStatus() : null;
  if (!status) return { state: "unknown" as const, layer: null, layers: null, secondsLeft: null, ticket: null };
  const { machine, print } = status;
  if (!machine.includes(1)) return { state: "idle" as const, layer: null, layers: null, secondsLeft: null, ticket: null };
  const story = print.taskId === "" ? null : await db.story.findFirst({
    where: { AND: [storyScope(actor), onIt(print.taskId)] }, select: { id: true, title: true },
  });
  return {
    state: PAUSED.includes(print.status) ? "paused" as const : "printing" as const,
    layer: print.layer,
    layers: print.layers,
    secondsLeft: print.secondsLeft,
    ticket: story && { id: story.id, ref: storyRef(story.id), title: story.title },
  };
}

/** The tickets that have this print on record, whichever way it was started. */
export const onIt = (taskId: string): Prisma.StoryWhereInput => ({
  OR: [
    { printJobs: { some: { job: { taskId }, state: { not: "replaced" } } } },
    { printStarts: { some: { taskId, state: "printing" } } },
  ],
});
