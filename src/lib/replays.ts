import "server-only";
import { Prisma, type PrintReplay } from "@prisma/client";
import { z } from "zod";

import { auditRow, record } from "@/lib/audit";
import { stillActor } from "@/lib/authz";
import { byteRange } from "@/lib/byte-range";
import { cameraConfigured, replayTotalBytes } from "@/lib/camera-source";
import { db } from "@/lib/db";
import { MP4_PROBLEM, readMp4 } from "@/lib/mp4";
import { onIt } from "@/lib/now-printing";
import { printerConfigured } from "@/lib/printer-address";
import { relay } from "@/lib/relay";
import { discardReplays, kept, sweepReplays } from "@/lib/replay-retention";
import { signature, storyRef, storyScope, type Actor } from "@/lib/scope";
import { offsetOf, pieceFrom } from "@/lib/sliced";
import { digestsOf, openStored, replayKeyFor, writePiece } from "@/lib/storage";
import { StoryProblem } from "@/lib/stories";
import { MAX_REPLAY_BYTES, SLICED_PIECE_BYTES, formatBytes } from "@/lib/upload-limits";

/**
 * Replays: a short sped-up video of a whole print.
 *
 * Whatever records the camera makes them, outside the app, and sends them with
 * the operator token, in pieces as a sliced file is (src/lib/sliced.ts). There
 * is one per plate. The printer's id for the print names it, and the record of the
 * print (src/lib/print-job.ts) says which requests were on that plate. Only where
 * there is no printer, and so no record, the sender says it.
 *
 * **Who may watch one is not decided here.** It is whoever may open one of its
 * tickets, which is `storyScope`, the rule every other screen goes by. And what
 * somebody is told about a replay names only those tickets of it that they may
 * open, and not that there are others.
 *
 * There is no timer in this app. A replay past its time is shown to nobody from
 * that moment, and its file goes the next time anything here is asked for.
 */

const problem = (status: number, message: string) => new StoryProblem(status, message);
export const REPLAYS_A_PAGE = 24;

const OpenSchema = z.strictObject({
  taskId: z.string("give the printer’s id for the print.").regex(/^[\w.:-]{1,80}$/, "is not a printer’s task id."),
  /** Every request that was on the plate, where there is no printer to know it from. */
  tickets: z.array(z.number().int().min(1).max(2_147_483_647)).min(1, "name every ticket on the plate.").max(50).optional(),
  size: z.number().int().min(1),
  sha256: z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/, "must be 64 hexadecimal digits."),
});

function assertMaySend(actor: Actor): void {
  if (!cameraConfigured()) throw problem(404, "Not found.");
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
}

/** Those this person may watch. */
const watchable = (actor: Actor): Prisma.PrintReplayWhereInput => ({ AND: [kept(), { tickets: { some: { story: storyScope(actor) } } }] });

// ---------------------------------------------------------------------------
// Sending one
// ---------------------------------------------------------------------------

const uploadResource = (row: PrintReplay) => ({ id: row.id, size: row.fileSize, received: row.received, pieceBytes: SLICED_PIECE_BYTES });

/** For the sender, who named the tickets. Nobody else is given this one. */
const sentResource = (row: PrintReplay & { tickets: Array<{ storyId: number }> }) => ({
  id: row.id, taskId: row.taskId, size: row.fileSize, sha256: row.sha256, seconds: row.seconds, width: row.width, height: row.height,
  printedAt: row.printedAt.toISOString(), tickets: row.tickets.map((t) => t.storyId).sort((a, b) => a - b),
});
const WITH_TICKETS = { tickets: { select: { storyId: true } } } as const;

/** Refusals of what was understood go on the trail, under the print. */
async function audited<T>(actor: Actor, taskId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StoryProblem && error.status !== 404) {
      await record({ action: "replay.refused", actor, subject: "replay", detail: { taskId, reason: error.message } });
    }
    throw error;
  }
}

/** Two that are about the same print, or about the room there is, take turns. */
const inTurn = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ppp.replays'))`;
  return work(tx);
}, { timeout: 60_000, maxWait: 20_000 });

/** The tickets that have this print on record, by their numbers. */
const onRecord = async (tx: Prisma.TransactionClient, taskId: string) =>
  (await tx.story.findMany({ where: onIt(taskId), select: { id: true }, orderBy: { id: "asc" } })).map((s) => s.id);

/**
 * Which tickets it is for, and when the print was.
 *
 * With a printer the record of the print says who was on its plate, and the
 * sender has no say in it: the list decides who may watch. Without one nothing
 * puts a print on record, and the sender's word is all there is. Then every
 * ticket named has to be there and past being asked for.
 */
