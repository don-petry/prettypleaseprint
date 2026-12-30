import "server-only";
import type { Prisma, PrintJob, StoryStatus } from "@prisma/client";
import { z } from "zod";

import { auditRow } from "@/lib/audit";
import { notify } from "@/lib/authz";
import { db } from "@/lib/db";
import {
  Refusal, cancelIfPrinted, confirmationProblem, converse, isAdmin, isTaken, jobResource, latestConfirmation, live, lookProblem,
  markOfConfirmation, read, refused, type JobAbout, type Mark, type Reading,
} from "@/lib/printing";
import type { Status } from "@/lib/sdcp";
import { START_UNDER_WAY, assertPrintReturn, assertTransition, signature, storyRef, type Actor } from "@/lib/scope";
import { baseName, type Task } from "@/lib/sdcp";
import type { SlicedAbout } from "@/lib/goo";
import { assertPrinterConfigured, modelDigest, printerFileName, storyOr404 } from "@/lib/sliced";
import { sweepSliced } from "@/lib/sliced-retention";
import { StoryProblem } from "@/lib/stories";

/**
 * The print itself, for a tool that watches the printer: one that was sent from
 * outside the site, and how any print ended.
 *
 * What moves a ticket here is what the printer reports when it is asked, never
 * the tool's word for it:
 *
 *  - **To Printing**, when it says that it is printing that file under that task
 *    now, has printed nothing else since a live "plate clear", and that
 *    confirmation is spent by it.
 *  - **To Delivery**, from Printing alone, when it says that this task, of that
 *    file, completed at its last layer.
 *
 * **Complete is not good.** A printer that pulled an empty plate out of the tank
 * a thousand times reports a completed print. So the printer's word goes no
 * further than Delivery, and **Done** takes a person's: that they saw the print
 * and it came out right. That one failed is a person's word too, also after the
 * printer called it complete. It takes the ticket back to **Accepted**, for
 * another try, and is the only thing that takes one back.
 */

const problem = (status: number, message: string) => new StoryProblem(status, message);

const Digest = z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/, "must be 64 hexadecimal digits.");
const TaskId = z.string("give the printer's id for the print.").regex(/^[\w.:-]{1,80}$/, "is not a printer's task id.");
const figure = (max: number) => z.number().positive().max(max).optional();

export const PrintJobSchema = z.strictObject({
  /** As the printer calls it. */
  filename: z.string().trim().min(1).max(255).regex(/^[^/\\\p{C}"]+$/u, "give the file's name on the printer, without a path."),
  modelSha256: Digest,
  sha256: Digest,
  taskId: TaskId,
  layers: z.number().int().min(1).max(100_000),
  exposureS: z.number().positive().max(600),
  layerHeightMm: figure(1),
  bottomExposureS: figure(600),
  bottomLayers: z.number().int().min(0).max(1_000).optional(),
  printSeconds: figure(10_000_000),
  volumeMl: figure(100_000),
});
const TaskSchema = z.strictObject({ taskId: TaskId });
export const PrintGoodSchema = z.strictObject({
  taskId: TaskId,
  cameOutRight: z.literal(true, "true, once an admin has seen the print and it came out right. If it did not, record it as failed."),
});
export const PrintNoteSchema = z.strictObject({
  taskId: TaskId,
  outcome: z.enum(["failed", "cancelled"], "say failed or cancelled."),
  reason: z.string("say in a few words why it failed or was cancelled.").trim()
    .min(3, "say in a few words why it failed or was cancelled.").max(200, "keep it to 200 characters."),
});

function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw problem(400, `${issue?.path.join(".") || "body"}: ${issue?.message ?? "not valid."}`);
}

function assertAdmin(actor: Actor): void {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
}

type What = "job" | "seen" | "finished" | "done" | "note";

/** Runs it, and puts a refusal on the audit log on its way out. */
async function audited<T>(actor: Actor, storyId: number, what: What, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refusal) throw await refused(actor, storyRef(storyId), what, 409, error.message);
    if (isTaken(error)) throw await refused(actor, storyRef(storyId), what, 409, "Somebody else did that at the same moment. Look again.");
    if (error instanceof StoryProblem && error.status !== 404) throw await refused(actor, storyRef(storyId), what, error.status, error.message);
    throw error;
  }
}

