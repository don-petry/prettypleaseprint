import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";

import { auditRow, record } from "@/lib/audit";
import { WishSchema } from "@/lib/catalog";
import { db } from "@/lib/db";
import { drawAdded } from "@/lib/library-picture";
import { checkWish, openRequest } from "@/lib/intake";
import { REJECTION_COPY, extensionOf, inspectModel } from "@/lib/models";
import type { MeshEdges } from "@/lib/mesh-volume";
import { storyRef, type Actor, type RequestToken } from "@/lib/scope";
import { MIME_FOR, deleteModel, openModel, putModel, readModel, storageKeyFor } from "@/lib/storage";
import { IdSchema, StoryProblem } from "@/lib/stories";
import { BUSY_COPY, acquireSlot, releaseSlot } from "@/lib/upload-slots";

/**
 * The library: models an admin has checked, that anyone signed in may request.
 *
 * Like `stories.ts`, every rule is here and both front doors (the pages'
 * actions and the JSON API) call it. Four of them shape the rest:
 *
 *   1. **An entry owns its file.** Adding from a ticket copies the bytes and so
 *      does requesting, so no file has two owners. Withdrawing a ticket deletes
 *      the ticket's copy and nobody else's; retiring an entry deletes nothing.
 *      Neither does replacing its file: the old one stays, as an earlier version.
 *   2. **Adding from a ticket takes the bytes and nothing else.** Everything
 *      an entry says is what the admin sent for it. Not the ticket's title,
 *      not its filename, not its link: any of them can name the person who
 *      asked ("Ayla's wedding topper"), so none is copied without an admin
 *      having had it in front of them. The form fills some in as a suggestion;
 *      this does not. The trail records which ticket it was, for the admins.
 *   3. **A request from here is an upload in every respect.** It goes through
 *      `checkWish` and `openRequest` with the bytes, not around them with a
 *      copied file, so a rule added to intake tomorrow holds here the same day
 *      and the ticket starts `Requested` like any other.
 *   4. **Whoever replaces a file says which one they are replacing**, by its
 *      SHA-256, and the write itself checks that it is still that one. Two
 *      people improving the same model cannot undo each other unawares.
 *
 * The request token (`src/lib/request-token.ts`) may do four things here: read
 * what a member can, add a file, change an entry it added itself, and request
 * an entry for somebody. Those are the functions that take a `RequestToken`;
 * the others, retiring and putting an earlier file back among them, do not
 * compile with one.
 */

type Who = Actor | RequestToken;

const problem = (status: number, message: string) => new StoryProblem(status, message);

/** What an admin says about a model. The upload's own rules for the link. */
export const LibraryEntrySchema = z.object({
  title: z
    .string("Give it a title.")
    .trim()
    .min(1, "Give it a title.")
    .max(120, "Keep the title under 120 characters."),
  designer: z.string().trim().max(120, "That designer’s name is very long.").nullish().transform((v) => v || null),
  license: z.string().trim().max(120, "Keep the licence to its name.").nullish().transform((v) => v || null),
  sourceUrl: WishSchema.shape.modelPageUrl,
});

type EntryFields = z.infer<typeof LibraryEntrySchema>;
const ENTRY_KEYS = ["title", "designer", "license", "sourceUrl"] as const;

