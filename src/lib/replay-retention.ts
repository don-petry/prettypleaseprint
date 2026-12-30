import "server-only";
import type { Prisma } from "@prisma/client";

import { replayDays } from "@/lib/camera-source";
import { db } from "@/lib/db";
import { removeStored } from "@/lib/storage";

const UNFINISHED_MS = 24 * 60 * 60 * 1000;

/** Finished, and not past its time. */
export const kept = (): Prisma.PrintReplayWhereInput => ({ completedAt: { gt: new Date(Date.now() - replayDays() * 86_400_000) } });

export const discardReplays = (keys: string[]) => Promise.all(keys.map((key) =>
  removeStored(key).catch((error) => console.error(`[replays] ${key} not removed`, error))));

/**
 * Removes the replays that are past their time, were never finished, or have no
 * ticket left. There is no timer in this app, so it runs when a replay is sent,
 * when the list is looked at and when a ticket is withdrawn. Until then one past
 * its time is still on the disk, and shown to nobody.
 */
export async function sweepReplays(): Promise<void> {
  const gone: Prisma.PrintReplayWhereInput = {
    OR: [
      { completedAt: null, createdAt: { lt: new Date(Date.now() - UNFINISHED_MS) } },
      { completedAt: { not: null }, NOT: kept() },
      { tickets: { none: {} } },
    ],
  };
  for (const { id, storageKey } of await db.printReplay.findMany({ where: gone, select: { id: true, storageKey: true } })) {
    const { count } = await db.printReplay.deleteMany({ where: { AND: [{ id }, gone] } });
    if (count) await discardReplays([storageKey]);
  }
}
