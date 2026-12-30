import "server-only";
import { Prisma, type SlicedFile, type StoryStatus } from "@prisma/client";
import { z } from "zod";

import { auditRow, record } from "@/lib/audit";
import { db } from "@/lib/db";
import { GOO_PROBLEM, readGoo, readGooPreview, type SlicedAbout } from "@/lib/goo";
import { encodeRgb } from "@/lib/picture";
import { printerConfigured } from "@/lib/printer-address";
import { REQUEST_TOKEN_ACTOR, START_UNDER_WAY, signature, storyRef, type Actor, type RequestToken } from "@/lib/scope";
import { discardSliced, sweepSliced } from "@/lib/sliced-retention";
import { digestsOf, openStored, slicedKeyFor, writePiece } from "@/lib/storage";
import { StoryProblem } from "@/lib/stories";
import {
  MAX_SLICED_BYTES, MAX_SLICED_TOTAL_BYTES, SLICED_PIECE_BYTES, formatBytes,
} from "@/lib/upload-limits";

/**
 * The sliced file of an accepted request: attaching one, and an admin's word
 * that it has been checked. Starting it is src/lib/printing.ts.
 *
 * An admin or the request token may attach. Only an admin may check, and the
 * functions that check, confirm and start take an `Actor`, which the token is
 * not.
 *
 * It arrives in pieces, for two reasons: these files are larger than what a
 * proxy in front of the app may let through in one request, and larger than
 * what the app should hold. Each piece goes to the disk as it comes, and
 * whether the whole is right is decided at the end, by its digest and by
 * walking it from the first layer to the last.
 */

const problem = (status: number, message: string) => new StoryProblem(status, message);

type Sender = Actor | RequestToken;
const isToken = (by: Sender): by is RequestToken => by.role === REQUEST_TOKEN_ACTOR.role;
const nameOf = (by: Sender) => (isToken(by) ? by.email : signature(by));

/** Off means that none of this exists, for an admin too. */
export function assertPrinterConfigured(): void {
  if (!printerConfigured()) throw problem(404, "Starting prints from here is not set up.");
}

function assertMayAttach(by: Sender): void {
  assertPrinterConfigured();
  if (!isToken(by) && by.role !== "admin") throw problem(403, "Only the printer owner can do that.");
}

/**
 * What the printer is told the file is called: the ticket, and the start of the
 * file's own digest. Nothing in it was typed by anybody, and two different
 * files never share one.
 */
export const printerFileName = (storyId: number, sha256: string) => `${storyRef(storyId)}-${sha256.slice(0, 12)}.goo`;