type Ticket = { status: StoryStatus; flagged: boolean; storageKey: string; title: string; uploaderId: string };

/** Holds the ticket's row, as the command to start does, until the transaction ends. */
async function held(tx: Prisma.TransactionClient, storyId: number): Promise<Ticket> {
  await tx.$queryRaw`SELECT "id" FROM "story" WHERE "id" = ${storyId} FOR UPDATE`;
  const story = await tx.story.findUnique({
    where: { id: storyId }, select: { status: true, flagged: true, storageKey: true, title: true, uploaderId: true },
  });
  if (!story) throw problem(404, "That ticket no longer exists.");
  return story;
}

/**
 * What a print from outside needs of its ticket. `Printing` as well as
 * `Accepted`: the one before it may have failed, or somebody moved the ticket
 * by hand.
 */
function assertTakesPrint(storyId: number, story: Pick<Ticket, "status" | "flagged">): void {
  if (story.status !== "Accepted" && story.status !== "Printing") {
    throw new Refusal(`${storyRef(storyId)} is ${story.status.toLowerCase()}. A print goes with an accepted request.`);
  }
  if (story.flagged) throw new Refusal("The model is flagged. Clear the flag first.");
}

/** A print of this ticket that has not ended, as far as anybody has said. */
async function assertNonePrinting(tx: Prisma.TransactionClient, storyId: number, status: StoryStatus): Promise<void> {
  if (await tx.printStart.count({ where: { storyId, state: { in: [...START_UNDER_WAY] } } })) {
    throw new Refusal("This ticket’s print is being started from here.");
  }
  const open = await tx.printJob.count({ where: { storyId, state: "printing" } }) ||
    (status === "Printing" && await tx.printStart.count({ where: { storyId, state: "printing", job: null } }));
  if (open) throw new Refusal("This ticket has a print that is still printing, as far as anybody has said. Say how it ended first.");
}

/**
 * Lets go of a record that nothing came of, so that its task can be attached
 * again: one that another print replaced, or that was given a wrong figure or
 * put on the wrong ticket. Returns the other ticket it was on, if it was.
 *
 * Never one that the printer was seen printing: that print happened, and stays
 * where it was counted. Nor one still attached to a ticket that somebody moved
 * on by hand, because it may have been for this very print.
 */
async function letGo(tx: Prisma.TransactionClient, job: PrintJob, storyId: number): Promise<number | null> {
  const elsewhere = job.storyId === storyId ? null : job.storyId;
  if (job.state !== "attached" && job.state !== "replaced") throw new Refusal("That task is already attached, as another print.");
  if (elsewhere !== null && job.state === "attached") {
    const { status } = await tx.story.findUniqueOrThrow({ where: { id: elsewhere }, select: { status: true } });
    if (status === "Printing" || status === "Delivery") {
      throw new Refusal(`That task is attached to ${storyRef(elsewhere)}, which is ${status.toLowerCase()}, perhaps with this print.`);
    }
  }
  await tx.printJob.delete({ where: { id: job.id } });
  // It was never that ticket's print, so its replay is not theirs to see.
  if (elsewhere !== null) await tx.printReplayTicket.deleteMany({ where: { storyId: elsewhere, replay: { taskId: job.taskId } } });
  return elsewhere;
}

/** Whether two records say the same of a print. One that was not given is a difference too. */
const sameFigures = (was: JobAbout, now: JobAbout) =>
  ([...new Set([...Object.keys(was), ...Object.keys(now)])] as (keyof JobAbout)[]).every((key) => (was[key] ?? null) === (now[key] ?? null));

/**
 * A print that was sent to the printer from outside the site. Only a record:
 * the ticket does not move, and the printer is not asked.
 */
