import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";

import { record } from "@/lib/audit";
import { WishSchema } from "@/lib/catalog";
import { db } from "@/lib/db";
import { drawAdded } from "@/lib/library-picture";
import { checkWish, openRequest } from "@/lib/intake";
import { REJECTION_COPY, extensionOf, inspectModel } from "@/lib/models";
import { storyRef, type Actor, type RequestToken } from "@/lib/scope";
import { MIME_FOR, deleteModel, openModel, putModel, readModel, storageKeyFor } from "@/lib/storage";
import { IdSchema, StoryProblem } from "@/lib/stories";
import { BUSY_COPY, acquireSlot, releaseSlot } from "@/lib/upload-slots";

/**
 * The library: models an admin has checked, that anyone signed in may request.
 *
 * Like `stories.ts`, every rule is here and both front doors (the pages'
 * actions and the JSON API) call it. Three of them shape the rest:
 *
 *   1. **An entry owns its file.** Adding from a ticket copies the bytes and so
 *      does requesting, so no file has two owners. Withdrawing a ticket deletes
 *      the ticket's copy and nobody else's; retiring an entry deletes nothing.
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
 *
 * The request token (`src/lib/request-token.ts`) may do three things here:
 * read what a member can, add a file, and request an entry for somebody. Those
 * are the functions that take a `RequestToken`; the others do not compile with
 * one.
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
  retiredAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LibraryModelSelect;

export type LibraryRow = Prisma.LibraryModelGetPayload<{ select: typeof LIBRARY_FIELDS }>;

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
 * SHA-256 of the file as it is on the disk now, in hex, so that whoever added
 * it can tell that what is kept is what they sent. Streamed: it needs no
 * upload slot, because it never holds the file.
 */
export async function libraryDigest(actor: Who, id: number): Promise<string> {
  const { storageKey } = await libraryFile(actor, id);
  const file = await openModel(storageKey);
  if (!file) {
    console.error("[library] an entry names a file that is not on disk", storageKey);
    throw problem(502, "The model’s file could not be read.");
  }
  const hash = createHash("sha256");
  for await (const chunk of file.stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// The admins' actions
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

async function addEntry(
  actor: Who,
  fields: EntryFields,
  rawName: string,
  bytes: Uint8Array,
  from?: { story: string },
): Promise<LibraryRow> {
  const extension = extensionOf(rawName);
  const filename = filenameFor(fields.title, extension);

  // The same authority an upload answers to, for a ticket's file as well: it
  // passed once, but what is copied is what is on the disk now.
  const inspection = inspectModel(filename, bytes);
  if (!inspection.ok) {
    await record({
      action: "upload.rejected",
      actor,
      subject: filename,
      detail: { reason: inspection.reason, bytes: bytes.length, to: "library", ...from },
    });
    throw problem(422, REJECTION_COPY[inspection.reason]);
  }

  const storageKey = storageKeyFor(extension, "library");
  try {
    await putModel(storageKey, bytes);
  } catch (error) {
    console.error("[library] storage write failed", error);
    throw problem(502, "The file could not be stored. Try again in a moment.");
  }

  let entry: LibraryRow;
  try {
    entry = await db.libraryModel.create({
      data: {
        ...fields,
        filename,
        fileSize: bytes.length,
        mimeType: MIME_FOR[extension] ?? "application/octet-stream",
        storageKey,
        dims: inspection.dims,
        ...inspection.edges,
      },
      select: LIBRARY_FIELDS,
    });
  } catch (error) {
    console.error("[library] insert failed", error);
    await deleteModel(storageKey).catch((e) => console.error(`[library] ${storageKey} not removed`, e));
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
 * Change what an entry says. A field left out keeps its value. The file is the
 * one thing that cannot change: a different model is a different entry.
 */
export async function updateLibraryEntry(
  actor: Actor,
  id: number,
  changes: Record<string, unknown>,
): Promise<LibraryRow> {
  assertRunsLibrary(actor);
  const before = await getLibraryEntry(actor, id);
  const fields = entryFields(
    Object.fromEntries(ENTRY_KEYS.map((key) => [key, changes[key] === undefined ? before[key] : changes[key]])),
  );
  const changed = ENTRY_KEYS.filter((key) => fields[key] !== before[key]);
  if (changed.length === 0) return before;

  const entry = await db.libraryModel.update({ where: { id }, data: fields, select: LIBRARY_FIELDS });
  await record({
    action: "library.updated",
    actor,
    subject: `library:${id}`,
    detail: { title: entry.title, changed },
  });
  return entry;
}

/**
 * Take an entry off the shelf, or put it back. The file stays either way, so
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