async function printOn(taskId: string, named: number[] | undefined): Promise<{ tickets: number[]; printedAt: Date }> {
  if (printerConfigured()) {
    if (named) throw problem(400, "tickets: leave them out. The record of the print says which were on the plate.");
    const on = await onRecord(db, taskId);
    if (on.length === 0) throw problem(409, "No ticket has that print on record. Attach the print first.");
    const job = await db.printJob.findUnique({ where: { taskId } });
    const start = await db.printStart.findFirst({ where: { taskId } });
    return { tickets: on, printedAt: job?.printingAt ?? start?.endedAt ?? job?.createdAt ?? new Date() };
  }
  if (!named) throw problem(400, "tickets: name every ticket on the plate.");
  const tickets = [...new Set(named)];
  const stories = await db.story.findMany({ where: { id: { in: tickets } }, select: { id: true, status: true } });
  const missing = tickets.filter((id) => !stories.some((s) => s.id === id));
  if (missing.length) throw problem(404, `There is no ticket ${missing.join(", ")}.`);
  const early = stories.find((s) => s.status === "Requested" || s.status === "Declined");
  if (early) throw problem(409, `${storyRef(early.id)} is ${early.status.toLowerCase()}. It cannot have been on the plate.`);
  return { tickets, printedAt: new Date() };
}

/**
 * Opens an upload. The same file again is answered with what there is: the
 * finished one, or the unfinished one to go on with. Another file for the same
 * print takes the place of the one before, once it is whole.
 *
 * Who may watch is worked out each time, so sending it again corrects that.
 */
export async function openReplay(actor: Actor, body: unknown) {
  assertMaySend(actor);
  const parsed = OpenSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw problem(400, `${issue?.path.join(".") || "body"}: ${issue?.message ?? "not valid."}`);
  }
  const { taskId, size, sha256 } = parsed.data;
  return audited(actor, taskId, async () => {
    if (size > MAX_REPLAY_BYTES) throw problem(413, `A replay can be ${formatBytes(MAX_REPLAY_BYTES)} at most.`);
    const { tickets, printedAt } = await printOn(taskId, parsed.data.tickets);
    await sweepReplays();
    const audit = await auditRow({ action: "replay.tickets", actor, subject: "replay", detail: { taskId, tickets: tickets.map(storyRef) } });
    const dropped: string[] = [];
    // Adding a ticket waits for whoever holds it, and has others wait for this.
    // So the record is looked at once more after that.
    const stillOn = async (tx: Prisma.TransactionClient) => {
      if (printerConfigured() && (await onRecord(tx, taskId)).join() !== tickets.join()) {
        throw problem(409, "The record of that print was changed at the same moment. Send it again.");
      }
    };
    const answer = await inTurn(async (tx) => {
      const there = await tx.printReplay.findMany({ where: { taskId }, include: WITH_TICKETS });
      const same = there.filter((r) => r.sha256 === sha256 && r.fileSize === size).sort((a, b) => Number(!a.completedAt) - Number(!b.completedAt))[0];
      if (same) {
        const now = same.tickets.map((t) => t.storyId);
        if (now.length !== tickets.length || !now.every((id) => tickets.includes(id))) {
          await tx.printReplayTicket.deleteMany({ where: { replayId: same.id } });
          await tx.printReplayTicket.createMany({ data: tickets.map((storyId) => ({ replayId: same.id, storyId })) });
          await stillOn(tx);
          if (same.completedAt) await tx.auditEvent.create({ data: audit });
        }
        return tx.printReplay.findUniqueOrThrow({ where: { id: same.id }, include: WITH_TICKETS });
      }
      for (const old of there.filter((r) => !r.completedAt)) {
        await tx.printReplay.delete({ where: { id: old.id } });
        dropped.push(old.storageKey);
      }
      const { _sum } = await tx.printReplay.aggregate({ _sum: { fileSize: true } });
      if (Number(_sum.fileSize ?? 0) + size > replayTotalBytes()) {
        throw problem(507, "There is no room for this replay. The oldest go when their time is up; REPLAY_MAX_GB and REPLAY_KEEP_DAYS say how much and how long.");
      }
      const opened = await tx.printReplay.create({
        data: {
          taskId, storageKey: replayKeyFor(), fileSize: size, sha256, printedAt, sentBy: signature(actor),
          tickets: { create: tickets.map((storyId) => ({ storyId })) },
        },
        include: WITH_TICKETS,
      });
      await stillOn(tx);
      return opened;
    });
    await discardReplays(dropped);
    return answer.completedAt ? { replay: sentResource(answer), upload: null } : { replay: null, upload: uploadResource(answer) };
  });
}