export async function attachPrintJob(actor: Actor, storyId: number, body: unknown) {
  assertAdmin(actor);
  const { taskId, filename, modelSha256, sha256, ...about } = parsed(PrintJobSchema, body);
  return audited(actor, storyId, "job", async () => {
    const { storageKey } = await storyOr404(storyId);
    if ((await modelDigest(storageKey)) !== modelSha256) {
      throw new Refusal("That was sliced from another model than the one on this ticket. Slice the ticket’s own file.");
    }
    const audit = await auditRow({ action: "print.attached", actor, subject: storyRef(storyId), detail: { filename, taskId, modelSha256, sha256, ...about } });
    const on = await db.printJob.findUnique({ where: { taskId }, select: { storyId: true } });
    const job = await db.$transaction(async (tx) => {
      // The ticket it may be taken from as well, so that neither moves meanwhile.
      // In one order, so that two of these never wait for each other.
      const tickets = [storyId, on?.storyId ?? storyId];
      await tx.$queryRaw`SELECT "id" FROM "story" WHERE "id" = ANY(${tickets}) ORDER BY "id" FOR UPDATE`;
      const story = await held(tx, storyId);
      const same = await tx.printJob.findUnique({ where: { taskId } });
      if (same && !tickets.includes(same.storyId)) throw new Refusal("Somebody else did that at the same moment. Look again.");
      if (same) {
        if (same.storyId === storyId && same.state !== "replaced" && same.filename === filename && same.sha256 === sha256 &&
          same.modelSha256 === modelSha256 && sameFigures(same.about as JobAbout, about)) return same;
      }
      if (await tx.printStart.count({ where: { taskId } })) throw new Refusal("That print was started from here, and is on its ticket already.");
      if (story.storageKey !== storageKey) throw new Refusal("The ticket was changed meanwhile. Look again.");
      assertTakesPrint(storyId, story);
      await assertNonePrinting(tx, storyId, story.status);
      const from = same ? await letGo(tx, same, storyId) : null;
      await tx.printJob.updateMany({ where: { storyId, state: "attached" }, data: { state: "replaced", endedAt: new Date() } });
      await tx.auditEvent.create({ data: from === null ? audit : withDetail(audit, { takenFrom: storyRef(from) }) });
      return tx.printJob.create({ data: {
        storyId, taskId, filename, modelSha256, sha256, about, byId: actor.id, byName: signature(actor),
      } });
    });
    return jobResource(job);
  });
}

/** Asks the printer about one print: how it is now, and what it keeps of that one. */
const ask = (taskId: string) => converse(async (session) => {
  const reading = await read(session);
  const task = reading.history.includes(taskId) ? (await session.tasks([taskId])).get(taskId) ?? null : null;
  return { reading, task };
});

/** Pausing, paused, stopping, stopped, complete, checking a file, or nothing at all. */
const NOT_PRINTING = [0, 5, 6, 7, 8, 9, 10];

type Ours = { taskId: string; filename: string; layers: number };

/** Why the printer is not printing this now, or null when it is. */
function notPrintingIt({ status: { machine, print } }: Reading, ours: Ours): string | null {
  if (!machine.includes(1)) return "The printer is not printing.";
  if (print.taskId !== ours.taskId || baseName(print.filename) !== ours.filename) return "The printer is printing something else.";
  if (print.error !== 0) return `The printer reports an error (${print.error}).`;
  if (NOT_PRINTING.includes(print.status)) return `The printer has it, but is not printing it at this moment (print state ${print.status}).`;
  if (print.layers !== null && print.layers > 0 && print.layers !== ours.layers) {
    return `The printer’s file has ${print.layers} layers, and the one that was attached ${ours.layers}.`;
  }
  return null;
}

/** Whether, going by its list, it has printed this and nothing else since `was`. */
const onlyThisSince = (was: Mark, now: Reading, taskId: string) =>
  now.attributes.printerId === was.printerId && was.taskId !== taskId && !was.history.includes(taskId) &&
  now.history.every((id) => id === taskId || was.history.includes(id));

const NOT_FIRST = "This is not the first print since the plate was confirmed clear, so that does not count for it.";

/**
 * The ticket is Printing, because the printer says so. What a start from the
 * site stands on this needs too: the plate confirmed clear, by a confirmation
 * that is live, given before this print, and spent by it.
 */
