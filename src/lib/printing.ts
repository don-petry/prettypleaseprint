import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma, type PrintStart, type PrintJob, type PrintJobTicket, type PrintStartState, type PrinterConfirmation, type SlicedFile } from "@prisma/client";

import { auditRow, record } from "@/lib/audit";
import { notify } from "@/lib/authz";
import { db } from "@/lib/db";
import type { SlicedAbout } from "@/lib/goo";
import { printerAddress, resolvePrinter } from "@/lib/printer-address";
import { OPERATOR_TOKEN_NAME, START_UNDER_WAY, signature, storyRef, type Actor } from "@/lib/scope";
import {
  PieceRefused, PrinterSession, SdcpError, baseName, piecesOf, sendPiece, transferAgent,
  type Attributes, type Status,
} from "@/lib/sdcp";
import { assertPrinterConfigured, currentSliced, modelDigest, printerFileName } from "@/lib/sliced";
import { openStored } from "@/lib/storage";
import { StoryProblem } from "@/lib/stories";

/**
 * Starting a sliced file on the printer, from a ticket.
 *
 * An idle printer is not a clear one: it is idle with the last print still
 * hanging from the plate, and starting then can break the screen. No sensor
 * says otherwise, so a person has to have looked. Everything here follows:
 *
 *  1. **Every condition is checked here, against the printer and the database,
 *     just before the one command goes out.** What the page showed counts for
 *     nothing. Whatever cannot be read, or is not known, is a no.
 *  2. **A confirmation is spent once and one start is under way at a time.**
 *     Both are unique indexes in the database, so they hold with two people
 *     pressing at once, and with two copies of the app.
 *  3. **The command goes out once.** The row says `commanding`, in the same
 *     transaction that spends the confirmation, before anything is sent. If the
 *     answer is lost, nothing sends it again. The printer is asked how it is
 *     until that settles the matter, or a person closes it.
 *
 * What cannot be known: SDCP does not report whether the plate is empty, and
 * tells nothing of what happened while nobody was connected. Three things it
 * keeps are compared with how they were when the confirmation was given: its
 * list of prints, the id of the last one, and how many layers its release film
 * has lifted. A print changes all three on the printers whose traffic is on
 * record. An exposure test, a tank cleaning or a hand in the way changes none.
 * So a confirmation is also short-lived.
 */

/** How long somebody's look at the printer is good for. */
export const CONFIRMATION_MINUTES = 30;

/** With no sign of life for this long, the process doing the work is gone. */
const HEARTBEAT_MS = 3 * 60_000;
/** For the printer to check a file it was sent, which it does before it is idle. */
const SETTLE_MS = 5 * 60_000;
/** For it to report printing, after it was told to. */
const REPORT_MS = 120_000;
const POLL_MS = 2_000;
/** Between two looks at a printer whose start was not answered. */
const LOOK_AGAIN_MS = 10_000;
/**
 * How long it must look as if nothing came of a start before that is believed.
 * Longer than the two minutes at most between a network's own attempts to
 * deliver what was already sent.
 */
const QUIET_MS = 150_000;

const problem = (status: number, message: string) => new StoryProblem(status, message);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const PRINTER_SILENT = "The printer did not answer, or not in a way this app understands.";

/** What a print is made of, as whoever attached it says. */
export type JobAbout = { layers: number } & Partial<Record<"layerHeightMm" | "exposureS" | "bottomExposureS" | "bottomLayers" | "printSeconds" | "volumeMl", number | null>>;

/** A reason not to start, in words for the ticket. Thrown inside a start. */
export class Refusal extends Error {}
/** Somebody called the start off, or it was given up as dead. */
class CalledOff extends Error {}

// ---------------------------------------------------------------------------
// Reading the printer
// ---------------------------------------------------------------------------

export type Reading = { attributes: Attributes; status: Status; history: string[] };
/** What a confirmation, and a start, remember of the printer. */
export type Mark = { printerId: string; history: string[]; taskId: string; film: number | null };

const markOf = (r: Reading): Mark => ({
  printerId: r.attributes.printerId, history: r.history, taskId: r.status.print.taskId, film: r.status.film,
});
export const markOfConfirmation = (c: PrinterConfirmation): Mark => ({
  printerId: c.printerId, history: c.history as string[], taskId: c.taskId, film: c.film,
});

async function open(): Promise<PrinterSession> {
  const address = printerAddress();
  if (address === null) throw new Error("no printer is configured");
  return PrinterSession.open(await resolvePrinter(address));
}

/** The status last, so that it is the freshest of them. */
export async function read(session: PrinterSession): Promise<Reading> {
  const attributes = await session.attributes();
  const history = await session.history();
  return { attributes, history, status: await session.status() };
}

/** One short conversation. Any failure to have it is `PRINTER_SILENT`. */
export async function converse<T>(use: (session: PrinterSession) => Promise<T>): Promise<T> {
  let session: PrinterSession | null = null;
  try {
    session = await open();
    return await use(session);
  } catch (error) {
    if (error instanceof Refusal || error instanceof StoryProblem) throw error;
    // The address may be in this one, and the log is the server's own.
    console.error("[printer]", error);
    throw new Refusal(PRINTER_SILENT);
  } finally {
    session?.close();
  }
}

/** What a print can be doing when none is: never one, stopped, complete. */
const AT_REST = [0, 8, 9];

/**
 * Why a printer in this state must not be started or vouched for, or null.
 * A code that is not known here is a reason, and is named so it can be looked
 * up: real printers report some that the published list does not have.
 */
function notReady({ machine, print }: Status): string | null {
  if (machine.includes(1)) {
    return print.status === 5 || print.status === 6 ? "The printer has a paused print." : "The printer is printing.";
  }
  if (machine.includes(2)) return "The printer is receiving a file.";
  if (machine.some((s) => s !== 0)) return `The printer is busy (state ${machine.join(", ")}).`;
  if (print.error !== 0) return `The printer reports an error (${print.error}). Clear it at the printer.`;
  if (print.status === 5 || print.status === 6) return "The printer has a paused print.";
  if (!AT_REST.includes(print.status)) return `The printer is not at rest (print state ${print.status}).`;
  return null;
}

