import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";

/**
 * Storage for model files: a directory on disk.
 *
 * This used to be MinIO behind the S3 API, and the S3 part was never doing any
 * work. Every byte is already proxied through `/api/models/[id]` — the
 * deployment publishes no port for object storage, so a signed URL would point
 * at something the browser cannot reach — and the app only ever made six
 * calls: head/create bucket, put, get, delete, copy. Those are `stat`, `mkdir`,
 * a write, a read, `unlink` and `copyFile`.
 *
 * What the object store cost in exchange was a container, a credential pair, a
 * healthcheck, two AWS SDK packages, and eventually a supply-chain problem:
 * MinIO withdrew its community images and binaries, so the project ended up
 * mirroring and then compiling its own. For five people and one printer,
 * putting a few hundred megabytes of STL onto a disk the app already has
 * mounted, that was a lot of machinery to keep alive.
 *
 * Bytes still never touch the web root, and a file is still only reachable
 * through the ownership check in `authz.ts`. That did not change: the route was
 * always the gate, and the storage layer was never the thing enforcing it.
 */

/**
 * Where files live. The compose files mount the host's `$DATA_ROOT/uploads`
 * here.
 *
 * Deliberately NOT `$DATA_ROOT/models`: that is MinIO's own data directory, and
 * writing plain files into an object store's layout is how the only copy of
 * something gets lost. The migration in `scripts/export-storage.ts` refuses to
 * do it, and this refuses to be pointed there by default.
 */
const ROOT = resolve(process.env.MODELS_ROOT ?? "/uploads");

// Shared with scripts/export-storage.ts — see storage-layout.ts for why.
import { DIR_MODE, FILE_MODE } from "@/lib/storage-layout";

/**
 * Storage keys are generated, never derived from the uploaded filename.
 *
 * A key built from user input is how path traversal and object overwrites
 * happen. The display name lives in the database column instead.
 *
 * `area` is the top directory: tickets' files under `models/`, the library's
 * under `library/`. Nothing depends on the difference, since both are found by
 * the key their row names. It is there for whoever is looking at the volume.
 */
export function storageKeyFor(extension: string, area: "models" | "library" = "models"): string {
  const now = new Date();
  const yyyymm = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const ext = extension === ".3mf" ? "3mf" : "stl";
  return `${area}/${yyyymm}/${randomUUID()}.${ext}`;
}

/** Where a model's picture is kept: beside it, so whoever sees one sees both. */
export const pictureKeyFor = (storageKey: string) => `${storageKey}.png`;

/**
 * A key resolved under ROOT, or a refusal.
 *
 * Keys are generated UUIDs, so this should never fire — but the value arrives
 * from a database column and the cost of being wrong is reading or writing
 * outside the volume. Resolved and compared rather than prefix-matched,
 * because the question is what a path parser will do with the string, which is
 * the same reasoning `src/lib/safe-redirect.ts` sets out at length.
 */
export function pathFor(key: string): string {
  const full = resolve(ROOT, key);
  if (full !== ROOT && !full.startsWith(ROOT + sep)) {
    throw new Error(`storage key escapes the root: ${JSON.stringify(key)}`);
  }
  return full;
}

export async function ensureStorageRoot(): Promise<void> {
  await mkdir(ROOT, { recursive: true, mode: DIR_MODE });
}

/**
 * Write bytes so a crash can never leave a half file under the real name.
 *
 * S3 gave atomicity away for free: an object appeared whole or not at all. A
 * filesystem does not, and the database row created straight afterwards will
 * claim the file is complete — so temp file, fsync, rename, and fsync the
 * directory entry too, or the rename can outlive the contents and a power cut
 * leaves a correctly-named empty model.
 */
