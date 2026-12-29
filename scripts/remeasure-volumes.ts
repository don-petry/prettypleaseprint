/**
 * Measure every ticket's model again, and store what it encloses and how many
 * flawed edges it has. The edges of the library's models too.
 *
 *   npm run remeasure:volumes                say what would change
 *   npm run remeasure:volumes -- --apply     change it
 *
 * On a deployment it runs in the migrate image; docs/deployment.md has the
 * command.
 *
 * Both are measured once, when a model arrives, and copied from ticket to
 * ticket by "Print again". So when the measuring gets better, or for models
 * from before there was any, the files have to be read again.
 *
 *   * Every ticket, not only the open ones: a finished one is where the next
 *     "Print again" copies them from.
 *   * Every library entry, retired ones as well, and only its edges. An entry
 *     stores no volume; its file is measured each time somebody requests it.
 *     Only the file it has now: an earlier version stores no measurements, and
 *     is measured if it is put back.
 *   * Only the columns for those are written, and in SQL, because Prisma would
 *     set `updatedAt` as well and every ticket would look touched.
 *   * The same file always measures the same, so a second run changes nothing.
 *   * A file that is missing or cannot be read leaves its ticket as it was, is
 *     named, and makes the exit code 1.
 *
 * Tickets and entries are named by number only: titles are people's own words, and this
 * output ends up in logs.
 */
import "./_env";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

import { db } from "../src/lib/db";
import type { MeshEdges, Volume } from "../src/lib/mesh-volume";
import { inspectModel } from "../src/lib/models";

const ROOT = resolve(process.env.MODELS_ROOT ?? "/uploads");

/** As `pathFor` in src/lib/storage.ts, which is `server-only`. */
function pathFor(key: string): string {
  const full = resolve(ROOT, key);
  if (!full.startsWith(ROOT + sep)) throw new Error("its storage key is outside the store");
  return full;
}

type StoredVolume = Omit<Volume, "volumeUnknown"> & { volumeUnknown: string | null };
type StoredEdges = Omit<MeshEdges, "meshUnchecked"> & { meshUnchecked: string | null };

const EDGES = { meshOpenEdges: true, meshSharedEdges: true, meshFlippedEdges: true, meshUnchecked: true } as const;

const sameVolume = (a: StoredVolume, b: StoredVolume) =>
  a.volumeMm3 === b.volumeMm3 && a.volumeMinMm3 === b.volumeMinMm3 &&
  a.volumeMaxMm3 === b.volumeMaxMm3 && a.volumeUnknown === b.volumeUnknown;
const sameEdges = (a: StoredEdges, b: StoredEdges) =>
  a.meshOpenEdges === b.meshOpenEdges && a.meshSharedEdges === b.meshSharedEdges &&
  a.meshFlippedEdges === b.meshFlippedEdges && a.meshUnchecked === b.meshUnchecked;

function sayVolume(volume: StoredVolume): string {
  if (volume.volumeMm3 !== null) return `${volume.volumeMm3} mm³`;
  if (volume.volumeMinMm3 !== null) return `${volume.volumeMinMm3} to ${volume.volumeMaxMm3} mm³`;
  return volume.volumeUnknown === null ? "not measured" : `not known (${volume.volumeUnknown})`;
}
function sayEdges(edges: StoredEdges): string {
  if (edges.meshUnchecked !== null) return `edges not checked (${edges.meshUnchecked})`;
  if (edges.meshOpenEdges === null) return "edges not counted";
  return `edges ${edges.meshOpenEdges} open, ${edges.meshSharedEdges} shared, ${edges.meshFlippedEdges} flipped`;
}

/** One file to read again. `measure` says what would change, if anything, and how to write it. */
type Job = {
  name: string;
  storageKey: string;
  measure: (found: { volume: Volume; edges: MeshEdges }) => { changes: string[]; write: () => Promise<number> };
};

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--apply");
  if (unknown.length > 0) throw new Error(`there is no option ${unknown.join(" ")}; only --apply`);
  const apply = args.includes("--apply");

  const stories = await db.story.findMany({
    select: {
      id: true, storageKey: true,
      volumeMm3: true, volumeMinMm3: true, volumeMaxMm3: true, volumeUnknown: true, ...EDGES,
    },
    orderBy: { id: "asc" },
  });
  const entries = await db.libraryModel.findMany({
    select: { id: true, storageKey: true, ...EDGES },
    orderBy: { id: "asc" },
  });

  // Written by key as well as number, so that what was measured only ever
  // lands on the file it was measured from.
  const jobs: Job[] = [
    ...stories.map(({ id, storageKey, ...before }): Job => ({
      name: `PPP-${100 + id}`,
      storageKey,
      measure: ({ volume, edges }) => ({
        changes: [
          ...(sameVolume(before, volume) ? [] : [`${sayVolume(before)} -> ${sayVolume(volume)}`]),
          ...(sameEdges(before, edges) ? [] : [`${sayEdges(before)} -> ${sayEdges(edges)}`]),
        ],
        write: () => db.$executeRaw`
          UPDATE "story"
             SET "volumeMm3" = ${volume.volumeMm3}::double precision,
                 "volumeMinMm3" = ${volume.volumeMinMm3}::double precision,
                 "volumeMaxMm3" = ${volume.volumeMaxMm3}::double precision,
                 "volumeUnknown" = ${volume.volumeUnknown}::text,
                 "meshOpenEdges" = ${edges.meshOpenEdges}::integer,
                 "meshSharedEdges" = ${edges.meshSharedEdges}::integer,
                 "meshFlippedEdges" = ${edges.meshFlippedEdges}::integer,
                 "meshUnchecked" = ${edges.meshUnchecked}::text
           WHERE "id" = ${id} AND "storageKey" = ${storageKey}`,
      }),
    })),
    ...entries.map(({ id, storageKey, ...before }): Job => ({
      name: `library ${id}`,
      storageKey,
      measure: ({ edges }) => ({
        changes: sameEdges(before, edges) ? [] : [`${sayEdges(before)} -> ${sayEdges(edges)}`],
        write: () => db.$executeRaw`
          UPDATE "libraryModel"
             SET "meshOpenEdges" = ${edges.meshOpenEdges}::integer,
                 "meshSharedEdges" = ${edges.meshSharedEdges}::integer,
                 "meshFlippedEdges" = ${edges.meshFlippedEdges}::integer,
                 "meshUnchecked" = ${edges.meshUnchecked}::text
           WHERE "id" = ${id} AND "storageKey" = ${storageKey}`,
      }),
    })),
  ];

  let changed = 0;
  let unchanged = 0;
  let failed = 0;
  // One at a time: a file can be 250 MB, and is measured in memory.
  for (const { name, storageKey, measure } of jobs) {
    try {
      const inspection = inspectModel(storageKey, await readFile(pathFor(storageKey)));
      if (!inspection.ok) throw new Error(`it is not a model that can be read (${inspection.reason})`);
      const { changes, write } = measure(inspection);
      if (changes.length === 0) {
        unchanged++;
        continue;
      }
      if (apply && (await write()) === 0) continue; // withdrawn or replaced while it was being measured
      changed++;
      console.info(`  ${name}  ${changes.join("; ")}`);
    } catch (error) {
      failed++;
      const code = (error as NodeJS.ErrnoException).code;
      console.error(`  ${name}  left as it was: ${code === "ENOENT" ? "its file is not there" : (error as Error).message}`);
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