/** What about the printer itself stands in the way of any start from here. */
function unsuitable({ protocol, capabilities, fileTypes, faults }: Attributes): string | null {
  if (!/^V3\./i.test(protocol)) return "The printer does not speak the protocol this needs (SDCP V3).";
  if (!capabilities.includes("FILE_TRANSFER") || !capabilities.includes("PRINT_CONTROL")) {
    return "The printer does not let itself be sent files and started over the network.";
  }
  if (!fileTypes.includes("GOO")) return "The printer does not take .goo files.";
  if (faults.length > 0) return `The printer reports a problem with: ${faults.join(", ")}.`;
  return null;
}

/** Whether the printer has printed since `was`, as far as it tells. */
function printedSince(was: Mark, now: Reading): boolean {
  const is = markOf(now);
  return is.printerId !== was.printerId || is.taskId !== was.taskId || is.film !== was.film ||
    now.status.machine.includes(1) ||
    is.history.length !== was.history.length || is.history.some((id) => !was.history.includes(id));
}

// ---------------------------------------------------------------------------
// "Plate clear, printer ready"
// ---------------------------------------------------------------------------

export const live = { spentAt: null, cancelledAt: null } as const;

/** The newest confirmation, whatever became of it. */
export const latestConfirmation = () => db.printerConfirmation.findFirst({ orderBy: { createdAt: "desc" } });

/** Why this confirmation does not count, or null when it does. */
export function confirmationProblem(c: PrinterConfirmation | null): string | null {
  if (!c) return "Nobody has confirmed that the plate is clear.";
  if (c.spentAt) return "The last confirmation was used for a start. Look at the printer and confirm again.";
  if (c.cancelledAt) return `${c.cancelReason ?? "The last confirmation no longer counts."} Look at the printer and confirm again.`;
  if (c.expiresAt <= new Date()) {
    return `The last confirmation is more than ${CONFIRMATION_MINUTES} minutes old. Look at the printer and confirm again.`;
  }
  return null;
}

const PRINTED_SINCE = "The printer has printed, or was changed, since the plate was confirmed clear.";

/** Every reading is held against the live confirmation, whatever it was taken for. */
export async function cancelIfPrinted(reading: Reading): Promise<void> {
  const confirmation = await db.printerConfirmation.findFirst({ where: live });
  if (confirmation && printedSince(markOfConfirmation(confirmation), reading)) await cancel(confirmation, PRINTED_SINCE);
}

async function cancel(confirmation: PrinterConfirmation, reason: string): Promise<void> {
  const { count } = await db.printerConfirmation.updateMany({
    where: { id: confirmation.id, ...live }, data: { cancelledAt: new Date(), cancelReason: reason },
  });
  if (count) {
    await record({
      action: "printer.confirmation_cancelled",
      subject: "printer",
      detail: { reason, confirmedBy: confirmation.byName, confirmedAt: confirmation.createdAt.toISOString() },
    });
  }
}

/** How long ago somebody may have looked, when a tool passes their word on. */
const TOLD_MS = 5 * 60_000;
/**
 * A print that began this shortly before the look counts as after it. Three
 * clocks are compared: the printer's, ours, and that of the machine the tool is
 * on. A print over within two minutes of its beginning is rare, and costs
 * another look.
 */
const TOO_CLOSE_S = 120;
/**
 * A long list is asked about in parts. All of it, because which end is the newest
 * is not in the text. One longer than the most is not asked about, and refused.
 */
const ASKED_AT_ONCE = 40;
const MOST_ASKED = 400;

/**
 * Whether the printer began a print after somebody looked at it, when their look
 * is from minutes ago. A reason not to count it, or null.
 *
 * `cancelIfPrinted` cannot tell. It compares with how the printer was when the
 * confirmation came in, and a print that was started and stopped at the printer
 * between the look and that is in there already. So the printer is asked when
 * each print began. What it lists is dated by its own clock, which may be hours
 * off, so the look is put into that clock first, by what time the printer had a
 * moment ago. If any of it cannot be read, or makes no sense, the look does not
 * count. A clock that was set right in between cannot always be noticed.
 *
 * What was on its list well before the look, going by an earlier confirmation,
 * needs no question.
 */
async function printedAfter(session: PrinterSession, reading: Reading, looked: Date, but?: string): Promise<string | null> {
  const earlier = await db.printerConfirmation.findFirst({
    where: { printerId: reading.attributes.printerId, createdAt: { lt: new Date(looked.getTime() - TOO_CLOSE_S * 1000) } },
    orderBy: { createdAt: "desc" },
  });
  const known = earlier ? markOfConfirmation(earlier) : null;
  if (known?.history.length && reading.history.length === 0) return UNDATED;
  const ids = [...new Set([...reading.history, reading.status.print.taskId])]
    .filter((id) => id !== "" && id !== but && id !== known?.taskId && !known?.history.includes(id));
  if (ids.length === 0) return null;
  if (ids.length > MOST_ASKED) return UNDATED;
  const began: (number | null)[] = [];
  for (let i = 0; i < ids.length; i += ASKED_AT_ONCE) {
    const asked = ids.slice(i, i + ASKED_AT_ONCE);
    const tasks = await session.tasks(asked);
    began.push(...asked.map((id) => tasks.get(id)?.began ?? null));
  }
  const { clock } = session;
  if (!clock) return UNDATED;
  const then = looked.getTime() / 1000 - clock.ours + clock.theirs;
  if (began.some((at) => at !== null && at <= clock.theirs + 5 && at > then - TOO_CLOSE_S)) return STARTED_SINCE;
  return began.some((at) => at === null || at > clock.theirs + 5) ? UNDATED : null;
}

const STARTED_SINCE = "The printer has been started since they looked, or just before. Look at the plate again.";
const UNDATED = "The printer does not say clearly when its last prints began, so it cannot be told whether they looked after those. " +
  "Look at the plate, and confirm on the ticket’s page.";