async function writeAtomically(finalPath: string, write: (tmp: string) => Promise<void>) {
  await mkdir(dirname(finalPath), { recursive: true, mode: DIR_MODE });
  const tmp = `${finalPath}.tmp-${randomUUID()}`;
  try {
    await write(tmp);
    const fh = await open(tmp, "r+");
    await fh.sync();
    await fh.close();
    await rename(tmp, finalPath);
    const dh = await open(dirname(finalPath), "r");
    await dh.sync();
    await dh.close();
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function putModel(key: string, bytes: Uint8Array): Promise<void> {
  await writeAtomically(pathFor(key), async (tmp) => {
    const fh = await open(tmp, "wx", FILE_MODE);
    try {
      await fh.writeFile(bytes);
    } finally {
      await fh.close();
    }
  });
}

/**
 * The bytes, as a stream, with the length the caller needs for a header.
 *
 * Null when there is nothing there — the caller decides what a missing file
 * means, and for a story row that names one it means something is wrong, not
 * that the ticket is gone.
 */
export async function openModel(key: string): Promise<{ stream: Readable; size: number } | null> {
  const path = pathFor(key);
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  return { stream: createReadStream(path), size: info.size };
}

/**
 * The whole file in memory, for a caller that has to inspect it again. Null
 * when it is not there, as `openModel`. Up to the upload cap, so hold one of
 * the slots in `upload-slots.ts` around it, exactly as an upload does.
 */
export async function readModel(key: string): Promise<Uint8Array | null> {
  try {
    return await readFile(pathFor(key));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Delete a model, and its picture if it has one. Idempotent, like
 * `DeleteObject` was: gone already is not an error.
 */
export async function deleteModel(key: string): Promise<void> {
  await rm(pathFor(pictureKeyFor(key)), { force: true });
  await rm(pathFor(key), { force: true });
}

/**
 * Copy one stored file to a new key, for re-queueing a print without
 * re-uploading. The copy is independent: the two stories own separate files,
 * so withdrawing one never removes the other's.
 */
export async function copyModel(srcKey: string, destKey: string): Promise<void> {
  const src = pathFor(srcKey);
  await writeAtomically(pathFor(destKey), async (tmp) => {
    await copyFile(src, tmp);
  });
}

// ---------------------------------------------------------------------------
// Sliced files (src/lib/sliced.ts): hundreds of megabytes, so never held whole
// ---------------------------------------------------------------------------

export const slicedKeyFor = (): string =>
  storageKeyFor(".stl").replace(/^models\//, "sliced/").replace(/\.stl$/, ".goo");

/** Replays of prints (src/lib/replays.ts) come in pieces too. */
export const replayKeyFor = (): string =>
  storageKeyFor(".stl").replace(/^models\//, "replays/").replace(/\.stl$/, ".mp4");

/**
 * Writes one piece at its place, making the file if this is the first. Not the
 * careful dance `writeAtomically` does: whether a sliced file is whole is
 * decided by its digest, when the last piece is in.
 */
export async function writePiece(key: string, offset: number, bytes: Uint8Array): Promise<void> {
  const path = pathFor(key);
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const fh = await open(path, constants.O_WRONLY | constants.O_CREAT, FILE_MODE);
  try {
    let done = 0;
    while (done < bytes.length) done += (await fh.write(bytes, done, bytes.length - done, offset + done)).bytesWritten;
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** A stored file to read parts of. The caller closes it. Null when it is not there. */
export async function openStored(key: string): Promise<FileHandle | null> {
  try {
    return await open(pathFor(key), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Digests of a stored file, read as a stream. Null when it is not there. */
export async function digestsOf<A extends string>(key: string, ...algorithms: A[]): Promise<Record<A, string> | null> {
  const file = await openStored(key);
  if (!file) return null;
  const hashes = algorithms.map((a) => [a, createHash(a)] as const);
  for await (const part of file.createReadStream({ highWaterMark: 1024 * 1024 })) {
    for (const [, hash] of hashes) hash.update(part as Buffer);
  }
  return Object.fromEntries(hashes.map(([a, hash]) => [a, hash.digest("hex")])) as Record<A, string>;
}

export const removeStored = (key: string): Promise<void> => rm(pathFor(key), { force: true });

export const MIME_FOR: Record<string, string> = {
  ".stl": "model/stl",
  ".3mf": "model/3mf",
};
