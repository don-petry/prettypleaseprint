import { db } from "../src/lib/db";

/**
 * Two changes to one library entry that are certain to overlap.
 *
 * This holds the entry's row while they start. Reading is not held up, so both
 * get past every look at the entry, and then both wait to write it. When they
 * do, the row is let go, and only what the write itself checks can tell them
 * apart. `waiting` is how many were, so a suite can see that it was a race.
 */
export async function atOnce<T>(entryId: number, start: () => Array<Promise<T>>) {
  const { running, waiting } = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "libraryModel" WHERE "id" = ${entryId} FOR UPDATE`;
    const running = start();
    let waiting = 0;
    for (let i = 0; i < 80 && waiting < running.length; i++) {
      await new Promise((done) => setTimeout(done, 50));
      const [row] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`;
      waiting = row?.n ?? 0;
    }
    return { running, waiting };
  }, { timeout: 20_000 });
  return { results: await Promise.all(running), waiting };
}