/**
 * The same for a confirmation that is about to be used. For one from the button
 * there is nothing to ask: its look counts from when it came in.
 */
export async function lookProblem(session: PrinterSession, reading: Reading, c: PrinterConfirmation, but?: string): Promise<string | null> {
  const looked = new Date(c.expiresAt.getTime() - CONFIRMATION_MINUTES * 60_000);
  const no = looked < c.createdAt ? await printedAfter(session, reading, looked, but) : null;
  if (no === STARTED_SINCE) await cancel(c, PRINTED_SINCE);
  return no;
}

/**
 * When they looked at the printer. Now, for somebody pressing the button. A
 * tool says it after them, so it has to give the time, and that has to be
 * minutes ago at most: its next run must not repeat what was said for the last.
 */
function lookedAt(actor: Actor, raw: unknown, now: Date): Date | string {
  if (!actor.via) return now;
  const at = typeof raw === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(raw) ? new Date(raw) : null;
  if (!at || Number.isNaN(at.getTime())) return "confirmedAt: say when they looked at the printer, with the time zone: 2026-01-31T09:30:00Z.";
  if (at.getTime() > now.getTime() + 60_000) return "confirmedAt is in the future.";
  if (at.getTime() < now.getTime() - TOLD_MS) return `confirmedAt is more than ${TOLD_MS / 60_000} minutes ago. Look at the printer again.`;
  return at < now ? at : now;
}

const READY_CHECKS = ["plateEmpty", "resinReady", "tankReady"] as const;

/** Audits the refusal and gives it back to be thrown. */
export async function refused(actor: Actor, subject: string, what: "start" | "confirm" | "job" | "seen" | "finished" | "done" | "note", status: number, reason: string) {
  await record({ action: "print.refused", actor, subject, detail: { what, reason } });
  return problem(status, reason);
}

/**
 * Somebody at the printer says that the plate is empty and the resin and the
 * tank are checked. Admins only: it is what a start stands on, and whoever
 * says it should be somebody trusted to run the printer.
 *
 * The printer has to answer and be idle at that moment too. How it is then is
 * kept, to tell later whether it has printed since.
 */
export async function confirmPrinterReady(actor: Actor, body: Record<string, unknown>) {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can confirm that the printer is ready.");
  if (!READY_CHECKS.every((key) => body[key] === true)) {
    throw await refused(actor, "printer", "confirm", 400, "Check all three at the printer first: the plate is empty, there is enough resin, and the tank is clean and undamaged.");
  }
  const looked = lookedAt(actor, body.confirmedAt, new Date());
  if (typeof looked === "string") throw await refused(actor, "printer", "confirm", 400, looked);
  await settleStale();
  if (await db.printStart.count({ where: { state: { in: [...START_UNDER_WAY] } } })) {
    throw await refused(actor, "printer", "confirm", 409, "A print is being started. Wait for that first.");
  }

  let reading: Reading;
  let since: string | null;
  try {
    ({ reading, since } = await converse(async (session) => {
      const reading = await read(session);
      return { reading, since: actor.via && !notReady(reading.status) ? await printedAfter(session, reading, looked) : null };
    }));
  } catch (error) {
    if (error instanceof Refusal) throw await refused(actor, "printer", "confirm", 502, error.message);
    throw error;
  }
  const no = notReady(reading.status) ?? unsuitable(reading.attributes) ?? since;
  if (no) {
    await cancelIfPrinted(reading);
    throw await refused(actor, "printer", "confirm", 409, no);
  }

  const now = new Date();
  const expiresAt = new Date((actor.via ? looked : now).getTime() + CONFIRMATION_MINUTES * 60_000);
  const { history, ...mark } = markOf(reading);
  const audit = await auditRow({
    action: "printer.confirmed", actor, subject: "printer", detail: {
      checked: [...READY_CHECKS], confirmedAt: looked.toISOString(), expiresAt: expiresAt.toISOString(),
    },
  });
  try {
    return await db.$transaction(async (tx) => {
      // A look from before the last print says nothing about the plate after it.
      if (await tx.printerConfirmation.count({
        where: { OR: [{ spentAt: { gte: looked } }, { cancelReason: PRINTED_SINCE, cancelledAt: { gte: looked } }] },
      })) throw new Refusal("The printer has been started since they looked. Look at the plate again.");
      await tx.printerConfirmation.updateMany({
        where: live, data: { cancelledAt: now, cancelReason: "A newer confirmation replaced it." },
      });
      await tx.auditEvent.create({ data: audit });
      return tx.printerConfirmation.create({
        data: { byId: actor.id, byName: signature(actor), createdAt: now, expiresAt, history, ...mark },
      });
    });
  } catch (error) {
    if (error instanceof Refusal) throw await refused(actor, "printer", "confirm", 409, error.message);
    if (isTaken(error)) throw await refused(actor, "printer", "confirm", 409, "Somebody else confirmed at the same moment. Theirs counts.");
    throw error;
  }
}

export const isTaken = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

/** What the database has to say about a start of this ticket's file, now. */
async function fileToStart(storyId: number): Promise<{ sliced: SlicedFile; storageKey: string }> {
  const story = await db.story.findUnique({
    where: { id: storyId }, select: { id: true, status: true, flagged: true, storageKey: true },
  });
  if (!story) throw problem(404, "That ticket no longer exists.");
  if (story.status !== "Accepted") {
    throw new Refusal(`${storyRef(storyId)} is ${story.status.toLowerCase()}. Only an accepted request can be started.`);
  }
  if (story.flagged) throw new Refusal("The model is flagged. Clear the flag first.");
  const sliced = await currentSliced(storyId);
  if (!sliced) throw new Refusal("There is no sliced file on this ticket.");
  if ((await modelDigest(story.storageKey)) !== sliced.modelSha256) {
    throw new Refusal("The model has changed since this was sliced. Slice it again.");
  }
  if (!sliced.checkedAt) throw new Refusal("Nobody has checked the sliced file yet.");
  return { sliced, storageKey: story.storageKey };
}

