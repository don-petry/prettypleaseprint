/**
 * Measure every ticket's model again, and store what it encloses.
 *
 *   npm run remeasure:volumes                say what would change
 *   npm run remeasure:volumes -- --apply     change it
 *
 * On a deployment it runs in the migrate image; docs/deployment.md has the
 * command.
 *
 * A volume is measured once, when a model arrives, and copied from ticket to
 * ticket by "Print again". So when the measuring gets better, or for tickets
 * from before there was any, the files have to be read again.
 *
 *   * Every ticket, not only the open ones: a finished one is where the next
 *     "Print again" copies its volume from.
 *   * Not the library. An entry stores no volume; its file is measured each
 *     time somebody requests it.
 *   * Only the four volume columns are written, and in SQL, because Prisma
 *     would set `updatedAt` as well and every ticket would look touched.
 *   * The same file always measures the same, so a second run changes nothing.
 *   * A file that is missing or cannot be read leaves its ticket as it was, is
 *     named at the end, and makes the exit code 1.
 *
 * Tickets are named by number only: titles are people's own words, and this
 * output ends up in logs.
 */
import "./_env";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

import { db } from "../src/lib/db";
import type { Volume } from "../src/lib/mesh-volume";
import { inspectModel } from "../src/lib/models";

const ROOT = resolve(process.env.MODELS_ROOT ?? "/uploads");

/** As `pathFor` in src/lib/storage.ts, which is `server-only`. */
function pathFor(key: string): string {
  const full = resolve(ROOT, key);
  if (!full.startsWith(ROOT + sep)) throw new Error("its storage key is outside the store");
  return full;
}

type Stored = Omit<Volume, "volumeUnknown"> & { volumeUnknown: string | null };

const same = (a: Stored, b: Stored) =>
  a.volumeMm3 === b.volumeMm3 && a.volumeMinMm3 === b.volumeMinMm3 &&
  a.volumeMaxMm3 === b.volumeMaxMm3 && a.volumeUnknown === b.volumeUnknown;

function say(volume: Stored): string {
  if (volume.volumeMm3 !== null) return `${volume.volumeMm3} mm³`;
  if (volume.volumeMinMm3 !== null) return `${volume.volumeMinMm3} to ${volume.volumeMaxMm3} mm³`;
  return volume.volumeUnknown === null ? "not measured" : `not known (${volume.volumeUnknown})`;
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--apply");
  if (unknown.length > 0) throw new Error(`there is no option ${unknown.join(" ")}; only --apply`);
  const apply = args.includes("--apply");

  const stories = await db.story.findMany({
    select: {
      id: true, storageKey: true,
      volumeMm3: true, volumeMinMm3: true, volumeMaxMm3: true, volumeUnknown: true,
    },
    orderBy: { id: "asc" },
  });

  let changed = 0;
  let unchanged = 0;
  let failed = 0;
  // One at a time: a file can be 250 MB, and is measured in memory.
  for (const { id, storageKey, ...before } of stories) {
    const ref = `PPP-${100 + id}`;
    try {
      const inspection = inspectModel(storageKey, await readFile(pathFor(storageKey)));
      if (!inspection.ok) throw new Error(`it is not a model that can be read (${inspection.reason})`);
      const now = inspection.volume;
      if (same(before, now)) {
        unchanged++;
        continue;
      }
      if (apply) {
        // By key as well as number, so that a volume only ever lands on the
        // file it was measured from.
        const rows = await db.$executeRaw`
          UPDATE "story"
             SET "volumeMm3" = ${now.volumeMm3}::double precision,
                 "volumeMinMm3" = ${now.volumeMinMm3}::double precision,
                 "volumeMaxMm3" = ${now.volumeMaxMm3}::double precision,
                 "volumeUnknown" = ${now.volumeUnknown}::text
           WHERE "id" = ${id} AND "storageKey" = ${storageKey}`;
        if (rows === 0) continue; // withdrawn while it was being measured
      }
      changed++;
      console.info(`  ${ref}  ${say(before)} -> ${say(now)}`);
    } catch (error) {
      failed++;
      const code = (error as NodeJS.ErrnoException).code;
      console.error(`  ${ref}  left as it was: ${code === "ENOENT" ? "its file is not there" : (error as Error).message}`);
    }
  }

  console.info(
    `\n  ${changed} ${apply ? "changed" : "would change"}, ${unchanged} already right, ${failed} could not be measured` +
      (apply || changed === 0 ? "" : "\n  Nothing was written. Run it again with --apply to change them."),
  );
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