export async function markPrinting(actor: Actor, storyId: number, body: unknown) {
  assertAdmin(actor);
  const { taskId } = parsed(TaskSchema, body);
  return audited(actor, storyId, "seen", async () => {
    const { storageKey } = await storyOr404(storyId);
    const job = await db.printJob.findFirst({ where: { storyId, taskId } });
    if (!job) throw new Refusal("No such print is attached to this ticket.");
    // Said before, and the answer was lost.
    if (job.state === "printing" || job.state === "finished") return { job: jobResource(job), moved: null };
    if (job.state !== "attached") throw new Refusal(`That print is ${job.state}.`);
    if ((await modelDigest(storageKey)) !== job.modelSha256) throw new Refusal("The model has changed since this was sliced.");
    const confirmed = await latestConfirmation();
    const none = confirmationProblem(confirmed);
    if (none) throw new Refusal(none);

    const ours = { taskId, filename: job.filename, layers: (job.about as JobAbout).layers };
    const { reading, no, since } = await converse(async (session) => {
      const reading = await read(session);
      const no = notPrintingIt(reading, ours) ?? (onlyThisSince(markOfConfirmation(confirmed!), reading, taskId) ? null : NOT_FIRST);
      return { reading, no, since: no ? null : await lookProblem(session, reading, confirmed!, taskId) };
    });
    if (since) throw new Refusal(since);
    if (no) {
      // A pause of this very print does not use the confirmation up.
      if (reading.status.print.taskId !== taskId) await cancelIfPrinted(reading);
      throw new Refusal(no);
    }

    const detail = { filename: job.filename, taskId };
    const audit = await auditRow({ action: "print.seen", actor, subject: storyRef(storyId), detail });
    const moving = await auditRow({ action: "story.status_changed", actor, subject: storyRef(storyId) });
    const { seen, moved } = await db.$transaction(async (tx) => {
      const story = await held(tx, storyId);
      if (story.storageKey !== storageKey) throw new Refusal("The ticket was changed meanwhile. Look again.");
      const now = new Date();
      // Two at once take turns at the ticket's row, and the second is done.
      const current = await tx.printJob.findUnique({ where: { id: job.id } });
      if (!current) throw new Refusal("That print was attached anew meanwhile. Look again.");
      if (current.state === "printing") return { seen: current, moved: null };
      assertTakesPrint(storyId, story);
      await assertNonePrinting(tx, storyId, story.status);
      if (!(await isAdmin(tx, actor.id))) throw new Refusal("Whoever asked for this may no longer do so.");
      const confirmation = await tx.printerConfirmation.findFirst({ where: live });
      if (!confirmation) throw new Refusal(confirmationProblem(await tx.printerConfirmation.findFirst({ orderBy: { createdAt: "desc" } }))!);
      if (!(await isAdmin(tx, confirmation.byId))) throw new Refusal("Whoever confirmed the plate may no longer do so.");
      if (!onlyThisSince(markOfConfirmation(confirmation), reading, taskId)) {
        throw new Refusal(NOT_FIRST);
      }
      const spent = await tx.printerConfirmation.updateMany({
        where: { id: confirmation.id, ...live, expiresAt: { gt: now } }, data: { spentAt: now },
      });
      if (spent.count === 0) throw new Refusal(confirmationProblem({ ...confirmation, expiresAt: now })!);
      const { count } = await tx.printJob.updateMany({
        where: { id: job.id, state: "attached" },
        data: { state: "printing", printingAt: now, confirmationId: confirmation.id, printerId: confirmation.printerId },
      });
      if (count === 0) throw new Refusal("Another print took its place meanwhile.");
      await tx.auditEvent.create({ data: withDetail(audit, {
        confirmedBy: confirmation.byName, confirmedAt: confirmation.createdAt.toISOString(),
      }) });
      const seen = await tx.printJob.findUniqueOrThrow({ where: { id: job.id } });
      return { seen, moved: await move(tx, actor, storyId, story, "Printing", moving) };
    });
    if (moved) await say(actor, storyId, moved, "Printing");
    return { job: jobResource(seen), moved: moved && { from: moved.from, to: moved.to } };
  });
}

const withDetail = (row: Awaited<ReturnType<typeof auditRow>>, detail: Record<string, unknown>) =>
  ({ ...row, detail: { ...(row.detail as object | undefined), ...detail } as Prisma.InputJsonObject });

type Moved = { from: StoryStatus; to: StoryStatus; title: string; uploaderId: string };

/** One step along the flow and by its rules, with its row in the trail. Null when it is there already. */
async function move(
  tx: Prisma.TransactionClient, actor: Actor, storyId: number, story: Ticket, to: StoryStatus,
  row: Awaited<ReturnType<typeof auditRow>>, detail: Record<string, unknown> = {},
): Promise<Moved | null> {
  const from = story.status;
  if (from === to) return null;
  assertTransition(actor, from, to);
  await tx.auditEvent.create({ data: withDetail(row, { from, to, title: story.title, ...detail }) });
  await tx.story.update({ where: { id: storyId }, data: { status: to } });
  return { from, to, title: story.title, uploaderId: story.uploaderId };
}