/** Every condition that is about the printer. Returns what it read, or throws why not. */
async function printerAllows(session: PrinterSession, sliced: SlicedFile): Promise<Reading> {
  const reading = await read(session);
  await cancelIfPrinted(reading);
  const { attributes, status } = reading;
  const about = sliced.about as SlicedAbout;
  const no = notReady(status) ?? unsuitable(attributes);
  if (no) throw new Refusal(no);
  if (session.reported) throw new Refusal(`The printer reports an error (${session.reported}). Clear it at the printer.`);
  if (attributes.resolution !== `${about.resolutionX}x${about.resolutionY}`) {
    throw new Refusal(
      `The file was sliced for a screen of ${about.resolutionX} by ${about.resolutionY}, and the printer’s is ` +
      `${attributes.resolution.replace("x", " by ")}. Slice it for this printer.`,
    );
  }
  const confirmation = await latestConfirmation();
  const unconfirmed = confirmationProblem(confirmation) ?? await lookProblem(session, reading, confirmation!);
  if (unconfirmed) throw new Refusal(unconfirmed);
  return reading;
}

/**
 * Start print. Answers once the printer has been asked and nothing stands in
 * the way; sending the file takes minutes and goes on after that. The ticket
 * says how it is getting on, and why if it stops.
 *
 * `sha256` is the sliced file the person was shown and said yes to.
 *
 * `requestId` is the caller's own name for this one start. A tool has to give
 * one, because it asks again when an answer is lost. Under the same name it
 * gets the start it already has, however that ended, and never another.
 */
export async function startPrint(actor: Actor, storyId: number, body: Record<string, unknown>): Promise<PrintStart> {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can start a print.");
  if (typeof body.sha256 !== "string") throw problem(400, "sha256: name the sliced file to start.");
  const { sha256, requestId = null } = body;
  if (requestId === null ? actor.via : typeof requestId !== "string" || !/^[\w-]{16,64}$/.test(requestId)) {
    throw problem(400, "requestId: give this start a name of its own, 16 to 64 letters, digits or dashes. Repeat it only to ask again about the same one.");
  }
  await settleStale();
  const subject = storyRef(storyId);
  const already = async () => {
    const start = requestId === null ? null : await db.printStart.findUnique({
      where: { requestId: requestId as string }, include: { slicedFile: { select: { sha256: true } } },
    });
    if (start && (start.storyId !== storyId || start.slicedFile.sha256 !== sha256)) {
      throw await refused(actor, subject, "start", 409, "That requestId was used for another start.");
    }
    return start;
  };
  const before = await already();
  if (before) return before;

  let sliced: SlicedFile;
  try {
    ({ sliced } = await fileToStart(storyId));
    if (sliced.sha256 !== sha256) throw new Refusal("The sliced file is not the one you were looking at. Look again.");
    // Before the printer is bothered. It is asked again below, and once more
    // by the command itself.
    const confirmation = confirmationProblem(await latestConfirmation());
    if (confirmation) throw new Refusal(confirmation);
  } catch (error) {
    if (error instanceof Refusal) throw await refused(actor, subject, "start", 409, error.message);
    throw error;
  }

  // From here on the row is what keeps a second press out.
  let start: PrintStart;
  try {
    start = await db.printStart.create({
      data: {
        storyId, slicedFileId: sliced.id, byId: actor.id, byName: signature(actor),
        viaOperator: actor.via !== undefined, requestId: requestId as string | null,
      },
    });
  } catch (error) {
    // Twice at the same moment under one name is one start.
    const same = isTaken(error) ? await already() : null;
    if (same) return same;
    if (isTaken(error)) throw await refused(actor, subject, "start", 409, "Another print is being started. One at a time.");
    // Withdrawn since it was read, two lines up.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") throw problem(404, "That ticket no longer exists.");
    throw error;
  }

  // Read now: once this request has been answered there are no headers to read.
  const trail = await auditRow({ action: "print.requested", actor, subject, detail: {
    filename: sliced.filename, sha256: sliced.sha256, printerFilename: printerFileName(storyId, sliced.sha256!),
  } });
  const job: Job = { start, sliced, name: printerFileName(storyId, sliced.sha256!), trail, actor };
  let onPrinter = false;
  try {
    await db.auditEvent.create({ data: trail });
    onPrinter = await converse(async (session) => {
      const { attributes } = await printerAllows(session, sliced);
      if (attributes.freeBytes !== null && attributes.freeBytes < sliced.fileSize) {
        throw new Refusal("The printer has no room for the file. Remove some at the printer.");
      }
      // Sent and accepted before, and still there: no need to send it again.
      return sliced.onPrinterAt !== null && sliced.onPrinterId === attributes.printerId &&
        (await session.files()).includes(job.name);
    });
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : "Something went wrong at our end. Nothing was started.";
    await end(job, ["sending"], "failed", reason);
    if (error instanceof Refusal) throw problem(409, reason);
    throw error;
  }

  void run(job, onPrinter);
  return start;
}

type Job = {
  start: PrintStart;
  sliced: SlicedFile;
  /** What the printer is told the file is called. */
  name: string;
  /** Who pressed and from where, for the rows written after the request is over. */
  trail: Awaited<ReturnType<typeof auditRow>>;
  actor: Actor;
};

const trailRow = (job: Pick<Job, "trail">, action: string, detail: Record<string, unknown>) => {
  const { via } = (job.trail.detail ?? {}) as { via?: string };
  return { ...job.trail, action, detail: { ...detail, ...(via ? { via } : {}) } as Prisma.InputJsonObject };
};

/** Shows that this process is still at it. Throws when the start is no longer its own. */
async function beat(job: Job, state: PrintStartState, sentBytes?: number): Promise<void> {
  const { count } = await db.printStart.updateMany({
    where: { id: job.start.id, state },
    data: { heartbeatAt: new Date(), ...(sentBytes === undefined ? {} : { sentBytes }) },
  });
  if (count === 0) throw new CalledOff();
}

