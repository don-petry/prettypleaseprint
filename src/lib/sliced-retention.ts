import "server-only";
import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { START_UNDER_WAY } from "@/lib/scope";
import { removeStored } from "@/lib/storage";

/** An unfinished upload is dropped after a day, a finished file after thirty. */
const UNFINISHED_MS = 24 * 60 * 60 * 1000;
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export const discardSliced = (key: string) =>
  removeStored(key).catch((error) => console.error(`[sliced] ${key} not removed`, error));

/**
 * Removes the sliced files nobody needs any more. Only files this module
 * stored: it goes by its own rows, never by what is in the directory.
 *
 * Gone are the ones of requests that have left the printer, unfinished uploads
 * after a day, and any file after thirty days. There is no timer in this app,
 * so it runs when an upload is opened and when a request moves on.
 */
export async function sweepSliced(): Promise<void> {
  const idle = { starts: { none: { state: { in: [...START_UNDER_WAY] } } } } satisfies Prisma.SlicedFileWhereInput;
  const now = Date.now();
  const unfinished = await db.slicedFile.findMany({
    where: { completedAt: null, createdAt: { lt: new Date(now - UNFINISHED_MS) } }, select: { id: true, storageKey: true },
  });
  for (const file of unfinished) {
    const { count } = await db.slicedFile.deleteMany({ where: { id: file.id, completedAt: null } });
    if (count) await discardSliced(file.storageKey);
  }
  const done = await db.slicedFile.findMany({
    where: {
      completedAt: { not: null }, removedAt: null, ...idle,
      OR: [
        { story: { status: { in: ["Delivery", "Done", "Declined"] } } },
        { completedAt: { lt: new Date(now - KEPT_MS) } },
      ],
    },
    select: { id: true, storageKey: true },
  });
  for (const file of done) {
    const { count } = await db.slicedFile.updateMany({
      where: { id: file.id, removedAt: null, ...idle }, data: { removedAt: new Date() },
    });
    if (count) await discardSliced(file.storageKey);
  }
}