/** Named, not spread, for the reason STORY_FIELDS is: `storageKey` is not here. */
const LIBRARY_FIELDS = {
  id: true,
  title: true,
  designer: true,
  license: true,
  sourceUrl: true,
  filename: true,
  fileSize: true,
  mimeType: true,
  dims: true,
  meshOpenEdges: true,
  meshSharedEdges: true,
  meshFlippedEdges: true,
  meshUnchecked: true,
  version: true,
  retiredAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LibraryModelSelect;

export type LibraryRow = Prisma.LibraryModelGetPayload<{ select: typeof LIBRARY_FIELDS }>;

/** The above and the entry's files, for this module only: `storageKey` is in it. */
const FIELDS_IN_FULL = {
  ...LIBRARY_FIELDS,
  storageKey: true,
  tokenAdded: true,
  versionNote: true,
  versionAt: true,
  versions: {
    select: { version: true, createdAt: true, note: true, sha256: true },
    orderBy: { version: "desc" },
  },
} satisfies Prisma.LibraryModelSelect;

type StoredEntry = Prisma.LibraryModelGetPayload<{ select: typeof FIELDS_IN_FULL }>;

/** `sha256` is null when the file cannot be read, and `note` for version 1. */
export type LibraryVersion = { version: number; createdAt: Date; note: string | null; sha256: string | null };
export type LibraryEntryInFull = LibraryRow & {
  /** Newest first, the current one included. */
  versions: LibraryVersion[];
  sha256: string | null;
};

/** A retired entry is gone as far as a member, or the request token, can tell. */
const libraryScope = (actor: Who): Prisma.LibraryModelWhereInput =>
  actor.role === "admin" ? {} : { retiredAt: null };

/** Checked before anything is read, so a refusal costs no bytes. */
export function assertRunsLibrary(actor: Actor): void {
  if (actor.role !== "admin") throw problem(403, "Only the printer owner changes the library.");
}

/** A path segment or form field as an entry's id, or a refusal. */
export function libraryIdOr400(raw: unknown): number {
  const parsed = IdSchema.safeParse(raw);
  // Also past Postgres' integer, which would otherwise be a 500.
  if (!parsed.success || parsed.data > 2_147_483_647) throw problem(400, "That is not a library entry.");
  return parsed.data;
}

function entryFields(raw: Record<string, unknown>): EntryFields {
  const parsed = LibraryEntrySchema.safeParse(raw);
  if (!parsed.success) throw problem(400, parsed.error.issues[0]?.message ?? "Check the form.");
  return parsed.data;
}

/** One of the upload slots around work that holds a whole model in memory. */
async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (!(await acquireSlot())) throw problem(503, BUSY_COPY);
  try {
    return await work();
  } finally {
    releaseSlot();
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export const LIBRARY_LIMIT_DEFAULT = 24;
export const LIBRARY_LIMIT_MAX = 100;

export type LibraryQuery = {
  /** Part of a title, in any case. */
  q?: string;
  /** Retired entries instead of current ones. Finds a member nothing. */
  retired?: boolean;
  limit?: number;
  /** Id of the last entry on the previous page, as in `listStories`. */
  before?: number;
};

/** Newest first. Every filter is ANDed onto the scope, so none can widen it. */
export async function listLibrary(actor: Who, query: LibraryQuery = {}) {
  const limit = Math.min(Math.max(query.limit ?? LIBRARY_LIMIT_DEFAULT, 1), LIBRARY_LIMIT_MAX);
  // Prisma hands `contains` to LIKE as it is, where % and _ match anything.
  const q = query.q?.trim().replace(/[\\%_]/g, "\\$&");
  const rows = await db.libraryModel.findMany({
    where: {
      AND: [
        libraryScope(actor),
        query.retired ? { retiredAt: { not: null } } : { retiredAt: null },
        ...(q ? [{ title: { contains: q, mode: "insensitive" as const } }] : []),
        ...(query.before === undefined ? [] : [{ id: { lt: query.before } }]),
      ],
    },
    select: LIBRARY_FIELDS,
    orderBy: { id: "desc" },
    take: limit + 1,
  });
  const entries = rows.slice(0, limit);
  return {
    entries,
    nextCursor: rows.length > limit ? (entries[entries.length - 1]?.id ?? null) : null,
  };
}

/** One entry this actor may see, or null. */
export function findLibraryEntry(actor: Who, id: number): Promise<LibraryRow | null> {
  return db.libraryModel.findFirst({
    where: { AND: [{ id }, libraryScope(actor)] },
    select: LIBRARY_FIELDS,
  });
}

/** As `findLibraryEntry`, but refuses instead of returning null. */
export async function getLibraryEntry(actor: Who, id: number): Promise<LibraryRow> {
  const entry = await findLibraryEntry(actor, id);
  if (!entry) throw problem(404, "That model is not in the library.");
  return entry;
}

/** What the two file routes need, and the only read that hands out the key. */
export async function libraryFile(actor: Who, id: number) {
  const entry = await db.libraryModel.findFirst({
    where: { AND: [{ id }, libraryScope(actor)] },
    select: { filename: true, mimeType: true, storageKey: true },
  });
  if (!entry) throw problem(404, "That model is not in the library.");
  return entry;
}

/**
 * SHA-256 of a file as it is on the disk now, in hex, so that whoever added it
 * can tell that what is kept is what they sent. Null when it cannot be read.
 * Streamed: it needs no upload slot, because it never holds the file.
 */
async function digestOf(storageKey: string): Promise<string | null> {
  try {
    const file = await openModel(storageKey);
    if (!file) throw new Error("it is not on disk");
    const hash = createHash("sha256");
    for await (const chunk of file.stream) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch (error) {
    console.error("[library] an entry's file could not be read", storageKey, error);
    return null;
  }
}

/** Named, like everything that leaves this module: no `storageKey`. */
async function inFull({ storageKey, tokenAdded: _, versionNote, versionAt, versions, ...entry }: StoredEntry): Promise<LibraryEntryInFull> {
  const sha256 = await digestOf(storageKey);
  const current = { version: entry.version, createdAt: versionAt ?? entry.createdAt, note: versionNote, sha256 };
  return { ...entry, sha256, versions: [current, ...versions] };
}

/**
 * One entry with its versions, for an admin or the request token. A member is
 * not told: the notes are the admins' to each other.
 */
export async function libraryEntryInFull(actor: Who, id: number): Promise<LibraryEntryInFull> {
  return inFull(await storedEntry(actor, id));
}

async function storedEntry(actor: Who, id: number): Promise<StoredEntry> {
  if (actor.role !== "token") assertRunsLibrary(actor);
  const entry = await db.libraryModel.findFirst({
    where: { AND: [{ id }, libraryScope(actor)] },
    select: FIELDS_IN_FULL,
  });
  if (!entry) throw problem(404, "That model is not in the library.");
  return entry;
}

// ---------------------------------------------------------------------------
// Adding and changing
// ---------------------------------------------------------------------------

/**
 * The file's name, made from the entry's title rather than kept from what was
 * uploaded: a ticket's filename is the requester's, and can carry their name.
 * Plain ASCII, because it goes into a response header.
 */
function filenameFor(title: string, extension: string): string {
  const stem = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 80);
  return `${stem || "model"}${extension}`;
}

/**
 * The same authority an upload answers to, for a file from a ticket or an
 * earlier version as well: it passed once, but what is copied is what is on
 * the disk now.
 */
async function inspectOrRefuse(actor: Who, filename: string, bytes: Uint8Array, about: Record<string, unknown> = {}) {
  const inspection = inspectModel(filename, bytes);
  if (inspection.ok) return inspection;
  await record({
    action: "upload.rejected",
    actor,
    subject: filename,
    detail: { reason: inspection.reason, bytes: bytes.length, to: "library", ...about },
  });
  throw problem(422, REJECTION_COPY[inspection.reason]);
}

/** Write it under a key of its own, which no row names yet. */
async function store(extension: string, bytes: Uint8Array): Promise<string> {
  const storageKey = storageKeyFor(extension, "library");
  try {
    await putModel(storageKey, bytes);
  } catch (error) {
    console.error("[library] storage write failed", error);
    throw problem(502, "The file could not be stored. Try again in a moment.");
  }
  return storageKey;
}

const discard = (storageKey: string) =>
  deleteModel(storageKey).catch((e) => console.error(`[library] ${storageKey} not removed`, e));

/** What an entry keeps of its file. */
const fileColumns = (
  filename: string,
  extension: string,
  bytes: Uint8Array,
  { dims, edges }: { dims: string | null; edges: MeshEdges },
) => ({
  filename,
  fileSize: bytes.length,
  mimeType: MIME_FOR[extension] ?? "application/octet-stream",
  dims,
  ...edges,
});

async function addEntry(
  actor: Who,
  fields: EntryFields,
  rawName: string,
  bytes: Uint8Array,
  from?: { story: string },
): Promise<LibraryRow> {
  const extension = extensionOf(rawName);
  const filename = filenameFor(fields.title, extension);
  const inspection = await inspectOrRefuse(actor, filename, bytes, from);
  const storageKey = await store(extension, bytes);

  let entry: LibraryRow;
  try {
    entry = await db.libraryModel.create({
      data: {
        ...fields,
        ...fileColumns(filename, extension, bytes, inspection),
        storageKey,
        tokenAdded: actor.role === "token",
      },
      select: LIBRARY_FIELDS,
    });
  } catch (error) {
    console.error("[library] insert failed", error);
    await discard(storageKey);
    throw problem(500, "The model could not be saved. Try again.");
  }

  await record({
    action: "library.added",
    actor,
    subject: `library:${entry.id}`,
    detail: { title: entry.title, bytes: bytes.length, dims: inspection.dims, ...from },
  });
  // Last, and unable to fail: the entry is there whether or not it can be drawn.
  await drawAdded(storageKey, inspection.faces);
  return entry;
}

/**
 * Add a file sent with the request. The caller already holds a slot: it had
 * to take one before reading the body.
 */
export async function addUploadToLibrary(
  actor: Who,
  raw: Record<string, unknown>,
  rawName: string,
  bytes: Uint8Array,
): Promise<LibraryRow> {
  if (actor.role !== "token") assertRunsLibrary(actor);
  return addEntry(actor, entryFields(raw), rawName, bytes);
}

/** Add a copy of a ticket's model. The ticket is only read. */
export async function addStoryToLibrary(
  actor: Actor,
  storyId: number,
  raw: Record<string, unknown>,
): Promise<LibraryRow> {
  assertRunsLibrary(actor);
  const fields = entryFields(raw);
  const story = await db.story.findUnique({
    where: { id: storyId },
    select: { id: true, filename: true, storageKey: true },
  });
  if (!story) throw problem(404, "That ticket no longer exists.");

  return withSlot(async () => {
    const bytes = await readModel(story.storageKey);
    if (!bytes) {
      console.error("[library] a ticket names a file that is not on disk", story.storageKey);
      throw problem(502, "The ticket’s file could not be read.");
    }
    return addEntry(actor, fields, story.filename, bytes, { story: storyRef(story.id) });
  });
}

/**
 * The entry this caller is about to change, or a refusal: any of them for an
 * admin, and for the request token a current one that it added itself.
 *
 * That one is a 403 and not a 404, because the token can read every current
 * entry. What an entry was added by never changes, so there is nothing to
 * check again when it is written.
 */
async function entryToChange(actor: Who, id: number): Promise<StoredEntry> {
  const entry = await storedEntry(actor, id);
  if (actor.role === "token" && !entry.tokenAdded) {
    throw problem(403, "The request token can only change models it added itself.");
  }
  return entry;
}

/** The same refusal, for a caller about to read a body for it. */
export async function assertMayChange(actor: Who, id: number): Promise<void> {
  await entryToChange(actor, id);
}

/**
 * Change what an entry says. A field left out keeps its value, and is not
 * written, so two changes at once to different fields are both kept. Its file
 * is `replaceLibraryFile`'s.
 */
export async function updateLibraryEntry(
  actor: Who,
  id: number,
  changes: Record<string, unknown>,
): Promise<LibraryRow> {
  const before = await entryToChange(actor, id);
  const fields = entryFields(
    Object.fromEntries(ENTRY_KEYS.map((key) => [key, changes[key] === undefined ? before[key] : changes[key]])),
  );
  const changed = ENTRY_KEYS.filter((key) => fields[key] !== before[key]);
  if (changed.length === 0) return before;

  const entry = await db.libraryModel.update({
    where: { id },
    data: Object.fromEntries(changed.map((key) => [key, fields[key]])),
    select: LIBRARY_FIELDS,
  });
  await record({
    action: "library.updated",
    actor,
    subject: `library:${id}`,
    detail: { title: entry.title, changed },
  });
  return entry;
}

/** One line on what is different, for whoever looks for the good one later. */
const NoteSchema = z
  .string("Say in one line what changed.")
  .trim()
  .min(1, "Say in one line what changed.")
  .max(200, "Keep the note to 200 characters.")
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u, "Keep the note to one line.");

const DIGEST_COPY = "Say which file you are replacing: `expectedSha256` is the SHA-256 of the current one, in hex.";
export const LibraryReplacementSchema = z.object({
  expectedSha256: z.string(DIGEST_COPY).trim().regex(/^[0-9a-f]{64}$/i, DIGEST_COPY).transform((v) => v.toLowerCase()),
  note: NoteSchema,
});

const CHANGED_COPY = "The entry’s file has changed, or is not the one you named. Read the entry again first.";

/**
 * Give an entry another file, and keep the one it had as an earlier version.
 *
 * `entry` is as it was read, and `was` the digest of its file then. The update
 * names that file's key and version, so of two callers who both read the same
 * entry the second finds no such row, however close together they are. The row
 * for the old file, the new one and the trail's are written together or not at
 * all, and if not the new file is removed again.
 */
async function giveFile(
  actor: Who,
  entry: StoredEntry,
  was: string,
  { extension, bytes, sha256, note, restored }: { extension: string; bytes: Uint8Array; sha256: string; note: string; restored?: number },
): Promise<LibraryEntryInFull> {
  const subject = `library:${entry.id}`;
  const filename = filenameFor(entry.title, extension);
  const inspection = await inspectOrRefuse(actor, filename, bytes, { entry: subject });
  const version = entry.version + 1;
  const trail = await auditRow({
    action: restored === undefined ? "library.replaced" : "library.version_restored",
    actor,
    subject,
    detail: {
      title: entry.title,
      version,
      ...(restored === undefined ? {} : { restored }),
      note,
      fromSha256: was,
      sha256,
      bytes: bytes.length,
      dims: inspection.dims,
    },
  });

  const storageKey = await store(extension, bytes);
  let saved: StoredEntry;
  try {
    saved = await db.$transaction(async (tx) => {
      const { count } = await tx.libraryModel.updateMany({
        where: { AND: [{ id: entry.id, storageKey: entry.storageKey, version: entry.version }, libraryScope(actor)] },
        data: {
          ...fileColumns(filename, extension, bytes, inspection),
          storageKey,
          version,
          versionNote: note,
          versionAt: new Date(),
        },
      });
      if (count === 0) throw problem(409, CHANGED_COPY);
      await tx.libraryVersion.create({
        data: {
          modelId: entry.id,
          version: entry.version,
          note: entry.versionNote,
          sha256: was,
          fileSize: entry.fileSize,
          storageKey: entry.storageKey,
          createdAt: entry.versionAt ?? entry.createdAt,
        },
      });
      await tx.auditEvent.create({ data: trail });
      return tx.libraryModel.findUniqueOrThrow({ where: { id: entry.id }, select: FIELDS_IN_FULL });
    });
  } catch (error) {
    if (error instanceof StoryProblem) {
      await discard(storageKey);
      throw error;
    }
    console.error("[library] replacing a file failed", error);
    // A connection lost at the last moment does not say whether it was saved,
    // and removing a file an entry names is worse than leaving one none does.
    const named = await db.libraryModel.count({ where: { storageKey } }).catch(() => null);
    if (named === 0) await discard(storageKey);
    throw problem(500, "The new file could not be saved. Try again.");
  }

  // Under its own key, so the old file's picture is never this one's.
  await drawAdded(storageKey, inspection.faces);
  return inFull(saved);
}

/** The digest of the file an entry has, which must be there to be replaced. */
async function currentDigest(entry: StoredEntry): Promise<string> {
  const digest = await digestOf(entry.storageKey);
  if (digest === null) throw problem(502, "The model’s file could not be read.");
  return digest;
}

/**
 * Replace an entry's file with one sent with the request. The caller already
 * holds a slot, as for `addUploadToLibrary`.
 *
 * Tickets made from the entry have their own copy and are not touched. The
 * file it already has makes no version. A retired entry can be given a new
 * file and stays retired: mending it is a reason to have taken it off.
 */
export async function replaceLibraryFile(
  actor: Who,
  id: number,
  raw: Record<string, unknown>,
  rawName: string,
  bytes: Uint8Array,
): Promise<LibraryEntryInFull> {
  const entry = await entryToChange(actor, id);
  const parsed = LibraryReplacementSchema.safeParse(raw);
  if (!parsed.success) throw problem(400, parsed.error.issues[0]?.message ?? "Check the form.");
  const { expectedSha256, note } = parsed.data;

  const was = await currentDigest(entry);
  if (was !== expectedSha256) throw problem(409, CHANGED_COPY);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 === was) return inFull(entry);
  return giveFile(actor, entry, was, { extension: extensionOf(rawName), bytes, sha256, note });
}