/**
 * Ends a start, or hands it on to be looked into. Conditional on where it is
 * now, so of two that would, one does.
 */
async function end(job: Pick<Job, "start" | "trail">, from: PrintStartState[], to: "failed" | "unknown", reason: string) {
  const { count } = await db.printStart.updateMany({
    where: { id: job.start.id, state: { in: from } },
    data: { state: to, reason, ...(to === "failed" ? { endedAt: new Date() } : {}) },
  });
  if (count === 0) return false;
  await db.auditEvent.create({
    data: trailRow(job, to === "failed" ? "print.refused" : "print.unknown", { ...(to === "failed" ? { what: "start" } : {}), reason }),
  }).catch((error) => console.error("[audit] failed to record the end of a start", error));
  return true;
}

/** The rest of a start, after the request that asked for it was answered. Never throws. */
async function run(job: Job, onPrinter: boolean): Promise<void> {
  try {
    if (!onPrinter) await send(job);
    await command(job);
  } catch (error) {
    if (error instanceof CalledOff) return;
    if (!(error instanceof Refusal)) console.error("[printer] a start stopped", error);
    const reason =
      error instanceof Refusal ? error.message
      : error instanceof PieceRefused ? "The printer refused the file while it was being sent. Nothing was started."
      : error instanceof SdcpError || isNetwork(error) ? "The connection to the printer was lost. Nothing was started."
      : "Something went wrong at our end. Nothing was started.";
    // Only from `sending`, in which no command has gone out. One that broke
    // off after that is not `failed`, however it broke.
    const failed = await end(job, ["sending"], "failed", reason).catch(() => false);
    const unsure = !failed && await end(job, ["commanding"], "unknown", UNANSWERED).catch(() => false);
    if (failed || unsure) await tell(job);
  }
}

const UNANSWERED = "The printer was told to start, and no answer came. It may be printing. Nothing is sent again.";

const isNetwork = (error: unknown) =>
  error instanceof Error && ("syscall" in error || error.name === "TimeoutError" || error.name === "AbortError");

/** Whoever pressed has long since looked away, so it is said in Activity as well. */
async function tell({ start }: Pick<Job, "start">): Promise<void> {
  try {
    const story = await db.story.findUnique({ where: { id: start.storyId }, select: { title: true } });
    if (!story) return;
    await notify({
      recipientId: start.byId, actorId: null, storyId: start.storyId,
      message: { key: "printNotStarted", values: { title: story.title } },
    });
  } catch (error) {
    console.error("[printer] could not say that a start stopped", error);
  }
}

/** Sends the file, and waits until the printer has checked it and is idle again. */
async function send(job: Job): Promise<void> {
  const { sliced, name } = job;
  const address = printerAddress();
  if (address === null) throw new Refusal("No printer is configured any more.");
  const ip = await resolvePrinter(address);
  const file = await openStored(sliced.storageKey);
  if (!file) throw new Refusal("The stored sliced file is missing. Attach it again.");
  const agent = transferAgent();
  const uuid = randomUUID().replaceAll("-", "");
  const transfer = { ip, file, name, size: sliced.fileSize, md5: sliced.md5!, uuid };
  let session: PrinterSession | null = null;
  /** The printer has some of it and waits for the rest. */
  let partway = false;
  try {
    const pieces = piecesOf(sliced.fileSize);
    // Several a second, and the ticket is asked for less often than that.
    let told = 0;
    for (let i = 0; i < pieces; i++) {
      // Listening from before the last piece, because the printer says what is
      // wrong with a file when it has all of it. Not for the minutes before:
      // it has few connections to give.
      if (i === pieces - 1) session = await PrinterSession.open(ip);
      const sent = await sendPiece(transfer, i, agent);
      partway = i < pieces - 1;
      if (i < pieces - 1 && Date.now() - told < 1_000) continue;
      await beat(job, "sending", sent);
      told = Date.now();
    }
    await settled(job, session!);
    if (!(await session!.files()).includes(name)) {
      throw new Refusal("The printer did not keep the file, so it was not right when it arrived. Nothing was started.");
    }
    await db.slicedFile.update({
      where: { id: sliced.id }, data: { onPrinterAt: new Date(), onPrinterId: (await session!.attributes()).printerId },
    });
  } catch (error) {
    if (partway || error instanceof CalledOff) {
      // Otherwise it would go on waiting for the rest, and be busy.
      const ending = session ?? await PrinterSession.open(ip).catch(() => null);
      await ending?.terminateTransfer(uuid, name).catch(() => {});
      ending?.close();
    }
    throw error;
  } finally {
    session?.close();
    agent.destroy();
    await file.close();
  }
}

/** By the protocol's codes, for a file the printer has just been given. */
const FILE_ERRORS: Record<string, string> = {
  1: "The printer’s checksum of the file is not ours, so it arrived damaged.",
  2: "The printer cannot read the file.",
  3: "The printer says the file is for another screen resolution.",
  4: "The printer does not know the file’s format.",
  5: "The printer says the file is for another machine.",
};

/** Idle twice in a row, two seconds apart: between receiving and checking it can look idle for a moment. */
async function settled(job: Job, session: PrinterSession): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  for (let quiet = 0; quiet < 2;) {
    await wait(POLL_MS);
    await beat(job, "sending");
    const status = await session.status();
    if (session.reported) {
      throw new Refusal(`${session.reported === "1" ? FILE_ERRORS[1] : "The printer refused the file."} Nothing was started.`);
    }
    if (status.machine.includes(1)) throw new Refusal("The printer began to print something else. Nothing was started.");
    if (status.print.error !== 0) {
      throw new Refusal(`${FILE_ERRORS[status.print.error] ?? `The printer reports an error (${status.print.error}).`} Nothing was started.`);
    }
    const busy = notReady(status);
    quiet = busy ? 0 : quiet + 1;
    if (Date.now() > until) throw new Refusal(`${busy ?? "The printer did not settle."} Nothing was started.`);
  }
}