async function say(actor: Actor, storyId: number, { title, uploaderId }: Moved, status: "Accepted" | "Printing" | "Delivery" | "Done"): Promise<void> {
  await notify({
    recipientId: uploaderId, actorId: actor.id, storyId,
    message: status === "Delivery" ? { key: "printFinished", values: { title } }
      : status === "Accepted" ? { key: "printReturned", values: { title } }
      : { key: "storyMoved", values: { actor: actor.name.trim().split(/\s+/)[0] ?? actor.name, title, status } },
  });
}

/** The ticket's print under that task, whichever way it was started. */
async function printOf(tx: Prisma.TransactionClient, storyId: number, taskId: string) {
  const job = await tx.printJob.findFirst({ where: { storyId, taskId, state: { not: "replaced" } } });
  if (job) return { job, start: null, filename: job.filename, layers: (job.about as JobAbout).layers, printerId: job.printerId };
  const start = await tx.printStart.findFirst({ where: { storyId, taskId, state: "printing" }, include: { slicedFile: true } });
  if (!start) throw new Refusal("There is no such print on this ticket.");
  const { sha256, about } = start.slicedFile;
  return {
    job: null, start, filename: printerFileName(storyId, sha256!), layers: (about as SlicedAbout).layers,
    printerId: (start.before as Mark | null)?.printerId ?? null,
  };
}

/** Writes how it ended. A start from the site gets its record here. */
async function endPrint(
  tx: Prisma.TransactionClient, { job, start, filename }: Awaited<ReturnType<typeof printOf>>,
  data: Pick<PrintJob, "state"> & Partial<Pick<PrintJob, "lastLayer" | "note">>,
): Promise<PrintJob> {
  const ended = { ...data, endedAt: new Date() };
  if (job) return tx.printJob.update({ where: { id: job.id }, data: ended });
  const { slicedFile: { modelSha256, sha256, about }, ...from } = start!;
  const { layers, layerHeightMm, exposureS, bottomExposureS, bottomLayers, printSeconds, volumeMl } = about as SlicedAbout;
  // One attached by mistake at the very moment that the start got its print.
  await tx.printJob.deleteMany({ where: { taskId: from.taskId!, state: { in: ["attached", "replaced"] } } });
  return tx.printJob.create({ data: {
    storyId: from.storyId, taskId: from.taskId!, filename, modelSha256, sha256: sha256!,
    about: { layers, layerHeightMm, exposureS, bottomExposureS, bottomLayers, printSeconds, volumeMl },
    byId: from.byId, byName: from.byName, startId: from.id, printingAt: from.endedAt, ...ended,
  } });
}

/**
 * The last layer it reached, if the printer says that this print completed at
 * its last one. Otherwise a refusal, with what it does say.
 *
 * It says so in two places: how it is now, until something else is printed, and
 * the record it keeps of the task. One is enough, and either of them saying
 * something else is a no.
 */
function lastLayer(reading: Reading, task: Task | null, ours: Ours): number {
  const { machine, print } = reading.status;
  const stopped = "The printer says that it did not complete it. Look at it, and record it as failed or cancelled.";
  const current = print.taskId === ours.taskId;
  if (current && baseName(print.filename) !== ours.filename) throw new Refusal("The printer has another file under that task.");
  if (task && task.name !== ours.filename) throw new Refusal("The printer has another file under that task.");
  if (current && machine.includes(1)) {
    throw new Refusal(`The printer is still at it${print.layer === null ? "" : ` (layer ${print.layer} of ${ours.layers})`}.`);
  }
  if ((current && (print.status === 7 || print.status === 8 || print.error !== 0)) || task?.status === 2 || task?.status === 3) {
    throw new Refusal(stopped);
  }
  const short = (layer: number) => new Refusal(`The printer says that it ended at layer ${layer} of ${ours.layers}. Look at it, and record it as failed or cancelled.`);
  const said: number[] = [];
  if (current && print.status === 9 && print.layer !== null) said.push(print.layer);
  if (task?.status === 1 && task.layer !== null) said.push(task.layer);
  for (const layer of said) if (layer < ours.layers) throw short(layer);
  if (said.length === 0) {
    throw new Refusal(!current && !task
      ? "The printer is reporting another print, and keeps no record of this one."
      : "The printer does not say that it completed this print at its last layer.");
  }
  return Math.min(...said);
}