/** For reading only: no control or direction characters, and nothing before a slash. */
const displayName = (raw: string): string =>
  (raw.split(/[\\/]/).pop() ?? "").replace(/[\p{C}"]/gu, "").trim().slice(0, 120) || "sliced.goo";

const Digest = z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/, "must be 64 hexadecimal digits.");

export const SlicedUploadSchema = z.strictObject({
  filename: z.string().trim().min(1).max(255).regex(/\.goo$/i, "must end in .goo."),
  size: z.number().int().min(1),
  /** The model it was sliced from. */
  modelSha256: Digest,
  /** Of the whole sliced file. A script must give it; a browser cannot easily. */
  sha256: Digest.optional(),
});

type StoryForSlicing = { id: number; status: StoryStatus; title: string; storageKey: string };

export async function storyOr404(id: number): Promise<StoryForSlicing> {
  const story = id > 2_147_483_647 ? null : await db.story.findUnique({
    where: { id }, select: { id: true, status: true, title: true, storageKey: true },
  });
  if (!story) throw problem(404, "That ticket no longer exists.");
  return story;
}

/** The digest of the ticket's model as it is on the disk now. */
export async function modelDigest(storageKey: string): Promise<string> {
  const digests = await digestsOf(storageKey, "sha256");
  if (!digests) throw problem(502, "The ticket’s model file could not be read.");
  return digests.sha256;
}

export function currentSliced(storyId: number): Promise<SlicedFile | null> {
  return db.slicedFile.findFirst({ where: { storyId, completedAt: { not: null }, removedAt: null } });
}

/** One, as the API gives it. Named field by field; where it is kept is not among them. */
export function slicedResource(file: SlicedFile, modelSha256: string | null) {
  return {
    filename: file.filename,
    size: file.fileSize,
    sha256: file.sha256,
    modelSha256: file.modelSha256,
    outOfDate: file.modelSha256 !== modelSha256,
    printerFilename: file.sha256 ? printerFileName(file.storyId, file.sha256) : null,
    about: file.about as SlicedAbout | null,
    sentBy: file.sentBy,
    sentAt: (file.completedAt ?? file.createdAt).toISOString(),
    checked: file.checkedAt ? { at: file.checkedAt.toISOString(), by: file.checkedBy } : null,
  };
}

const uploadResource = (file: SlicedFile) => ({
  id: file.id,
  filename: file.filename,
  size: file.fileSize,
  received: file.received,
  pieceBytes: SLICED_PIECE_BYTES,
});

/** What a slicing script needs to know before it starts, and after. */
export async function slicedState(by: Sender, storyId: number) {
  assertMayAttach(by);
  const story = await storyOr404(storyId);
  const [modelSha256, current, unfinished] = await Promise.all([
    modelDigest(story.storageKey),
    currentSliced(story.id),
    db.slicedFile.findFirst({ where: { storyId: story.id, completedAt: null }, orderBy: { createdAt: "desc" } }),
  ]);
  return {
    ref: storyRef(story.id),
    status: story.status,
    modelSha256,
    maxBytes: MAX_SLICED_BYTES,
    pieceBytes: SLICED_PIECE_BYTES,
    sliced: current ? slicedResource(current, modelSha256) : null,
    upload: unfinished ? uploadResource(unfinished) : null,
  };
}

function assertTakesFile(story: { id: number; status: string }): void {
  if (story.status !== "Accepted") {
    throw problem(409, `${storyRef(story.id)} is ${story.status.toLowerCase()}. A sliced file goes with an accepted request.`);
  }
}

/** Puts a refusal on the audit log, unless it is only a request that did not parse, and passes it on. */
async function audited<T>(by: Sender, storyId: number, detail: Record<string, unknown>, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StoryProblem && error.status !== 400 && error.status !== 404) {
      await record({ action: "sliced.refused", actor: by, subject: storyRef(storyId), detail: { ...detail, reason: error.message } });
    }
    throw error;
  }
}

/**
 * Opens an upload. The same file again is answered with what there is: the
 * finished one, or the unfinished one to go on with. Another file replaces an
 * unfinished one.
 */
export async function openSlicedUpload(by: Sender, storyId: number, body: unknown) {
  assertMayAttach(by);
  const parsed = SlicedUploadSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw problem(400, `${issue?.path.join(".") || "body"}: ${issue?.message ?? "not valid."}`);
  }
  const { filename, sha256 } = parsed.data;
  if ((isToken(by) || by.via) && !sha256) throw problem(400, "sha256: give the digest of the whole sliced file.");
  return audited(by, storyId, { filename: displayName(filename) }, () => openUpload(by, storyId, parsed.data));
}

async function openUpload(by: Sender, storyId: number, { filename, size, modelSha256, sha256 }: z.infer<typeof SlicedUploadSchema>) {
  const story = await storyOr404(storyId);
  assertTakesFile(story);
  if (size > MAX_SLICED_BYTES) throw problem(413, `A sliced file can be ${formatBytes(MAX_SLICED_BYTES)} at most.`);
  if ((await modelDigest(story.storageKey)) !== modelSha256) {
    throw problem(409, "That was sliced from another model than the one on this ticket. Slice the ticket’s own file.");
  }

  await sweepSliced();
  const current = await currentSliced(story.id);
  if (current && sha256 && current.sha256 === sha256 && current.modelSha256 === modelSha256) {
    return { upload: null, sliced: slicedResource(current, modelSha256) };
  }

  const dropped: string[] = [];
  const upload = await db.$transaction(async (tx) => {
    // The advisory lock is for the total below, which is about every ticket.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ppp.sliced.total'))`;
    const unfinished = await tx.slicedFile.findMany({ where: { storyId: story.id, completedAt: null } });
    const same = sha256 && unfinished.find((f) =>
      f.declaredSha256 === sha256 && f.fileSize === size && f.modelSha256 === modelSha256);
    if (same) return same;
    for (const old of unfinished) {
      await tx.slicedFile.delete({ where: { id: old.id } });
      dropped.push(old.storageKey);
    }
    const { _sum } = await tx.slicedFile.aggregate({ where: { removedAt: null }, _sum: { fileSize: true } });
    if (Number(_sum.fileSize ?? 0) + size > MAX_SLICED_TOTAL_BYTES) {
      throw problem(507, `Sliced files may take ${formatBytes(MAX_SLICED_TOTAL_BYTES)} in all, and there is no room for this one. ` +
        "They are removed when a request leaves the printer.");
    }
    return tx.slicedFile.create({
      data: {
        storyId: story.id, modelSha256, filename: displayName(filename), fileSize: size,
        storageKey: slicedKeyFor(), declaredSha256: sha256 ?? null, sentBy: nameOf(by),
      },
    });
  });
  await Promise.all(dropped.map(discardSliced));
  return { upload: uploadResource(upload), sliced: null };
}