async function uploadOr404(tx: Prisma.TransactionClient, id: string) {
  const upload = await tx.printReplay.findFirst({ where: { id, completedAt: null }, include: WITH_TICKETS });
  if (!upload) throw problem(404, "There is no such upload. Open a new one.");
  return upload;
}

/** The next piece, by the same terms as a sliced file's. */
export async function takeReplayPiece(actor: Actor, id: string, request: Request) {
  assertMaySend(actor);
  const offset = offsetOf(request);
  await uploadOr404(db, id);
  const bytes = await pieceFrom(request);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "printReplay" WHERE "id" = ${id} FOR UPDATE`;
    const upload = await uploadOr404(tx, id);
    if (offset !== upload.received) return { ok: false as const, received: upload.received };
    if (offset + bytes.length > upload.fileSize) throw problem(400, "That is more than the size the upload was opened with.");
    await writePiece(upload.storageKey, offset, bytes);
    const received = offset + bytes.length;
    await tx.printReplay.update({ where: { id }, data: { received } });
    return { ok: true as const, received };
  }, { timeout: 60_000, maxWait: 20_000 });
}

/**
 * The file is whole, is the one that was named, is a video a browser plays, and
 * is still some ticket's. Otherwise it is removed.
 */
export async function finishReplay(actor: Actor, id: string) {
  assertMaySend(actor);
  const upload = await uploadOr404(db, id);
  if (upload.received !== upload.fileSize) throw problem(409, `Only ${upload.received} of ${upload.fileSize} bytes have arrived.`);
  return audited(actor, upload.taskId, async () => {
    const refuse = async (status: number, message: string): Promise<never> => {
      await db.printReplay.deleteMany({ where: { id, completedAt: null } });
      await discardReplays([upload.storageKey]);
      throw problem(status, message);
    };
    const digests = await digestsOf(upload.storageKey, "sha256");
    const file = digests && await openStored(upload.storageKey);
    if (!file) return refuse(502, "The file could not be read back. Send it again.");
    const video = await readMp4(file, upload.fileSize).finally(() => file.close());
    if (digests.sha256 !== upload.sha256) return refuse(422, "What arrived is not the file you named: its SHA-256 is another one. Send it again.");
    if (typeof video === "string") return refuse(422, MP4_PROBLEM[video]);

    const done = await inTurn(async (tx) => {
      // Held, so that a record that goes to another ticket now waits for this.
      await tx.$queryRaw`SELECT "storyId" FROM "printReplayTicket" WHERE "replayId" = ${id} FOR UPDATE`;
      const { taskId, tickets } = await uploadOr404(tx, id);
      if (tickets.length === 0) return null;
      const audit = await auditRow({
        action: "replay.attached", actor, subject: "replay",
        detail: { taskId, tickets: tickets.map((t) => storyRef(t.storyId)), bytes: upload.fileSize, sha256: upload.sha256 },
      });
      const before = await tx.printReplay.findMany({ where: { taskId, completedAt: { not: null } }, select: { id: true, storageKey: true } });
      await tx.printReplay.deleteMany({ where: { id: { in: before.map((r) => r.id) } } });
      const { width, height, seconds } = video;
      const finished = await tx.printReplay.update({ where: { id }, data: { completedAt: new Date(), width, height, seconds }, include: WITH_TICKETS });
      await tx.auditEvent.create({ data: audit });
      return { finished, before };
    });
    if (!done) return refuse(409, "The print is no longer on record for any ticket that this was sent for. Open it again.");
    await discardReplays(done.before.map((r) => r.storageKey));
    return { replay: sentResource(done.finished) };
  });
}

/** Takes one away, whatever its state: the wrong video, or one somebody does not want kept. */
export async function removeReplay(actor: Actor, id: string): Promise<void> {
  assertMaySend(actor);
  const row = await db.printReplay.findUnique({ where: { id } });
  if (!row || !(await db.printReplay.deleteMany({ where: { id } })).count) throw problem(404, "There is no such replay.");
  await discardReplays([row.storageKey]);
  await record({ action: "replay.removed", actor, subject: "replay", detail: { taskId: row.taskId } });
}

// ---------------------------------------------------------------------------
// Watching one
// ---------------------------------------------------------------------------

/** What somebody is shown of them, newest print first. */
async function shown(actor: Actor, where: Prisma.PrintReplayWhereInput, take: number, after?: string) {
  const rows = await db.printReplay.findMany({
    where: { AND: [watchable(actor), where] },
    orderBy: [{ printedAt: "desc" }, { id: "desc" }],
    take, ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    select: {
      id: true, taskId: true, printedAt: true, seconds: true, width: true, height: true, fileSize: true,
      // Only theirs. This is the one place the names on a plate come from.
      tickets: { where: { story: storyScope(actor) }, orderBy: { storyId: "asc" }, select: { story: { select: { id: true, title: true } } } },
    },
  });
  // Theirs again: how somebody else's piece came out is not for them.
  const lines = await db.printJobTicket.findMany({
    where: { job: { taskId: { in: rows.map((r) => r.taskId) } }, story: storyScope(actor) }, select: { state: true, job: { select: { taskId: true } } },
  });
  return rows.map(({ taskId, tickets, printedAt, fileSize, ...row }) => {
    const states = new Set(lines.filter((line) => line.job.taskId === taskId).map((line) => line.state));
    // Several that ended in different ways have no one word for it.
    const state = states.size === 1 ? [...states][0] : null;
    return {
      ...row,
      size: fileSize,
      printedAt: printedAt.toISOString(),
      // How it ended, and not why: the reason is in somebody's words, on a ticket.
      outcome: state === "failed" || state === "cancelled" || state === "finished" ? state : null,
      tickets: tickets.map(({ story }) => ({ id: story.id, ref: storyRef(story.id), title: story.title })),
      url: `/api/replays/${row.id}/video`,
    };
  });
}
export type ShownReplay = Awaited<ReturnType<typeof shown>>[number];

export async function listReplays(actor: Actor, after?: string) {
  if (!cameraConfigured()) throw problem(404, "Not found.");
  await sweepReplays();
  const rows = await shown(actor, {}, REPLAYS_A_PAGE + 1, after);
  const replays = rows.slice(0, REPLAYS_A_PAGE);
  return { replays, nextCursor: rows.length > REPLAYS_A_PAGE ? replays.at(-1)!.id : null };
}

export async function oneReplay(actor: Actor, id: string): Promise<ShownReplay | null> {
  return cameraConfigured() ? (await shown(actor, { id }, 1))[0] ?? null : null;
}

/** Those of one ticket's prints. The first try may have failed, and have one too. */
export async function replaysOf(actor: Actor, storyId: number): Promise<ShownReplay[]> {
  return cameraConfigured() ? shown(actor, { tickets: { some: { storyId } } }, 5) : [];
}

/**
 * The video, or the part of it that was asked for. Every request is checked, and
 * a long answer again while it is being given.
 */
export async function replayVideo(actor: Actor, id: string, request: Request): Promise<Response> {
  if (!cameraConfigured()) throw problem(404, "Not found.");
  const allowed = (who: Actor) => db.printReplay.findFirst({ where: { AND: [watchable(who), { id }] } });
  const row = await allowed(actor);
  if (!row) {
    await record({ action: "file.refused", actor, subject: `replay:${id.slice(0, 40)}`, detail: { reason: "not visible to this account" } });
    throw problem(404, "There is no such replay.");
  }
  const etag = `"${row.sha256}"`;
  const headers: Record<string, string> = { "accept-ranges": "bytes", "cache-control": "private, no-store", etag };
  const ifRange = request.headers.get("if-range");
  const range = byteRange(ifRange && ifRange !== etag ? null : request.headers.get("range"), row.fileSize);
  if (range === "none") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${row.fileSize}` } });
  // No length: Next sends every body in chunks and leaves that header out. The
  // range says how much there is, and one broken off lacks its last chunk.
  const { start, end } = range ?? { start: 0, end: row.fileSize - 1 };
  const answer = {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "content-type": "video/mp4",
      "content-disposition": "inline",
      ...(range ? { "content-range": `bytes ${start}-${end}/${row.fileSize}` } : {}),
    },
  };
  if (request.method === "HEAD") return new Response(null, answer);
  const file = await openStored(row.storageKey);
  if (!file) {
    console.error("[replays] row names a file that is not on disk", row.storageKey);
    throw problem(502, "The replay could not be read.");
  }
  return new Response(relay(file.createReadStream({ start, end }), {
    allowed: async () => {
      const now = await stillActor(request.headers);
      return now?.id === actor.id && await allowed(now) !== null;
    },
    signal: request.signal,
    fixedLength: true,
  }), answer);
}