/** Delivery, because the printer says that it finished. No further: see the top. */
export async function finishPrint(actor: Actor, storyId: number, body: unknown) {
  assertAdmin(actor);
  const { taskId } = parsed(TaskSchema, body);
  return audited(actor, storyId, "finished", async () => {
    const { status } = await storyOr404(storyId);
    const print = await printOf(db, storyId, taskId);
    // Said before, and the answer was lost.
    if (print.job?.state === "finished") return { job: jobResource(print.job), moved: null };
    assertCanEnd(storyId, status, print);

    const { reading, task } = await ask(taskId);
    await cancelIfPrinted(reading);
    if (reading.attributes.printerId !== print.printerId) throw new Refusal("Another printer answers than the one it was started on.");
    const layer = lastLayer(reading, task, { taskId, filename: print.filename, layers: print.layers });

    const evidence = { filename: print.filename, taskId, lastLayer: layer, layers: print.layers };
    const audit = await auditRow({ action: "print.finished", actor, subject: storyRef(storyId), detail: evidence });
    const moving = await auditRow({ action: "story.status_changed", actor, subject: storyRef(storyId) });
    const { ended, moved } = await db.$transaction(async (tx) => {
      const story = await held(tx, storyId);
      const now = await printOf(tx, storyId, taskId);
      if (now.job?.state === "finished") return { ended: now.job, moved: null };
      assertCanEnd(storyId, story.status, now);
      if (!(await isAdmin(tx, actor.id))) throw new Refusal("Whoever asked for this may no longer do so.");
      const ended = await endPrint(tx, now, { state: "finished", lastLayer: layer });
      await tx.auditEvent.create({ data: audit });
      return { ended, moved: await move(tx, actor, storyId, story, "Delivery", moving, { reason: "The printer reported its last layer. Nobody has said how it came out." }) };
    });
    if (moved) {
      await sweepSliced().catch((error) => console.error("[sliced] not swept", error));
      await say(actor, storyId, moved, "Delivery");
    }
    return { job: jobResource(ended), moved: moved && { from: moved.from, to: moved.to } };
  });
}

/**
 * Done, because somebody saw the print and says that it came out right. The
 * printer is not asked again: it said what it can when the ticket went to
 * Delivery, and that is not this.
 */
export async function printCameOut(actor: Actor, storyId: number, body: unknown) {
  assertAdmin(actor);
  const { taskId } = parsed(PrintGoodSchema, body);
  return audited(actor, storyId, "done", async () => {
    await storyOr404(storyId);
    const audit = await auditRow({ action: "print.good", actor, subject: storyRef(storyId), detail: { taskId } });
    const moving = await auditRow({ action: "story.status_changed", actor, subject: storyRef(storyId) });
    const { job, moved } = await db.$transaction(async (tx) => {
      const story = await held(tx, storyId);
      const { job } = await printOf(tx, storyId, taskId);
      if (job?.state !== "finished") {
        throw new Refusal(!job || job.state === "printing" ? "The printer has not said yet that it finished this print. Ask for that first."
          : `That print is ${job.state}.`);
      }
      // Said before, and the answer was lost.
      if (story.status === "Done") return { job, moved: null };
      if (story.status !== "Delivery") throw new Refusal(`${storyRef(storyId)} is ${story.status.toLowerCase()}, not waiting to be collected.`);
      if (!(await isAdmin(tx, actor.id))) throw new Refusal("Whoever asked for this may no longer do so.");
      await tx.auditEvent.create({ data: audit });
      return { job, moved: await move(tx, actor, storyId, story, "Done", moving) };
    });
    if (moved) await say(actor, storyId, moved, "Done");
    return { job: jobResource(job), moved: moved && { from: moved.from, to: moved.to } };
  });
}

type Print = Awaited<ReturnType<typeof printOf>>;