/** At most `SLICED_PIECE_BYTES` of a body, or a refusal as soon as there is more. */
export async function pieceFrom(request: Request): Promise<Buffer> {
  const tooMuch = () => problem(413, `Send at most ${formatBytes(SLICED_PIECE_BYTES)} at a time.`);
  if (Number(request.headers.get("content-length") ?? 0) > SLICED_PIECE_BYTES) throw tooMuch();
  if (!request.body) throw problem(400, "That piece is empty.");
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > SLICED_PIECE_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooMuch();
    }
    parts.push(value);
  }
  if (size === 0) throw problem(400, "That piece is empty.");
  return Buffer.concat(parts, size);
}

export function offsetOf(request: Request): number {
  const raw = new URL(request.url).searchParams.get("offset") ?? "";
  if (!/^\d{1,10}$/.test(raw)) throw problem(400, "offset: say where this piece starts.");
  return Number(raw);
}

/**
 * Takes the next piece. It must start where the last one ended. One that does
 * not is refused with `received`, which is also how a sender that lost an
 * answer finds out whether its piece arrived.
 */
export async function takePiece(by: Sender, storyId: number, uploadId: string, request: Request) {
  assertMayAttach(by);
  const offset = offsetOf(request);
  // Before the body is read: an unknown upload costs nobody eight megabytes.
  await uploadOr404(db, storyId, uploadId);
  const bytes = await pieceFrom(request);

  return db.$transaction(async (tx) => {
    // Two of the same piece at once take turns, so what is on the disk is
    // always what `received` counts.
    await tx.$queryRaw`SELECT "id" FROM "slicedFile" WHERE "id" = ${uploadId} FOR UPDATE`;
    const upload = await uploadOr404(tx, storyId, uploadId);
    if (offset !== upload.received) return { ok: false as const, received: upload.received };
    if (offset + bytes.length > upload.fileSize) throw problem(400, "That is more than the size the upload was opened with.");
    await writePiece(upload.storageKey, offset, bytes);
    const received = offset + bytes.length;
    await tx.slicedFile.update({ where: { id: upload.id }, data: { received } });
    return { ok: true as const, received };
  }, { timeout: 60_000, maxWait: 20_000 });
}

async function uploadOr404(tx: Prisma.TransactionClient, storyId: number, uploadId: string): Promise<SlicedFile> {
  const upload = await tx.slicedFile.findFirst({ where: { id: uploadId, storyId, completedAt: null } });
  if (!upload) throw problem(404, "There is no such upload. Open a new one.");
  return upload;
}

/**
 * Finishes an upload: the file is whole, is what the sender said, and is a
 * `.goo` from its first byte to its last. Then it takes the place of the one
 * before, unchecked. A file that fails is removed, and the one before stays.
 */