/** By the protocol's codes, for a refused start. */
const START_ERRORS: Record<number, string> = {
  1: "The printer said it is busy.",
  2: "The printer said it does not have the file.",
  3: FILE_ERRORS[1]!,
  4: FILE_ERRORS[2]!,
  5: FILE_ERRORS[3]!,
  6: FILE_ERRORS[4]!,
  7: FILE_ERRORS[5]!,
};

/**
 * Everything once more, then the command, then what the printer makes of it.
 *
 * The transaction is the point of no return. It holds the ticket's row, so the
 * ticket cannot be withdrawn, moved on or given another file meanwhile, and it
 * spends the confirmation. If it does not go through, nothing is sent. If it
 * does, the confirmation is spent, whatever happens next.
 */
async function command(job: Job): Promise<void> {
  const { start, name } = job;
  const session = await open();
  try {
    const { sliced, storageKey } = await fileToStart(start.storyId);
    if (sliced.id !== job.sliced.id) throw new Refusal("The sliced file was replaced meanwhile. Nothing was started.");
    const reading = await printerAllows(session, sliced);
    if (!(await session.files()).includes(name)) throw new Refusal("The printer no longer has the file. Nothing was started.");
    const before = markOf(reading);

    const commandedAt = new Date();
    await db.$transaction(async (tx) => {
      const [story] = await tx.$queryRaw<Array<{ status: string; flagged: boolean; storageKey: string }>>`
        SELECT "status"::text, "flagged", "storageKey" FROM "story" WHERE "id" = ${start.storyId} FOR UPDATE`;
      if (story?.status !== "Accepted" || story.flagged || story.storageKey !== storageKey) throw new Refusal("The ticket was changed meanwhile. Nothing was started.");
      const file = await tx.slicedFile.count({
        where: { id: sliced.id, removedAt: null, checkedAt: { not: null }, sha256: sliced.sha256 },
      });
      if (file === 0) throw new Refusal("The sliced file was changed meanwhile. Nothing was started.");
      if (!(await isAdmin(tx, start.byId))) throw new Refusal("Whoever pressed start may no longer do so.");

      const confirmation = await tx.printerConfirmation.findFirst({ where: live });
      if (confirmation && !(await isAdmin(tx, confirmation.byId))) {
        throw new Refusal("Whoever confirmed the plate may no longer do so. Look at the printer and confirm again.");
      }
      const spent = confirmation && await tx.printerConfirmation.updateMany({
        where: { id: confirmation.id, ...live, expiresAt: { gt: commandedAt } }, data: { spentAt: commandedAt },
      });
      if (!spent || spent.count === 0) {
        throw new Refusal(confirmationProblem(await tx.printerConfirmation.findFirst({ orderBy: { createdAt: "desc" } })) ??
          "The confirmation was used at the same moment.");
      }
      const { count } = await tx.printStart.updateMany({
        where: { id: start.id, state: "sending" },
        data: { state: "commanding", commandedAt, heartbeatAt: commandedAt, confirmationId: confirmation.id, before },
      });
      if (count === 0) throw new CalledOff();
      await tx.auditEvent.create({ data: trailRow(job, "print.commanded", {
        printerFilename: name, sha256: sliced.sha256, confirmedBy: confirmation.byName, confirmedAt: confirmation.createdAt.toISOString(),
      }) });
    });

    // The printer reports by itself when something changes. And a process that
    // was stopped for a while just here must not wake up and start a print.
    const changed = !session.latest || notReady(session.latest) !== null || session.latest.print.taskId !== before.taskId;
    if (changed || session.reported || Date.now() - commandedAt.getTime() > 10_000) {
      if (await end(job, ["commanding"], "failed", "The printer changed at the last moment, so it was not told to start.")) await tell(job);
      return;
    }

    let ack: number | null = null;
    try {
      ack = await session.startPrint(name);
    } catch (error) {
      console.error("[printer] no answer to a start", error);
    }

    const until = Date.now() + (ack === null || ack === 0 ? REPORT_MS : 3 * POLL_MS);
    // A lost answer usually means a lost connection, and then the first of
    // these throws, and `run` says that it is not known.
    while (Date.now() < until) {
      const status = await session.status();
      if (isPrinting(status, before, name)) return await started(job, status.print.taskId);
      await beat(job, "commanding");
      await wait(POLL_MS);
    }
    if (ack !== null && ack !== 0) {
      const reason = `${START_ERRORS[ack] ?? `The printer refused, with code ${ack}.`} Nothing was started.`;
      if (await end(job, ["commanding"], "failed", reason)) await tell(job);
      return;
    }
    const reason = ack === 0
      ? "The printer agreed to start, and has not reported that it is printing. Nothing is sent again."
      : UNANSWERED;
    if (await end(job, ["commanding"], "unknown", reason)) await tell(job);
  } finally {
    session.close();
  }
}

/**
 * Holds the rows of these tickets, and of those that share a plate with them or
 * are on the print named, until the transaction ends. In the order of their
 * numbers, so that two of these never wait for each other. Gives back which.
 */
