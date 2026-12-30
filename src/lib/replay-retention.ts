import "server-only";
import type { Prisma } from "@prisma/client";

import { replayDays } from "@/lib/camera-source";
import { db } from "@/lib/db";
import { removeStored } from "@/lib/storage";

const UNFINISHED_MS = 24 * 60 * 60 * 1000;
const UNTICKETED: Prisma.PrintReplayWhereInput = { tickets: { none: {} } };

/** Finished, and not past its time. */
export const kept = (): Prisma.PrintReplayWhereInput => ({ completedAt: { gt: new Date(Date.now() - replayDays() * 86_400_000) } });

export const discardReplays = (keys: string[]) => Promise.all(keys.map((key) =>
  removeStored(key).catch((error) => console.error(`[replays] ${key} not removed`, error))));

/**
 * Removes the replays that are past their time, were never finished, or have no
 * ticket left. There is no timer in this app, so it runs when a replay is sent
 * and when the list is looked at. Until then one past its time is still on the
 * disk, and shown to nobody.
 */
export const sweepReplays = () => remove({
  OR: [
    { completedAt: null, createdAt: { lt: new Date(Date.now() - UNFINISHED_MS) } },
    { completedAt: { not: null }, NOT: kept() },
    UNTICKETED,
  ],
});

/**
 * Only those that nobody may watch any more, for when a ticket is withdrawn.
 * That happens without a camera as well, where nothing says how long the others
 * are kept, so it leaves them alone.
 */
export const dropUnticketed = () => remove(UNTICKETED);

async function remove(gone: Prisma.PrintReplayWhereInput): Promise<void> {
  for (const { id, storageKey } of await db.printReplay.findMany({ where: gone, select: { id: true, storageKey: true } })) {
    const { count } = await db.printReplay.deleteMany({ where: { AND: [{ id }, gone] } });
    if (count) await discardReplays([storageKey]);
  }
}