/**
 * Put an earlier file back: a new version with a copy of it, so the list only
 * ever grows and every version still has a file of its own.
 */
export async function putBackLibraryVersion(
  actor: Actor,
  id: number,
  rawVersion: unknown,
  rawNote?: unknown,
): Promise<LibraryEntryInFull> {
  assertRunsLibrary(actor);
  const wanted = IdSchema.max(2_147_483_647).safeParse(rawVersion);
  if (!wanted.success) throw problem(400, "Say which version to put back.");
  const restored = wanted.data;
  const note = NoteSchema.safeParse(rawNote ?? `Version ${restored} put back`);
  if (!note.success) throw problem(400, note.error.issues[0]?.message ?? "Check the note.");

  const entry = await entryToChange(actor, id);
  if (restored === entry.version) return inFull(entry);
  const earlier = await db.libraryVersion.findUnique({
    where: { modelId_version: { modelId: id, version: restored } },
    select: { storageKey: true, sha256: true },
  });
  if (!earlier) throw problem(404, "This entry has no such version.");

  return withSlot(async () => {
    const bytes = await readModel(earlier.storageKey);
    const sha256 = bytes && createHash("sha256").update(bytes).digest("hex");
    if (!bytes || sha256 !== earlier.sha256) {
      console.error("[library] an earlier file is not on disk, or not as it was", earlier.storageKey);
      throw problem(502, "That version’s file could not be read.");
    }
    const was = await currentDigest(entry);
    if (sha256 === was) return inFull(entry);
    return giveFile(actor, entry, was, { extension: extensionOf(earlier.storageKey), bytes, sha256, note: note.data, restored });
  });
}