export async function holdPlates(tx: Prisma.TransactionClient, storyIds: number[], taskId: string): Promise<number[]> {
  const rows = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT "id" FROM "story" WHERE "id" = ANY(${storyIds}) OR "id" IN (
      SELECT "t"."storyId" FROM "printJobTicket" "t" JOIN "printJob" "j" ON "j"."id" = "t"."jobId"
      WHERE "j"."taskId" = ${taskId} OR "j"."id" IN (
        SELECT "jobId" FROM "printJobTicket" WHERE "state" = 'attached' AND "storyId" = ANY(${storyIds})))
    ORDER BY "id" FOR UPDATE`;
  return rows.map((row) => row.id);
}

/**
 * Prints that these tickets were attached to and that were never seen printing
 * lose their place. The whole plate does, because what is left of it is not
 * what was sliced. Gives back every ticket that was on one.
 */
export async function replaceAttached(tx: Prisma.TransactionClient, storyIds: number[]): Promise<number[]> {
  const where = { state: "attached", job: { tickets: { some: { storyId: { in: storyIds }, state: "attached" } } } } satisfies Prisma.PrintJobTicketWhereInput;
  const on = await tx.printJobTicket.findMany({ where, select: { storyId: true } });
  await tx.printJobTicket.updateMany({ where, data: { state: "replaced", endedAt: new Date() } });
  return on.map((row) => row.storyId);
}

/**
 * Removes the record of a print, unless the printer was seen printing it, and
 * with it what its tickets had by it: whoever is not among `stay` has no replay
 * of that print any more, because it was never theirs. Gives back those. Every
 * record that turns out to be wrong goes through here.
 */
export async function dropRecord(tx: Prisma.TransactionClient, taskId: string, stay: number[]): Promise<number[]> {
  const job = await tx.printJob.findFirst({ where: { taskId, printingAt: null }, include: { tickets: true } });
  if (!job) return [];
  await tx.printJob.delete({ where: { id: job.id } });
  const others = job.tickets.map((line) => line.storyId).filter((id) => !stay.includes(id));
  await tx.printReplayTicket.deleteMany({ where: { storyId: { in: others }, replay: { taskId } } });
  return others;
}

export async function isAdmin(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const user = await tx.user.findUnique({ where: { id }, select: { role: true, banned: true } });
  return user?.role === "admin" && !user.banned;
}

/**
 * Whether this is our print. For a moment after a start the printer goes on
 * reporting the last one, so the task has to be new as well.
 */
const isPrinting = ({ machine, print }: Status, before: Mark, name: string) =>
  machine.includes(1) && baseName(print.filename) === name &&
  print.taskId !== "" && print.taskId !== before.taskId && !before.history.includes(print.taskId);

/** The printer said so. Only now does the ticket move. */
async function started(job: Pick<Job, "start" | "trail">, taskId: string): Promise<void> {
  const { start } = job;
  const moved = await db.$transaction(async (tx) => {
    await holdPlates(tx, [start.storyId], taskId);
    const { count } = await tx.printStart.updateMany({
      where: { id: start.id, state: { in: ["commanding", "unknown"] } },
      data: { state: "printing", taskId, reason: null, endedAt: new Date() },
    });
    if (count === 0) return null;
    // This print is the start's. A record of it that was attached by mistake, to
    // whichever tickets, would keep how it ended from being written.
    await dropRecord(tx, taskId, [start.storyId]);
    // One that was attached from elsewhere and never seen has lost its place.
    await replaceAttached(tx, [start.storyId]);
    const accepted = { id: start.storyId, status: "Accepted" } as const;
    const story = await tx.story.findFirst({ where: accepted, select: { title: true, uploaderId: true } });
    const { count: moves } = await tx.story.updateMany({ where: accepted, data: { status: "Printing" } });
    await tx.auditEvent.create({ data: trailRow(job, "print.started", { taskId }) });
    // Somebody may have moved it by hand while the answer was out.
    if (!story || moves === 0) return null;
    await tx.auditEvent.create({ data: trailRow(job, "story.status_changed", { from: "Accepted", to: "Printing", title: story.title }) });
    return story;
  });
  if (!moved) return;
  await notify({
    recipientId: moved.uploaderId, actorId: start.byId, storyId: start.storyId,
    message: { key: "storyMoved", values: { actor: start.byName.trim().split(/\s+/)[0] ?? start.byName, title: moved.title, status: "Printing" } },
  });
}

// ---------------------------------------------------------------------------
// After the fact
// ---------------------------------------------------------------------------

const systemTrail = (start: PrintStart): Job["trail"] => ({
  action: "print.unknown", actorId: start.byId, actorEmail: null, subject: storyRef(start.storyId),
  ip: null, userAgent: null, detail: (start.viaOperator ? { via: OPERATOR_TOKEN_NAME } : undefined) as never,
});

/**
 * Starts whose process is gone, because the app was restarted say. One that
 * was still sending has started nothing, and since its row now says `failed`
 * it never will. One past that point is not known.
 */
async function settleStale(): Promise<void> {
  const stale = await db.printStart.findMany({
    where: { state: { in: ["sending", "commanding"] }, heartbeatAt: { lt: new Date(Date.now() - HEARTBEAT_MS) } },
  });
  for (const start of stale) {
    const job = { start, trail: systemTrail(start) };
    const done = await end(job, ["sending"], "failed", "The app stopped while the file was being sent. Nothing was started.") ||
      await end(job, ["commanding"], "unknown", UNANSWERED);
    if (done) await tell(job);
  }
}

/**
 * Finds out what became of a start that was not answered, by reading and
 * nothing else. Asked for by the ticket's page while it is open.
 *
 * It printed if the printer is at it, or has a print of that file in its list
 * that was not there before. It did not if the printer sits idle exactly as it
 * was, and still does `QUIET_MS` later. Anything else stays open.
 */
async function lookInto(start: PrintStart): Promise<void> {
  const now = Date.now();
  const { count } = await db.printStart.updateMany({
    where: { id: start.id, state: "unknown", OR: [{ lookedAt: null }, { lookedAt: { lt: new Date(now - LOOK_AGAIN_MS) } }] },
    data: { lookedAt: new Date(now) },
  });
  if (count === 0) return;
  const sliced = await db.slicedFile.findUniqueOrThrow({ where: { id: start.slicedFileId } });
  const name = printerFileName(start.storyId, sliced.sha256!);
  const before = start.before as Mark;
  const job = { start, trail: systemTrail(start) };

  const found = await converse(async (session) => {
    const reading = await read(session);
    await cancelIfPrinted(reading);
    if (reading.attributes.printerId !== before.printerId) return "unclear";
    if (isPrinting(reading.status, before, name)) return { taskId: reading.status.print.taskId };
    const added = reading.history.filter((id) => !before.history.includes(id)).slice(0, 20);
    if (added.length > 0) {
      const tasks = await session.tasks(added);
      const ours = added.find((id) => tasks.get(id)?.name === name || (sliced.md5 && tasks.get(id)?.md5 === sliced.md5));
      return ours ? { taskId: ours } : "unclear";
    }
    return notReady(reading.status) === null && !printedSince(before, reading) ? "quiet" : "unclear";
  }).catch((error) => {
    if (error instanceof Refusal) return "unclear" as const;
    throw error;
  });

  if (typeof found === "object") return started(job, found.taskId);
  if (found === "quiet" && start.quietSince && now - start.quietSince.getTime() >= QUIET_MS) {
    await end(job, ["unknown"], "failed", "The printer did not start: it is idle, and has printed nothing since it was told to.");
    return;
  }
  await db.printStart.updateMany({
    where: { id: start.id, state: "unknown" },
    data: { quietSince: found === "quiet" ? (start.quietSince ?? new Date(now)) : null },
  });
}

/** Stops sending. Once the printer has been told to start there is nothing to call off. */
export async function callOffStart(actor: Actor, storyId: number): Promise<void> {
  await endByHand(actor, storyId, "sending", "cancelled", "print.called_off", `Called off by ${signature(actor)}. Nothing was started.`,
    "Nothing is being sent for this ticket.");
}

/**
 * An admin went and looked, and ends an `unknown` start by hand. It says
 * nothing about whether it printed: the ticket is moved by hand if it did.
 */
export async function closeStart(actor: Actor, storyId: number): Promise<void> {
  await endByHand(actor, storyId, "unknown", "closed", "print.closed", `${signature(actor)} looked at the printer and closed this.`,
    "There is no unanswered start on this ticket.");
}

async function endByHand(
  actor: Actor, storyId: number, from: PrintStartState, to: PrintStartState,
  action: "print.called_off" | "print.closed", reason: string, otherwise: string,
): Promise<void> {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
  await settleStale();
  const audit = await auditRow({ action, actor, subject: storyRef(storyId) });
  await db.$transaction(async (tx) => {
    const { count } = await tx.printStart.updateMany({ where: { storyId, state: from }, data: { state: to, reason, endedAt: new Date() } });
    if (count === 0) throw problem(409, otherwise);
    await tx.auditEvent.create({ data: audit });
  });
}

export const startResource = (start: PrintStart & { slicedFile: { fileSize: number } }) => ({
  state: start.state,
  reason: start.reason,
  by: start.byName,
  sentBytes: start.sentBytes,
  totalBytes: start.slicedFile.fileSize,
  /** The printer's id for the print, once it is one. */
  taskId: start.taskId,
  at: start.createdAt.toISOString(),
  endedAt: start.endedAt?.toISOString() ?? null,
});

/** One start as it is now, for whoever has only asked for it. */
export const startAnswer = async ({ id }: PrintStart) => startResource(
  await db.printStart.findUniqueOrThrow({ where: { id }, include: { slicedFile: { select: { fileSize: true } } } }),
);

type PlateJob = PrintJob & { tickets: PrintJobTicket[] };
/** One ticket's part in a print, with the print and everything on its plate. */
export type JobLine = PrintJobTicket & { job: PlateJob };
export const WITH_PLATE = { job: { include: { tickets: true } } } as const;

/** One print, and how each request on it stands. */
export const plateResource = (job: PlateJob) => ({
  filename: job.filename,
  taskId: job.taskId,
  sha256: job.sha256,
  about: job.about as JobAbout,
  by: job.byName,
  /** The layer the printer said it had reached when it was done. */
  lastLayer: job.lastLayer,
  at: job.createdAt.toISOString(),
  printingAt: job.printingAt?.toISOString() ?? null,
  plate: [...job.tickets].sort((a, b) => a.storyId - b.storyId).map((line) => ({
    request: line.storyId, ref: storyRef(line.storyId), modelSha256: line.modelSha256, copies: line.copies, state: line.state, note: line.note,
  })),
});

/** The same, as one of its tickets has it. */
export const jobResource = (line: JobLine) => ({
  ...plateResource(line.job),
  state: line.state,
  modelSha256: line.modelSha256,
  /** What somebody said about a print that failed or was cancelled. */
  note: line.note,
  endedAt: line.endedAt?.toISOString() ?? null,
});

/** How things stand, for the ticket. From the database alone: a page does not wait for a printer. */
export async function printState(actor: Actor, storyId: number) {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
  await settleStale();
  const [start, job, elsewhere, confirmation] = await Promise.all([
    db.printStart.findFirst({ where: { storyId }, orderBy: { createdAt: "desc" }, include: { slicedFile: { select: { fileSize: true } } } }),
    db.printJobTicket.findFirst({ where: { storyId, state: { not: "replaced" } }, orderBy: { job: { createdAt: "desc" } }, include: WITH_PLATE }),
    db.printStart.findFirst({ where: { storyId: { not: storyId }, state: { in: [...START_UNDER_WAY] } }, select: { storyId: true } }),
    latestConfirmation(),
  ]);
  const why = confirmationProblem(confirmation);
  // How an earlier print ended is no news once another one began from here, or
  // may have. One from outside has a record of its own, which is the newer.
  const overtaken = job?.endedAt && start && start.createdAt > job.endedAt &&
    (start.state === "printing" || (START_UNDER_WAY as readonly string[]).includes(start.state));
  return {
    start: start && startResource(start),
    /** What is known of the ticket's latest print. */
    job: job && !overtaken ? jobResource(job) : null,
    /** Another ticket's start, which has to end first. */
    waitingFor: elsewhere ? { id: elsewhere.storyId, ref: storyRef(elsewhere.storyId) } : null,
    confirmation: confirmation && !why
      ? { ok: true as const, by: confirmation.byName, at: confirmation.createdAt.toISOString(), expiresAt: confirmation.expiresAt.toISOString() }
      : { ok: false as const, reason: why! },
  };
}

/** The same, after asking the printer about a start it did not answer. */
export async function printStateNow(actor: Actor, storyId: number) {
  assertPrinterConfigured();
  if (actor.role !== "admin") throw problem(403, "Only the printer owner can do that.");
  await settleStale();
  const open = await db.printStart.findFirst({ where: { storyId, state: "unknown" } });
  if (open) await lookInto(open);
  return printState(actor, storyId);
}