/** In Delivery as well: the printer took it there, or somebody by hand, before anybody saw that it had failed. */
function assertCanFail(storyId: number, status: StoryStatus, print: Print): void {
  if (status !== "Delivery") assertPrinting(storyId, status);
  if (print.job?.state !== "finished") assertOpen(print);
}

function assertCanEnd(storyId: number, status: StoryStatus, print: Print): void {
  assertPrinting(storyId, status);
  assertOpen(print);
}

function assertPrinting(storyId: number, status: StoryStatus): void {
  if (status !== "Printing") throw new Refusal(`${storyRef(storyId)} is ${status.toLowerCase()}, not printing.`);
}

/** The printer reported it printing, and nobody has said how it ended. */
function assertOpen({ job }: Print): void {
  if (job && job.state !== "printing") {
    throw new Refusal(job.state === "attached" ? "The printer has not been seen printing it yet." : `That print is ${job.state}.`);
  }
}

/**
 * Why this print is not over yet, going by the printer, or null. A paused one is
 * not: prints are paused to photograph the plate, and go on afterwards. One that
 * is stopping, or that the printer has halted with an error, will not.
 */
function stillOn({ machine, print }: Status, taskId: string): string | null {
  if (print.taskId !== taskId) return null;
  if (print.status === 5 || print.status === 6) return "The printer has it paused, and it may go on. Stop it at the printer first.";
  if (machine.includes(1) && print.error === 0 && ![7, 8, 9].includes(print.status)) {
    return "The printer is printing it right now. Stop it at the printer first.";
  }
  return null;
}

/**
 * Somebody says that a print failed, or was cancelled at the printer. Also when
 * the printer had called it complete, as long as the ticket is not Done. The
 * printer is not told anything. The ticket goes back to Accepted, where the next
 * try begins, with a look at the plate of its own: the one this print was
 * started on is spent.
 */
export async function notePrintEnded(actor: Actor, storyId: number, body: unknown) {
  assertAdmin(actor);
  const { taskId, outcome, reason } = parsed(PrintNoteSchema, body);
  return audited(actor, storyId, "note", async () => {
    const { status } = await storyOr404(storyId);
    const print = await printOf(db, storyId, taskId);
    // Said before, and the answer was lost.
    const same = ({ job }: typeof print) => (job?.state === outcome && job.note === reason ? { job: jobResource(job), moved: null } : null);
    const before = same(print);
    if (before) return before;
    assertCanFail(storyId, status, print);

    // Asked only so that one which is not over is not written off. A printer
    // that is off does not stand in the way of saying so. Its state comes first
    // and counts by itself: one that keeps the rest back is not off.
    const on = await converse(async (session) => {
      const status = await session.status();
      return { status, reading: await read(session).catch(() => null) };
    }).then(
      async ({ status, reading }) => {
        if (reading) await cancelIfPrinted(reading);
        return stillOn(status, taskId) ?? (reading && stillOn(reading.status, taskId));
      },
      (error) => {
        if (error instanceof Refusal) return null;
        throw error;
      },
    );
    if (on) throw new Refusal(on);

    const audit = await auditRow({ action: `print.${outcome}`, actor, subject: storyRef(storyId), detail: { reason, filename: print.filename, taskId } });
    const returning = await auditRow({ action: "story.returned", actor, subject: storyRef(storyId), detail: { outcome, reason, taskId } });
    const { answer, moved } = await db.$transaction(async (tx) => {
      const story = await held(tx, storyId);
      const now = await printOf(tx, storyId, taskId);
      const already = same(now);
      if (already) return { answer: already, moved: null };
      assertCanFail(storyId, story.status, now);
      if (!(await isAdmin(tx, actor.id))) throw new Refusal("Whoever asked for this may no longer do so.");
      assertPrintReturn(actor, story.status);
      const ended = await endPrint(tx, now, { state: outcome, note: reason });
      await tx.auditEvent.create({ data: audit });
      const moved: Moved = { from: story.status, to: "Accepted", title: story.title, uploaderId: story.uploaderId };
      await tx.auditEvent.create({ data: withDetail(returning, { from: moved.from, to: moved.to, title: moved.title }) });
      await tx.story.update({ where: { id: storyId }, data: { status: moved.to } });
      return { answer: { job: jobResource(ended), moved: { from: moved.from, to: moved.to } }, moved };
    });
    if (moved) await say(actor, storyId, moved, "Accepted");
    return answer;
  });
}