/**
 * Take an entry off the shelf, or put it back. Its files stay either way, so
 * this can be undone, and tickets already made from it have their own.
 */
export async function setLibraryRetired(actor: Actor, id: number, retired: boolean): Promise<LibraryRow> {
  assertRunsLibrary(actor);
  const before = await getLibraryEntry(actor, id);
  if ((before.retiredAt !== null) === retired) return before;

  const entry = await db.libraryModel.update({
    where: { id },
    data: { retiredAt: retired ? new Date() : null },
    select: LIBRARY_FIELDS,
  });
  await record({
    action: retired ? "library.retired" : "library.restored",
    actor,
    subject: `library:${id}`,
    detail: { title: entry.title },
  });
  return entry;
}

// ---------------------------------------------------------------------------
// Requesting
// ---------------------------------------------------------------------------

/**
 * Open a request from an entry: an upload whose bytes the server already has.
 *
 * Retired is refused here rather than by the page having no button, and for an
 * admin too. It is a 409 and not the 404 a read gives: the one person who
 * meets it had the form open when the entry was retired, and "not in the
 * library any more" is what happened.
 *
 * The ticket is `owner`'s. `by` is who asked, when that is not them.
 */
export async function requestFromLibrary(
  owner: Actor,
  id: number,
  body: Record<string, unknown>,
  by: Who = owner,
) {
  const entry = await db.libraryModel.findUnique({
    where: { id },
    select: { id: true, title: true, filename: true, sourceUrl: true, storageKey: true, retiredAt: true },
  });
  if (!entry) throw problem(404, "That model is not in the library.");
  if (entry.retiredAt) throw problem(409, "That model is not in the library any more.");

  const checked = await checkWish({
    title: body.title ?? "",
    material: body.material,
    colorName: body.colorName,
    quantity: body.quantity,
    priority: body.priority ?? undefined,
    tip: body.tip,
    note: body.note ?? "",
    printSettings: body.printSettings ?? "",
    // Left out, the ticket points where the entry does; sent empty, nowhere.
    modelPageUrl: body.modelPageUrl === undefined ? entry.sourceUrl : body.modelPageUrl,
  });
  if (!checked.wish.title) checked.wish.title = entry.title;

  return withSlot(async () => {
    const bytes = await readModel(entry.storageKey);
    if (!bytes) {
      console.error("[library] an entry names a file that is not on disk", entry.storageKey);
      throw problem(502, "The model’s file could not be read.");
    }
    return openRequest(owner, checked, entry.filename, bytes, { libraryId: entry.id }, by);
  });
}