export async function finishSlicedUpload(by: Sender, storyId: number, uploadId: string) {
  assertMayAttach(by);
  const upload = await uploadOr404(db, storyId, uploadId);
  if (upload.received !== upload.fileSize) {
    throw problem(409, `Only ${upload.received} of ${upload.fileSize} bytes have arrived.`);
  }

  const refuse = async (status: number, message: string, reason: string): Promise<never> => {
    await db.slicedFile.deleteMany({ where: { id: upload.id, completedAt: null } });
    await discardSliced(upload.storageKey);
    await record({ action: "sliced.refused", actor: by, subject: storyRef(storyId), detail: { filename: upload.filename, reason } });
    throw problem(status, message);
  };

  const digests = await digestsOf(upload.storageKey, "sha256", "md5");
  if (!digests) return refuse(502, "The file could not be read back. Send it again.", "unreadable");
  if (upload.declaredSha256 && upload.declaredSha256 !== digests.sha256) {
    return refuse(422, "What arrived is not the file you named: its SHA-256 is another one. Send it again.", "sha256");
  }
  const file = await openStored(upload.storageKey);
  if (!file) return refuse(502, "The file could not be read back. Send it again.", "unreadable");
  const read = await readGoo(file, upload.fileSize).finally(() => file.close());
  if (!read.ok) return refuse(422, GOO_PROBLEM[read.problem], read.problem);

  const audit = await auditRow({
    action: "sliced.attached",
    actor: by,
    subject: storyRef(storyId),
    detail: { filename: upload.filename, bytes: upload.fileSize, sha256: digests.sha256, modelSha256: upload.modelSha256 },
  });
  const { finished, replaced } = await audited(by, storyId, { filename: upload.filename }, () => db.$transaction(async (tx) => {
    // The same lock the command to start takes, so a file is never swapped
    // between being looked at and being started.
    await tx.$queryRaw`SELECT "id" FROM "story" WHERE "id" = ${storyId} FOR UPDATE`;
    const story = await tx.story.findUnique({ where: { id: storyId }, select: { id: true, status: true } });
    if (!story) throw problem(404, "That ticket no longer exists.");
    assertTakesFile(story);
    if (await tx.printStart.count({ where: { storyId, state: { in: [...START_UNDER_WAY] } } })) {
      throw problem(409, "This ticket’s print is being started. The sliced file cannot change now.");
    }
    const replaced = await tx.slicedFile.findMany({ where: { storyId, completedAt: { not: null }, removedAt: null } });
    await tx.slicedFile.updateMany({ where: { id: { in: replaced.map((f) => f.id) } }, data: { removedAt: new Date() } });
    const { count } = await tx.slicedFile.updateMany({
      where: { id: upload.id, completedAt: null },
      data: { completedAt: new Date(), sha256: digests.sha256, md5: digests.md5, about: read.about },
    });
    if (count === 0) throw problem(409, "That upload was already finished.");
    await tx.auditEvent.create({ data: audit });
    return { finished: await tx.slicedFile.findUniqueOrThrow({ where: { id: upload.id } }), replaced };
  }));
  await Promise.all(replaced.map((f) => discardSliced(f.storageKey)));
  return slicedResource(finished, upload.modelSha256);
}

/**
 * An admin has looked at the sliced file. Names the one they saw, so a file
 * that arrived since the page was drawn is not checked by it.
 */
export async function checkSliced(actor: Actor, storyId: number, rawSha256: unknown) {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can check a sliced file.");
  return audited(actor, storyId, { what: "check" }, () => check(actor, storyId, rawSha256));
}

async function check(actor: Actor, storyId: number, rawSha256: unknown) {
  const story = await storyOr404(storyId);
  assertTakesFile(story);
  const current = await currentSliced(storyId);
  if (!current) throw problem(409, "There is no sliced file on this ticket.");
  if (current.sha256 !== rawSha256) throw problem(409, "The sliced file is not the one you were looking at. Look again.");
  if ((await modelDigest(story.storageKey)) !== current.modelSha256) {
    throw problem(409, "The model has changed since this was sliced. Slice it again.");
  }
  const audit = await auditRow({
    action: "sliced.checked",
    actor,
    subject: storyRef(storyId),
    detail: { filename: current.filename, sha256: current.sha256 },
  });
  const checkedAt = new Date();
  await db.$transaction(async (tx) => {
    const { count } = await tx.slicedFile.updateMany({
      where: { id: current.id, removedAt: null }, data: { checkedAt, checkedBy: signature(actor) },
    });
    if (count === 0) throw problem(409, "The sliced file was replaced at that moment. Look again.");
    await tx.auditEvent.create({ data: audit });
  });
  return slicedResource({ ...current, checkedAt, checkedBy: signature(actor) }, current.modelSha256);
}

/** For an admin to download, or to see the picture its slicer put in it. */
export async function slicedForAdmin(actor: Actor, storyId: number): Promise<SlicedFile> {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
  await storyOr404(storyId);
  const current = await currentSliced(storyId);
  if (!current) throw problem(404, "There is no sliced file on this ticket.");
  return current;
}

export async function slicedPicture(actor: Actor, storyId: number): Promise<Uint8Array> {
  const file = await openStored((await slicedForAdmin(actor, storyId)).storageKey);
  if (!file) throw problem(502, "The sliced file could not be read.");
  const picture = await readGooPreview(file).finally(() => file.close());
  if (!picture) throw problem(502, "The sliced file could not be read.");
  return encodeRgb(picture.side, picture.rgb);
}
