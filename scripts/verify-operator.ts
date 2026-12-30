/**
 * End-to-end check of the operator token.
 *
 *   npm run verify:operator
 *
 * `OPERATOR_TOKEN` lets a tool on the owner's machine do what an admin tells it
 * to: approve, attach, confirm the plate, start, and follow the print to its
 * end. The stand-in printer (scripts/stubs/printer-stub.mjs) counts the commands
 * to start. What this looks for is that the tool gets no further than the
 * browser does, that nothing happens twice when it asks twice, and that a ticket
 * moves only on what the printer says.
 *
 * The app under test needs PRINTER_ADDRESS to be the stand-in, and both tokens
 * below; docker-compose.test.yml sets them. Never point it at a printer.
 *
 * DESTRUCTIVE: wipes users, stories and what was sliced. Development database only.
 */
import "./_env";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";

import type { Prisma } from "@prisma/client";

import { db } from "../src/lib/db";
import { FLOW, assertPrintReturn, assertTransition, storyRef, type Actor } from "../src/lib/scope";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";
import { goo, stl } from "./_goo";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const STUB = process.env.PRINTER_STUB_URL ?? "http://localhost:4050";
const TOKEN = "stand-in-for-an-operator-token-0123456789";
const REQUEST_TOKEN = "stand-in-for-a-request-token-0123456789";
const BOARD = "00000000000stand";
const BY = "operator token";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail.slice(0, 900)}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Everything the app has answered, to look through for what must not be in it. */
const said: string[] = [];
type Answer = { status: number; body: any; text: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function send(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Answer> {
  const raw = body instanceof Uint8Array || body instanceof FormData;
  const r = await fetch(`${APP}${path}`, {
    method, redirect: "manual",
    headers: { ...(body === undefined || raw ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: raw ? body as BodyInit : JSON.stringify(body) }),
  });
  const text = await r.text();
  said.push(text);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* a page */ }
  return { status: r.status, body: parsed, text };
}

class Browser {
  jar = new Map<string, string>();
  async raw(url: string, init: RequestInit = {}) {
    const r = await fetch(url, { ...init, redirect: "manual", headers: { origin: APP, ...this.cookie(), ...(init.headers as Record<string, string>) } });
    for (const line of r.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      this.jar.set(pair!.slice(0, i).trim(), pair!.slice(i + 1).trim());
    }
    return r;
  }
  cookie(): Record<string, string> {
    return this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {};
  }
  send(method: string, path: string, body?: unknown) {
    return send(method, path, body, { origin: APP, ...this.cookie() });
  }
}

async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b as never, APP, usernameFor(user.email));
  return b;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function printer(path: string, body: unknown = {}): Promise<any> {
  return (await fetch(`${STUB}${path}`, { method: "POST", body: JSON.stringify(body) })).json();
}
const set = (to: Record<string, unknown>) => printer("/_set", to);
const starts = async () => (await printer("/_seen")).starts.length as number;

async function probe(env: Record<string, string>) {
  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx", ["--import", "./scripts/_server-only.mjs", "scripts/operator-probe.ts"],
    { encoding: "utf8", env: { ...process.env, REQUEST_TOKEN, PRINTER_ADDRESS: "127.0.0.1", CAMERA_URL: "http://127.0.0.1:9", CAMERA_STREAM: "printer", ...env } as NodeJS.ProcessEnv },
  );
  return JSON.parse(/^PROBE (.*)$/m.exec(stdout)?.[1] ?? "null") as
    { refused: string | null; answers: Record<string, number>; said: Record<string, string>; documented: string[] };
}

const trail = (action: string, subject?: string) => db.auditEvent.findMany({ where: { action, ...(subject ? { subject } : {}) }, orderBy: { at: "asc" } });
const statusOf = async (id: number) => (await db.story.findUniqueOrThrow({ where: { id } })).status;
const via = (row: { detail: unknown } | undefined) => (row?.detail as { via?: string } | null)?.via;
const all = (of: Answer[], status: number) => of.every((r) => r.status === status);
const codes = (of: Answer[]) => of.map((r) => r.status).sort().join(" ");

async function main() {
  section("setup");
  if (!(await fetch(`${STUB}/_seen`).catch(() => null))?.ok) throw new Error(`No stand-in printer at ${STUB}. See docker-compose.test.yml.`);
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await db.auditEvent.deleteMany();
  await db.notification.deleteMany();
  await db.story.deleteMany();
  await db.printJob.deleteMany();
  await db.printerConfirmation.deleteMany();
  await db.session.deleteMany();
  await db.invite.deleteMany();
  await db.user.deleteMany({ where: { OR: [{ role: "client" }, { email: { in: ["second@example.com", "left@example.com"] } }] } });
  await printer("/_reset");
  const admin = await db.user.findFirstOrThrow({ where: { role: "admin" } }); // npm run db:seed
  const person = (email: string, name: string, initials: string, role: "client" | "admin", banned = false) =>
    db.user.create({ data: { email, name, initials, role, banned, emailVerified: true, invitedById: admin.id } });
  const ayla = await person("ayla@example.com", "Ayla Berg", "AY", "client");
  const second = await person("second@example.com", "Kwame Mensah", "KW", "admin");
  const left = await person("left@example.com", "Lena Voss", "LV", "admin", true);
  const ruben = await signIn(admin);
  const aylaB = await signIn(ayla);

  /** The tool, on the word of an admin. */
  const tool = (method: string, path: string, body?: unknown, who: string | null = second.id, headers: Record<string, string> = {}) =>
    send(method, `/api/operator/${path}`, body, { "x-operator-token": TOKEN, ...(who === null ? {} : { "x-on-behalf-of": who }), ...headers });

  if ((await tool("GET", "admins", undefined, null)).status !== 200) {
    throw new Error(`The app has no operator token. Start it with OPERATOR_TOKEN=${TOKEN}, as docker-compose.test.yml does.`);
  }

  let models = 0;
  async function ticket(title: string, status = "Accepted"): Promise<{ id: number; model: string }> {
    const bytes = stl(20 + ++models, 20, 10);
    const form = new FormData();
    form.set("file", new File([bytes as BlobPart], "part.stl"));
    for (const [k, v] of Object.entries({ title, material: "PETG", colorName: "Slate", quantity: "1", tip: "A beer", note: "" })) form.set(k, v);
    const r = await aylaB.send("POST", "/api/upload", form);
    const id = r.body?.id ?? r.body?.story?.id ?? r.body?.storyId;
    if (!id) throw new Error(`no ticket: ${r.status} ${r.text.slice(0, 200)}`);
    if (status !== "Requested") await db.story.update({ where: { id }, data: { status: status as "Accepted" } });
    return { id, model: sha256(bytes) };
  }
  async function attach(t: { id: number; model: string }, file: Buffer, filename = "part.goo"): Promise<Answer> {
    const base = `requests/${t.id}/sliced`;
    const opened = await tool("POST", base, { filename, size: file.length, modelSha256: t.model, sha256: sha256(file) });
    if (!opened.body?.upload) return opened;
    const { id, pieceBytes } = opened.body.upload;
    for (let at = opened.body.upload.received; at < file.length; at += pieceBytes) {
      const r = await tool("PUT", `${base}/uploads/${id}?offset=${at}`, file.subarray(at, at + pieceBytes));
      if (r.status !== 200) return r;
    }
    return tool("POST", `${base}/uploads/${id}`);
  }
  const checkIt = (id: number, file: Buffer) => tool("POST", `requests/${id}/sliced/check`, { sha256: sha256(file), lookedThrough: true });
  const looked = (ago = 0) => ({ plateEmpty: true, resinReady: true, tankReady: true, confirmedAt: new Date(Date.now() - ago).toISOString() });
  const ready = (body: unknown = looked(), who = second.id) => tool("POST", "printer/ready", body, who);
  const start = (id: number, file: Buffer, requestId: string = randomUUID(), who = second.id) =>
    tool("POST", `requests/${id}/print`, { sha256: sha256(file), requestId }, who);
  async function until(id: number, states: string[], ms = 40_000) {
    for (const end = Date.now() + ms; ;) {
      const now = await tool("GET", `requests/${id}/print`);
      if (states.includes(now.body?.start?.state) || Date.now() > end) return now;
      await pause(300);
    }
  }
  /** What is on record under a task: a line for each ticket on its plate. */
  const of = async (taskId: string) => (await db.printJobTicket.findMany({ where: { job: { taskId } }, include: { job: true } })).map((line) => ({ ...line.job, ...line }));
  const live = () => db.printerConfirmation.count({ where: { spentAt: null, cancelledAt: null } });
  async function fresh() {
    await db.printJob.deleteMany();
    await db.printStart.deleteMany();
    await db.printerConfirmation.deleteMany();
    await printer("/_reset");
  }

  // ------------------------------------------------------------------
  section("off unless it is set, and set properly");
  const off = await probe({ OPERATOR_TOKEN: "", PROBE_SENDS: TOKEN });
  check("with no OPERATOR_TOKEN every endpoint is a 404, token or not",
        Object.keys(off.answers).length === 21 && Object.values(off.answers).every((s) => s === 404), JSON.stringify(off));
  check("an empty one does not match an empty header",
        Object.values((await probe({ OPERATOR_TOKEN: "", PROBE_SENDS: "" })).answers).every((s) => s === 404));
  check("and the API document does not mention any", off.documented.length === 0, off.documented.join(" "));
  const same = await probe({ OPERATOR_TOKEN: REQUEST_TOKEN });
  check("the request token over again stops the app, by name and without quoting it",
        /OPERATOR_TOKEN is the same as REQUEST_TOKEN/.test(same.refused ?? "") && !same.refused!.includes(REQUEST_TOKEN), JSON.stringify(same));
  const short = TOKEN.slice(0, 31);
  const tooShort = await probe({ OPERATOR_TOKEN: short });
  check("so does one of 31 characters", /OPERATOR_TOKEN is shorter/.test(tooShort.refused ?? "") && !tooShort.refused!.includes(short), JSON.stringify(tooShort));
  check("and one with a space in it", /OPERATOR_TOKEN contains/.test((await probe({ OPERATOR_TOKEN: `${TOKEN} x` })).refused ?? ""));
  const on = await probe({ OPERATOR_TOKEN: TOKEN, PROBE_SENDS: `${TOKEN}x` });
  check("with one, another is a 401 from all of them", on.refused === null && Object.values(on.answers).every((s) => s === 401), JSON.stringify(on.answers));
  check("and the document has them", on.documented.length === 16, on.documented.join(" "));

  // Nothing listens there. The first route is the one that is in nobody's name.
  const noDatabase = await probe({ OPERATOR_TOKEN: TOKEN, PROBE_SENDS: TOKEN, DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:9/none" }).catch(() => null);
  check("with the database gone every endpoint says so in the one shape for errors",
        noDatabase !== null && Object.keys(noDatabase.answers).length === 21 && Object.values(noDatabase.answers).every((s) => s === 500) &&
        Object.values(noDatabase.said).every((s) => s === '{"error":"Something went wrong at our end."}'), JSON.stringify(noDatabase?.said));

  const printerless = await probe({ OPERATOR_TOKEN: TOKEN, PROBE_SENDS: TOKEN, PRINTER_ADDRESS: "", CAMERA_URL: "" });
  const without = Object.entries(printerless.answers).filter(([, status]) => status !== 404).map(([route]) => route).sort();
  check("without a printer all but the first three are a 404, whatever was sent",
        without.join() === "GET [id]/route.ts,GET admins/route.ts,POST [id]/approve/route.ts".replaceAll("[id]", "requests/[id]").split(",").sort().join() &&
        printerless.documented.length === 3, `${without.join(" ")} ${printerless.documented.join(" ")}`);

  const cameraless = await probe({ OPERATOR_TOKEN: TOKEN, PROBE_SENDS: TOKEN, CAMERA_URL: "" });
  const gone = Object.entries(cameraless.answers).filter(([, status]) => status === 404).map(([route]) => route);
  check("and without a camera the four for replays",
        gone.length === 4 && gone.every((route) => route.includes(" replays/")) && cameraless.documented.length === 14, gone.join(" "));

  // ------------------------------------------------------------------
  section("which token opens what");
  const box = await ticket("Cable clip", "Requested");
  const file = goo({ seed: 1, layers: 6 });
  const here = `requests/${box.id}`;
  const steps: Array<[string, string, unknown?]> = [
    ["GET", "admins"], ["GET", here], ["POST", `${here}/approve`], ["GET", `${here}/sliced`], ["POST", `${here}/sliced`, {}],
    ["PUT", `${here}/sliced/uploads/x?offset=0`, Buffer.alloc(1)], ["POST", `${here}/sliced/uploads/x`],
    ["POST", `${here}/sliced/check`, { sha256: sha256(file), lookedThrough: true }], ["POST", "printer/ready", looked()],
    ["GET", `${here}/print`], ["POST", `${here}/print`, { sha256: sha256(file), requestId: randomUUID() }],
    ["POST", `${here}/job`, {}], ["POST", `${here}/job/printing`, { taskId: "x" }], ["POST", `${here}/job/finished`, { taskId: "x" }],
    ["POST", `${here}/job/done`, { taskId: "x", cameOutRight: true }],
    ["POST", `${here}/job/ended`, { taskId: "x", outcome: "failed", reason: "It fell off" }],
    ["POST", "prints", {}],
  ];
  const everywhere = (headers: Record<string, string>) =>
    Promise.all(steps.map(([m, p, b]) => send(m, `/api/operator/${p}`, b, { "x-on-behalf-of": admin.id, ...headers })));
  for (const [what, headers] of Object.entries({
    "no token": {}, "a wrong one": { "x-operator-token": `${TOKEN}x` },
    "the request token in its own header": { "x-request-token": REQUEST_TOKEN },
    "the request token in the operator token's": { "x-operator-token": REQUEST_TOKEN },
    "the operator token in the request token's": { "x-request-token": TOKEN },
    "the operator token as a bearer token": { authorization: `Bearer ${TOKEN}` },
    "an admin's session": ruben.cookie(),
  })) {
    const got = await everywhere(headers as Record<string, string>);
    check(`${what} is a 401 from all of it`, got.length === steps.length && all(got, 401), codes(got));
  }
  check("another site's page is refused with the right one",
        all(await Promise.all(steps.filter(([m]) => m !== "GET").map(([m, p, b]) => tool(m, p, b, second.id, { origin: "https://evil.example" }))), 403));
  const elsewhere: Array<[string, string, unknown?]> = [
    ["GET", "/api/stories"], ["GET", `/api/stories/${box.id}`], ["POST", `/api/stories/${box.id}/advance`], ["POST", `/api/stories/${box.id}/decline`, {}],
    ["POST", `/api/stories/${box.id}/flag`, { reason: "No good" }], ["DELETE", `/api/stories/${box.id}`], ["POST", "/api/printer/ready", looked()],
    ["POST", `/api/stories/${box.id}/print`, { sha256: sha256(file) }], ["POST", `/api/stories/${box.id}/print/cancel`], ["POST", `/api/stories/${box.id}/print/close`],
    ["GET", "/api/helper/people"], ["POST", "/api/helper/requests", {}], ["POST", "/api/library", {}],
  ];
  for (const headers of [{ "x-operator-token": TOKEN, "x-on-behalf-of": admin.id }, { "x-request-token": TOKEN }, { authorization: `Bearer ${TOKEN}` }]) {
    const got = await Promise.all(elsewhere.map(([m, p, b]) => send(m, p, b, headers as unknown as Record<string, string>)));
    check(`as ${Object.keys(headers)[0]} the operator token is a 401 everywhere else`, all(got, 401), codes(got));
  }
  const page = await send("GET", "/admin/settings", undefined, { "x-operator-token": TOKEN, "x-on-behalf-of": admin.id });
  check("and no page opens for it", page.status === 307, String(page.status));
  const doors = ["approve", "sliced/check", "print", "job", "job/printing", "job/finished", "job/done", "job/ended"];
  const helperDoors = await Promise.all(doors.map((d) => send("POST", `/api/helper/requests/${box.id}/${d}`, {}, { "x-request-token": REQUEST_TOKEN })));
  check("the request token still has no way to approve, confirm, start or move", all(helperDoors, 404), codes(helperDoors));
  const none = ["decline", "advance", "flag", "withdraw", "comments", "priority", "requeue", "print/cancel", "print/close", "print/pause", "print/stop", "sliced/file"];
  const missing = await Promise.all([
    ...none.map((d) => tool("POST", `${here}/${d}`, {})), tool("GET", "settings"), tool("POST", "printer/stop", {}), tool("GET", "printer"), tool("GET", "people"),
  ]);
  const deleting = await tool("DELETE", here);
  check("there is no way to decline, flag, comment, delete, pause, stop, set anything or read the printer",
        all(missing, 404) && [404, 405].includes(deleting.status), `${codes(missing)} ${deleting.status}`);

  // ------------------------------------------------------------------
  section("in whose name");
  const listed = await tool("GET", "admins", undefined, null);
  check("the active admins are listed, and nobody else",
        listed.body.admins.map((a: { id: string }) => a.id).sort().join() === [admin.id, second.id].sort().join(), listed.text);
  const mine = steps.slice(1);
  check("naming nobody is a 400 from all of it", all(await Promise.all(mine.map(([m, p, b]) => tool(m, p, b, null))), 400));
  for (const [what, who] of [["somebody unknown", "nobody-at-all"], ["a name", "Kwame Mensah"], ["an address", second.email],
                             ["somebody suspended", left.id], ["somebody who is not an admin", ayla.id]] as const) {
    const rows = (await trail("operator.refused")).length;
    const got = await Promise.all(mine.map(([m, p, b]) => tool(m, p, b, who)));
    const after = await trail("operator.refused");
    check(`${what} is a 403 from all of it, each with a row in the trail`,
          all(got, 403) && after.length === rows + mine.length && after.at(-1)?.actorEmail === BY && !JSON.stringify(after).includes(who), codes(got));
  }
  check("nothing of all that did anything", (await statusOf(box.id)) === "Requested" && (await db.printerConfirmation.count()) === 0 &&
        (await printer("/_seen")).connections === 0 && (await db.slicedFile.count()) === 0);

  // ------------------------------------------------------------------
  section("approving");
  check("a body that asks for more is refused", (await tool("POST", `${here}/approve`, { status: "Printing" })).status === 400);
  const rush = await Promise.all(Array.from({ length: 5 }, () => tool("POST", `${here}/approve`)));
  const moves = await trail("story.status_changed", storyRef(box.id));
  check("five at once accept it once", all(rush, 200) && rush.filter((r) => r.body.moved).length === 1 && (await statusOf(box.id)) === "Accepted" && moves.length === 1, codes(rush));
  check("the trail names the admin, and the token", moves[0]?.actorId === second.id && moves[0].actorEmail === second.email && via(moves[0]) === BY, JSON.stringify(moves[0]));
  check("the requester is told, as for a press in the browser",
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: box.id, text: { contains: "Kwame" } } })) === 1);
  const again = await tool("POST", `${here}/approve`);
  check("asked again after a lost answer, it stays accepted and does not move on",
        again.status === 200 && again.body.moved === null && again.body.request.status === "Accepted" && (await statusOf(box.id)) === "Accepted", again.text);
  for (const status of ["Printing", "Done", "Declined"]) {
    const t = await ticket(`Is ${status}`, status);
    const r = await tool("POST", `requests/${t.id}/approve`);
    const row = (await trail("operator.refused", storyRef(t.id))).at(-1);
    check(`one that is ${status} is refused, with a row`, r.status === 409 && (await statusOf(t.id)) === status && row?.actorId === second.id && via(row) === BY, r.text);
  }
  check("one there is none of", (await tool("POST", "requests/999999/approve")).status === 404 && (await tool("POST", "requests/99999999999/approve")).status === 404);
  for (let i = 0; i < 4; i++) {
    const t = await ticket(`Race ${i}`, "Requested");
    await Promise.all([tool("POST", `requests/${t.id}/approve`), ruben.send("POST", `/api/stories/${t.id}/advance`), tool("POST", `requests/${t.id}/approve`)]);
    const rows = (await trail("story.status_changed", storyRef(t.id))).map((e) => (e.detail as { from: string }).from);
    // The browser's press may have come second, and then it is the next step.
    check(`beside the browser (${i + 1}): no step is taken twice or back`, new Set(rows).size === rows.length &&
          (await statusOf(t.id)) === (rows.length === 2 ? "Printing" : "Accepted"), rows.join());
  }

  // ------------------------------------------------------------------
  section("the sliced file, and somebody's look at it");
  check("the tool has to give the file's digest", (await tool("POST", `${here}/sliced`, { filename: "a.goo", size: file.length, modelSha256: box.model })).status === 400);
  const wrongModel = await tool("POST", `${here}/sliced`, { filename: "a.goo", size: file.length, modelSha256: "0".repeat(64), sha256: sha256(file) });
  check("one sliced from another model is refused", wrongModel.status === 409, wrongModel.text);
  const attached = await attach(box, file);
  check("it is attached, unchecked, and says who and how",
        attached.status === 200 && attached.body.sliced.checked === null && attached.body.sliced.sentBy === "Kwame Mensah (operator token)", attached.text);
  const checkPath = `${here}/sliced/check`;
  check("a check has to be said in as many words",
        all(await Promise.all([{ sha256: sha256(file) }, { sha256: sha256(file), lookedThrough: false }, { sha256: sha256(file), lookedThrough: "yes" },
                               { lookedThrough: true }, { sha256: sha256(file), lookedThrough: true, start: true }].map((b) => tool("POST", checkPath, b))), 400));
  check("and of the file that is there", (await tool("POST", checkPath, { sha256: "1".repeat(64), lookedThrough: true })).status === 409);
  check("none of these checked it", (await tool("GET", `${here}/sliced`)).body.sliced.checked === null);
  const checked = await checkIt(box.id, file);
  const checkedRow = (await trail("sliced.checked")).at(-1);
  check("said so, it is checked by them, with the tool named",
        checked.body?.sliced?.checked?.by === "Kwame Mensah (operator token)" && checkedRow?.actorId === second.id && via(checkedRow) === BY, checked.text);
  const whole = await tool("GET", here);
  check("the ticket can be read with both", whole.body?.request?.id === box.id && whole.body.files.sliced.sha256 === sha256(file) && whole.body.files.modelSha256 === box.model, whole.text);

  // ------------------------------------------------------------------
  section("the plate, by somebody's word");
  await fresh();
  const { confirmedAt: _, ...noTime } = looked();
  for (const [what, body] of Object.entries<Record<string, unknown>>({
    "without the plate": { ...looked(), plateEmpty: undefined }, "without the resin": { ...looked(), resinReady: undefined },
    "without the tank": { ...looked(), tankReady: undefined }, "with one of them false": { ...looked(), tankReady: false },
    "with one of them only like true": { ...looked(), plateEmpty: "true" }, "with nothing": {},
    "without when": noTime, "with a time in no zone": { ...looked(), confirmedAt: looked().confirmedAt.slice(0, 19) },
    "with a look from six minutes ago": looked(6 * 60_000), "with one from in ten minutes": looked(-10 * 60_000), "with no date at all": { ...looked(), confirmedAt: "now" },
    "with a start in the same breath": { ...looked(), start: true, sha256: sha256(file) },
  })) {
    const r = await ready(body);
    check(`${what}: refused`, r.status === 400 && (await db.printerConfirmation.count()) === 0, `${r.status} ${r.text}`);
  }
  const notSaid = (await trail("print.refused")).filter((e) => (e.detail as { what?: string }).what === "confirm");
  check("a refusal is in the trail, with who and the token", notSaid.length >= 10 && notSaid.every((e) => e.actorId === second.id && via(e) === BY), String(notSaid.length));
  await set({ machine: [1], printStatus: 3 });
  check("and refused while the printer prints, as in the browser", (await ready()).status === 409);
  await fresh();
  const when = looked(60_000);
  const yes = await ready(when);
  const yesRow = (await trail("printer.confirmed")).at(-1);
  check("all three and when: it counts for half an hour from their look",
        yes.status === 201 && yes.body.confirmation.by === "Kwame Mensah (operator token)" &&
        Date.parse(yes.body.confirmation.expiresAt) === Date.parse(when.confirmedAt) + 30 * 60_000, yes.text);
  const yesDetail = yesRow?.detail as { checked: string[]; confirmedAt: string } | undefined;
  check("the trail has the three, who, when and the token", yesRow?.actorId === second.id && via(yesRow) === BY &&
        yesDetail?.checked.length === 3 && yesDetail.confirmedAt === when.confirmedAt, JSON.stringify(yesRow));
  check("nothing was started by it", (await starts()) === 0 && (await db.printStart.count()) === 0);

  // ------------------------------------------------------------------
  section("a look from before the last print");
  const MIN = 60_000;
  type Last = { beganAgo?: number; before?: Record<string, unknown>; after?: Record<string, unknown> };
  /** One print from the printer's own screen, over by now, and then somebody's look passed on. */
  async function lookAfter({ beganAgo = 180, before = {}, after = {} }: Last, ago = 4 * MIN) {
    await fresh();
    await set(before);
    await printer("/_touch", { done: true, beganAgo });
    await set(after);
    return ready(looked(ago));
  }
  async function noGood(what: string, last: Last, words: RegExp, status = 409, ago?: number) {
    const r = await lookAfter(last, ago);
    const row = (await trail("print.refused")).at(-1);
    check(what, r.status === status && words.test(r.body?.error ?? "") && (await db.printerConfirmation.count()) === 0 &&
          row?.actorId === second.id && via(row) === BY, `${r.status} ${r.text}`);
  }
  const SINCE = /since they looked/, UNSURE = /cannot be told/;
  await noGood("something was started at its own screen after they looked, and is over: refused", {}, SINCE);
  await noGood("so it is when it was stopped", { after: { printStatus: 8 } }, SINCE);
  await noGood("so it is when that began a minute before they looked: too close to tell", { beganAgo: 5 * 60 }, SINCE);
  const longAgo = await lookAfter({ beganAgo: 3_600 });
  check("one that began an hour ago is no reason", longAgo.status === 201, longAgo.text);
  for (const [what, clock] of [["five hours behind", -5 * 3_600], ["nine hours ahead", 9 * 3_600]] as const) {
    await noGood(`a printer whose clock is ${what}: refused all the same`, { before: { clock } }, SINCE);
    const fine = await lookAfter({ beganAgo: 3_600, before: { clock } });
    check("  and the one from an hour ago still is no reason", fine.status === 201, fine.text);
  }
  await noGood("a printer that does not say what time it has: refused", { beganAgo: 3_600, after: { clock: null } }, UNSURE);
  await noGood("one that gives the time in another unit than its prints: refused", { after: { clockInMs: true } }, UNSURE);
  await noGood("one whose clock was put back since: refused", { beganAgo: 3_600, after: { clock: -7_200 } }, UNSURE);
  await noGood("one that had no time yet when it printed: refused", { beganAgo: 1_700_000_000 }, UNSURE);
  const [screen] = (await printer("/_seen")).state.history as string[];
  const kept = { name: "from-the-screen.goo", md5: "", status: 1, layer: 0 };
  await noGood("one that does not say when the print began: refused", { after: { taskId: screen, history: [screen], tasks: { [screen!]: kept } } }, UNSURE);
  await noGood("one that reports a last print it has no record of: refused", { beganAgo: 3_600, after: { taskId: "unheard-of" } }, UNSURE);
  await noGood("one that does not answer about its prints: refused", { beganAgo: 3_600, after: { mute: [321] } }, /did not answer/, 502);
  await fresh();
  await printer("/_touch", { done: true, beganAgo: 180 });
  for (let i = 0; i < 60; i++) await printer("/_touch", { done: true, beganAgo: 7_200 });
  const { history: many } = (await printer("/_seen")).state as { history: string[] };
  const atTheEnd = await ready(looked(4 * MIN));
  await set({ history: [...many].reverse() });
  const atTheFront = await ready(looked(4 * MIN));
  check("among many, whichever end of the list it is at", [atTheEnd, atTheFront].every((r) => r.status === 409 && SINCE.test(r.body.error)), `${atTheEnd.text} ${atTheFront.text}`);
  const [recent, ...olds] = [...many].reverse();
  const middle = [...olds.slice(0, 30), recent!, ...olds.slice(30)];
  await set({ history: middle });
  const inTheMiddle = await ready(looked(4 * MIN));
  check("and in the middle of it", inTheMiddle.status === 409 && SINCE.test(inTheMiddle.body.error) && (await db.printerConfirmation.count()) === 0, inTheMiddle.text);
  const { tasks: dated } = (await printer("/_seen")).state as { tasks: Record<string, object> };
  await set({ tasks: { ...dated, [recent!]: { ...dated[recent!], began: undefined } } });
  const undated = await ready(looked(4 * MIN));
  check("one in the middle that has no time: refused", undated.status === 409 && UNSURE.test(undated.body.error), undated.text);
  await set({ tasks: { ...dated, [recent!]: { ...dated[recent!], began: Math.floor(Date.now() / 1000) - 7_200 } } });
  const allOld = await ready(looked(4 * MIN));
  check("when all of them are from before, a long list is no reason", allOld.status === 201, allOld.text);
  await set({ tasks: dated });
  const lateMiddle = await start(box.id, file);
  check("asked again at the start, one in the middle stops that too",
        lateMiddle.status === 409 && SINCE.test(lateMiddle.body.error) && (await starts()) === 0 && (await live()) === 0, lateMiddle.text);
  await fresh();
  const endless = Array.from({ length: 401 }, (_, i) => `old-${i}`);
  await set({ history: endless, taskId: endless[0], tasks: Object.fromEntries(endless.map((id) => [id, { ...kept, began: Math.floor(Date.now() / 1000) - 7_200 }])) });
  const tooMany = await ready(looked(4 * MIN));
  check("a list too long to ask about all of it: refused", tooMany.status === 409 && UNSURE.test(tooMany.body.error), tooMany.text);

  await lookAfter({ beganAgo: 3_600, after: { clock: null } });
  const byHandNow = await ruben.send("POST", "/api/printer/ready", { plateEmpty: true, resinReady: true, tankReady: true });
  check("somebody at the button looks now, by our clock, and needs none of the printer's", byHandNow.status === 201, byHandNow.text);
  await db.printerConfirmation.updateMany({ data: { createdAt: new Date(Date.now() - 20 * MIN) } });
  check("and what the printer had printed by then is no question for the tool either", (await ready(looked(4 * MIN))).status === 201);
  await set({ history: [], taskId: "" });
  check("a list that was emptied since is", UNSURE.test((await ready(looked(4 * MIN))).body?.error ?? ""));

  await fresh();
  await printer("/_touch", { done: true, beganAgo: 3_600 });
  await ready(looked(4 * MIN));
  await printer("/_age", { seconds: -3_500 });
  const corrected = await start(box.id, file);
  check("asked again at the start: what the printer now dates after the look stops it",
        corrected.status === 409 && SINCE.test(corrected.body.error) && (await starts()) === 0 && (await live()) === 0, corrected.text);

  // ------------------------------------------------------------------
  section("not started");
  async function refusedFor(what: string, spoil: () => Promise<unknown>, words: RegExp, unspoil?: () => Promise<unknown>) {
    await fresh();
    await ready();
    await spoil();
    const r = await start(box.id, file);
    const row = (await trail("print.refused")).at(-1);
    check(what, r.status === 409 && words.test(r.body?.error ?? "") && (await starts()) === 0 && (await statusOf(box.id)) === "Accepted" &&
          row?.actorId === second.id && via(row) === BY && words.test(JSON.stringify(row.detail)), `${r.status} ${r.text} ${JSON.stringify(row)}`);
    await unspoil?.();
  }
  await refusedFor("nobody confirmed the plate", () => db.printerConfirmation.deleteMany(), /Nobody has confirmed/);
  await refusedFor("the confirmation has expired", () => db.printerConfirmation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } }), /30 minutes old/);
  await refusedFor("the confirmation was used", () => db.printerConfirmation.updateMany({ data: { spentAt: new Date() } }), /was used/);
  await refusedFor("something was printed since", () => printer("/_touch", { done: true }), /has printed/);
  await refusedFor("the printer is printing", () => set({ machine: [1], printStatus: 3 }), /is printing/);
  await refusedFor("the printer reports an error", () => set({ error: 9 }), /error \(9\)/);
  await refusedFor("the printer is off", () => set({ offline: true }), /did not answer/);
  const slicedRow = await db.slicedFile.findFirstOrThrow({ where: { storyId: box.id, removedAt: null } });
  await refusedFor("nobody has checked the file", () => db.slicedFile.update({ where: { id: slicedRow.id }, data: { checkedAt: null } }), /Nobody has checked/,
    () => db.slicedFile.update({ where: { id: slicedRow.id }, data: { checkedAt: slicedRow.checkedAt } }));
  const other = await ticket("Another model");
  const keyOf = async (id: number) => (await db.story.findUniqueOrThrow({ where: { id } })).storageKey;
  const [model, otherModel] = [await keyOf(box.id), await keyOf(other.id)];
  await db.story.update({ where: { id: other.id }, data: { storageKey: "aside" } });
  await refusedFor("the slice is stale: the model is another one now", () => db.story.update({ where: { id: box.id }, data: { storageKey: otherModel } }), /model has changed/);
  await db.story.update({ where: { id: box.id }, data: { storageKey: model } });
  await db.story.update({ where: { id: other.id }, data: { storageKey: otherModel } });
  await fresh();
  await ready();
  check("another file than the one attached", (await start(box.id, goo({ seed: 9 }))).status === 409);
  const loose = await Promise.all([{ sha256: sha256(file) }, { requestId: randomUUID() }, { sha256: sha256(file), requestId: "short" },
    { sha256: sha256(file), requestId: 7 }, { sha256: sha256(file), requestId: randomUUID(), ...looked() }].map((b) => tool("POST", `${here}/print`, b)));
  check("no file, no name for the start, or a confirmation along with it", all(loose, 400), codes(loose));
  check("none of that used the confirmation up", (await starts()) === 0 && (await live()) === 1);

  // ------------------------------------------------------------------
  section("started, and asked for twice");
  const name = randomUUID();
  await set({ pieceDelayMs: 600 });
  const burst = await Promise.all(Array.from({ length: 4 }, () => start(box.id, file, name)));
  check("four at once under one name are one start", all(burst, 202) && burst.every((r) => r.body.start.state === "sending") && (await db.printStart.count()) === 1, burst.map((r) => r.text).join("\n"));
  const reused = await start(other.id, file, name);
  check("the name does not do for another ticket", reused.status === 409 && /another start/.test(reused.body.error), reused.text);
  const printing = await until(box.id, ["printing", "failed", "unknown"]);
  check("it prints, and the ticket is Printing", printing.body.start?.state === "printing" && (await statusOf(box.id)) === "Printing", printing.text);
  const replay = await start(box.id, file, name);
  check("asked again after a lost answer: the same start, and no second one",
        replay.status === 200 && replay.body.start.taskId === printing.body.start.taskId && (await starts()) === 1 && (await db.printStart.count()) === 1, replay.text);
  const rows = await Promise.all(["print.requested", "print.commanded", "print.started"].map(async (a) => (await trail(a, storyRef(box.id))).at(-1)));
  check("each step's row has the admin and the token", rows.every((r) => r?.actorId === second.id && via(r) === BY), JSON.stringify(rows));
  await printer("/_end");
  const soon = await ready(looked(4 * MIN));
  check("a look from before that start does not count again once it is over", soon.status === 409 && SINCE.test(soon.body.error) && (await live()) === 0, soon.text);
  // Now only our own record of the start tells.
  await printer("/_age", { seconds: 3_600 });
  const stale = await ready({ ...when, confirmedAt: new Date(Date.now() - 60_000).toISOString() });
  check("  nor by our own record of it, when the printer has the time wrong", stale.status === 409 && /since they looked/.test(stale.body.error) && (await live()) === 0, stale.text);
  await pause(50);
  check("a new look does", (await ready()).status === 201);
  const late = await start(box.id, file, name);
  check("and the old request still starts nothing", late.status === 200 && (await starts()) === 1 && (await live()) === 1, late.text);

  const next = await ticket("Shelf pin");
  const pin = goo({ seed: 5, layers: 5 });
  await attach(next, pin);
  await checkIt(next.id, pin);
  await attach(other, pin);
  await checkIt(other.id, pin);
  await fresh();
  await ready();
  await set({ onFile: "wrong-md5" });
  const failing = randomUUID();
  await start(next.id, pin, failing);
  const failed = await until(next.id, ["printing", "failed", "unknown"]);
  await set({ onFile: "keep" });
  const retried = await start(next.id, pin, failing);
  await pause(2_500);
  check("one that failed is not tried again under its name",
        failed.body.start.state === "failed" && retried.status === 200 && retried.body.start.state === "failed" && (await starts()) === 0 && (await live()) === 1, retried.text);

  await set({ onStart: "lost" });
  const lostName = randomUUID();
  await start(next.id, pin, lostName);
  for (let i = 0; i < 100 && (await db.printStart.findUniqueOrThrow({ where: { requestId: lostName } })).state !== "unknown"; i++) await pause(200);
  const unsure = await start(next.id, pin, lostName);
  const otherName = await start(next.id, pin);
  check("the printer's answer is lost: asking again sends nothing, under that name or another",
        unsure.status === 202 && unsure.body.start.state === "unknown" && otherName.status === 409 && (await starts()) === 1, `${unsure.text} ${otherName.text}`);
  await pause(1_000);
  const found = await until(next.id, ["printing", "failed"], 25_000);
  check("reading the printer settles it", found.body.start.state === "printing" && (await statusOf(next.id)) === "Printing" && (await starts()) === 1, found.text);
  await db.story.update({ where: { id: next.id }, data: { status: "Accepted" } });

  // ------------------------------------------------------------------
  section("two at once");
  await fresh();
  await ready();
  const two = await Promise.all([start(next.id, pin), start(other.id, pin, randomUUID(), admin.id), start(next.id, pin), start(other.id, pin)]);
  check("two tools on two tickets: one goes through", codes(two) === "202 409 409 409", codes(two));
  const winner = (await db.printStart.findFirstOrThrow({ where: { state: { not: "failed" } } })).storyId;
  await until(winner, ["printing", "failed", "unknown"]);
  check("  one command, one ticket moved", (await starts()) === 1 && (await statusOf(winner)) === "Printing" && (await statusOf(winner === next.id ? other.id : next.id)) === "Accepted");
  await db.story.updateMany({ where: { id: { in: [next.id, other.id] } }, data: { status: "Accepted" } });
  await fresh();
  await ready();
  const press = () => ruben.send("POST", `/api/stories/${next.id}/print`, { sha256: sha256(pin) });
  const mixed = await Promise.all([start(next.id, pin), press(), start(next.id, pin), press()]);
  await until(next.id, ["printing", "failed", "unknown"]);
  check("a tool and the browser on one ticket: one goes through", codes(mixed) === "202 409 409 409" && (await starts()) === 1 && (await statusOf(next.id)) === "Printing", codes(mixed));

  const named = randomUUID();
  const pressNamed = (requestId: unknown) => ruben.send("POST", `/api/stories/${other.id}/print`, { sha256: sha256(pin), requestId });
  await db.printStart.create({ data: {
    storyId: other.id, slicedFileId: (await db.slicedFile.findFirstOrThrow({ where: { storyId: other.id, removedAt: null } })).id,
    byId: admin.id, byName: admin.name, requestId: named, state: "failed", reason: "It was not to be", endedAt: new Date(),
  } });
  const repeated = await pressNamed(named);
  check("a session can name its start as well, and gets the one that ended under that name", repeated.status === 200 &&
        repeated.body.start.reason === "It was not to be" && (await starts()) === 1, repeated.text);
  check("  and a name that is none is refused", (await pressNamed("short")).status === 400);
  const described = (await ruben.send("GET", "/api/openapi.json")).body.paths["/api/stories/{id}/print"].post;
  check("  as the API document says", "requestId" in described.requestBody.content["application/json"].schema.properties &&
        "200" in described.responses && "400" in described.responses, JSON.stringify(described));
  await db.printStart.delete({ where: { requestId: named } });

  // ------------------------------------------------------------------
  section("done, for a print started from the site");
  const task = (await tool("GET", `requests/${next.id}/print`)).body.start.taskId as string;
  const finished = (id: number, taskId: string) => tool("POST", `requests/${id}/job/finished`, { taskId });
  const done = (id: number, taskId: string, more: unknown = { cameOutRight: true }) => tool("POST", `requests/${id}/job/done`, { taskId, ...(more as object) });
  async function notDone(what: string, id: number, taskId: string, words: RegExp) {
    const r = await finished(id, taskId);
    const row = (await trail("print.refused", storyRef(id))).at(-1);
    check(what, r.status === 409 && words.test(r.body.error) && (await statusOf(id)) === "Printing" && row?.actorId === second.id && via(row) === BY &&
          (row?.detail as { what?: string }).what === "finished", `${r.status} ${r.text}`);
  }
  const doubled = await tool("POST", `requests/${other.id}/job`, { filename: "x.goo", modelSha256: other.model, sha256: sha256(pin), taskId: task, layers: 5, exposureS: 2 });
  check("it cannot be attached as one from outside as well", doubled.status === 409 && /started from here/.test(doubled.body.error), doubled.text);
  await notDone("not while it is still printing", next.id, task, /still at it \(layer 0 of 5\)/);
  await notDone("not for a task that is not this ticket's", next.id, "another-task", /no such print/);
  const state = (await printer("/_seen")).state;
  await printer("/_end", { layer: 3 });
  await notDone("not when it says complete below the last layer", next.id, task, /ended at layer 3 of 5/);
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 5 });
  await notDone("not when it was stopped", next.id, task, /did not complete/);
  await printer("/_end", { printStatus: 9, taskStatus: 2, layer: 5 });
  await notDone("not when only its record tells of a fault", next.id, task, /did not complete/);
  await set({ machine: [0], printStatus: 0, layer: 0, history: [] });
  await notDone("not when it has forgotten how it ended", next.id, task, /does not say/);
  await set({ taskId: "somebody-elses", filename: "else.goo", printStatus: 9, layer: 5, layers: 5 });
  await notDone("not when it reports another file as complete", next.id, task, /reporting another print/);
  await set({ taskId: task, filename: "else.goo" });
  await notDone("nor another file under this task", next.id, task, /another file/);
  await set({ taskId: task, filename: state.filename, history: state.history, tasks: { [task]: { name: "else.goo", md5: "", status: 1, layer: 5 } } });
  await notDone("nor when its record of the task is of another file", next.id, task, /another file/);
  await set({ tasks: state.tasks, offline: true });
  await notDone("nor when it does not answer", next.id, task, /did not answer/);
  await set({ offline: false, board: "00000000000other" });
  await notDone("nor when another printer does", next.id, task, /Another printer/);
  await set({ board: BOARD });
  await printer("/_end");
  const tooSoon = await done(next.id, task);
  check("somebody's word alone does not make it Done", tooSoon.status === 409 && /not said/.test(tooSoon.body.error) && (await statusOf(next.id)) === "Printing", tooSoon.text);
  const finishes = await Promise.all([finished(next.id, task), finished(next.id, task), finished(next.id, task)]);
  check("complete at its last layer: Delivery, once, and no further", all(finishes, 200) && finishes.filter((r) => r.body.moved).length === 1 &&
        finishes.every((r) => r.body.job.state === "finished" && r.body.job.lastLayer === 5) && (await statusOf(next.id)) === "Delivery", finishes.map((r) => r.text).join("\n"));
  const step = (await trail("story.status_changed", storyRef(next.id))).at(-1);
  check("the trail has who, the token and what it means", (step?.detail as { to?: string })?.to === "Delivery" &&
        step?.actorId === second.id && via(step) === BY && /Nobody has said how it came out/.test(JSON.stringify(step.detail)), JSON.stringify(step));
  check("the trail has what the printer said", ((await trail("print.finished", storyRef(next.id))).at(-1)?.detail as { lastLayer?: number })?.lastLayer === 5);
  check("the requester is told that the printer finished, not that it is good",
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: next.id, text: { contains: "Somebody still has to look" } } })) === 1 &&
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: next.id, text: { contains: "Done" } } })) === 0);
  const adminPage = (await ruben.send("GET", `/story/${next.id}`)).text;
  check("the ticket says so to an admin, and the requester's page has none of it",
        adminPage.includes('data-print-job="finished"') && adminPage.includes("reports that for a failed print too") &&
        !/data-print-job|data-print-panel/.test((await aylaB.send("GET", `/story/${next.id}`)).text));

  for (const [what, more] of Object.entries({ "not said": {}, "said to be false": { cameOutRight: false }, "only like true": { cameOutRight: "true" }, "said with more": { cameOutRight: true, status: "Done" } })) {
    const r = await done(next.id, task, more);
    check(`not Done when "it came out right" is ${what}`, r.status === 400 && (await statusOf(next.id)) === "Delivery", r.text);
  }
  const notThat = await done(next.id, "another-task");
  check("nor for another print", notThat.status === 409 && (await statusOf(next.id)) === "Delivery", notThat.text);
  const right = await Promise.all([done(next.id, task), done(next.id, task), done(next.id, task)]);
  check("an admin saw that it came out right: Done, once", all(right, 200) && right.filter((r) => r.body.moved).length === 1 && (await statusOf(next.id)) === "Done", right.map((r) => r.text).join("\n"));
  const good = await trail("print.good", storyRef(next.id));
  const last = (await trail("story.status_changed", storyRef(next.id))).at(-1);
  check("the trail has whose word that is, once", good.length === 1 && good[0]!.actorId === second.id && via(good[0]) === BY &&
        (last?.detail as { from?: string; to?: string })?.from === "Delivery" && (last?.detail as { to?: string }).to === "Done" && via(last) === BY, JSON.stringify([good, last]));
  check("and the ticket no longer asks an admin to look at it", !(await ruben.send("GET", `/story/${next.id}`)).text.includes("data-print-job"));
  check("and the requester is told", (await db.notification.count({ where: { recipientId: ayla.id, storyId: next.id, text: { contains: "Done" } } })) === 1);
  check("asked again both change nothing", (await done(next.id, task)).body.moved === null && (await finished(next.id, task)).body.moved === null && (await statusOf(next.id)) === "Done");

  // ------------------------------------------------------------------
  section("a print sent from outside the site");
  const ext = await ticket("Desk hook", "Requested");
  await tool("POST", `requests/${ext.id}/approve`);
  const slice = { filename: "desk-hook.goo", modelSha256: ext.model, sha256: "a".repeat(64), layers: 40, layerHeightMm: 0.05, exposureS: 2.5, bottomExposureS: 30, bottomLayers: 4 };
  const job = (id: number, body: unknown) => tool("POST", `requests/${id}/job`, body);
  const seen = (id: number, taskId: string) => tool("POST", `requests/${id}/job/printing`, { taskId });
  const ended = (id: number, taskId: string, outcome: string, reason: string) => tool("POST", `requests/${id}/job/ended`, { taskId, outcome, reason });
  /** From another tool, or the printer's own screen. */
  const outside = async (filename = slice.filename, layers = slice.layers) => (await printer("/_touch", { name: filename, layers })).state.taskId as string;
  await fresh();
  const bad = await Promise.all([{ ...slice }, { ...slice, taskId: "x", layers: undefined }, { ...slice, taskId: "x", exposureS: undefined }, { ...slice, taskId: "x", sha256: "1" },
    { ...slice, taskId: "x", filename: "/local/desk-hook.goo" }, { ...slice, taskId: "a b" }, { ...slice, taskId: "x", status: "Printing" }].map((b) => job(ext.id, b)));
  check("a record with something missing, wrong or extra is refused", all(bad, 400), codes(bad));
  check("so is one of another model", (await job(ext.id, { ...slice, taskId: "x", modelSha256: "0".repeat(64) })).status === 409);
  const early = await ticket("Not yet accepted", "Requested");
  check("so is one for a ticket nobody accepted", (await job(early.id, { ...slice, modelSha256: early.model, taskId: "x" })).status === 409);
  const plain = await job(ext.id, { ...slice, taskId: "x" });
  check("a whole one is only a record: the ticket stays Accepted, and the printer is not asked",
        plain.status === 201 && plain.body.job.state === "attached" && (await statusOf(ext.id)) === "Accepted" && (await printer("/_seen")).connections === 0, plain.text);

  async function notSeen(what: string, words: RegExp, set_up: () => Promise<string>) {
    await fresh();
    const taskId = await set_up();
    const put = await job(ext.id, { ...slice, taskId });
    const r = await seen(ext.id, taskId);
    const row = (await trail("print.refused", storyRef(ext.id))).at(-1);
    check(what, put.status === 201 && r.status === 409 && words.test(r.body.error) && (await statusOf(ext.id)) === "Accepted" &&
          row?.actorId === second.id && via(row) === BY, `${put.text} ${r.status} ${r.text}`);
    return taskId;
  }
  await notSeen("not Printing when nobody confirmed the plate", /Nobody has confirmed/, () => outside());
  await notSeen("not on a confirmation that has expired", /30 minutes old/, async () => {
    await ready(); await db.printerConfirmation.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } }); return outside();
  });
  await notSeen("not on one that was used", /was used/, async () => {
    await ready(); await db.printerConfirmation.updateMany({ data: { spentAt: new Date() } }); return outside();
  });
  await notSeen("not while the printer is idle", /not printing/, async () => { await ready(); return "not-begun"; });
  await notSeen("not when it is printing another file", /something else/, async () => { await ready(); await outside("else.goo"); return "mine"; });
  check("  which uses the confirmation up, as any print does", (await live()) === 0);
  await notSeen("not when that task is another file", /something else/, async () => { await ready(); return outside("else.goo"); });
  await notSeen("not when its file has another number of layers", /41 layers/, async () => { await ready(); return outside(slice.filename, 41); });
  await notSeen("not when it is the second print since the plate was looked at", /not the first print/, async () => {
    await ready(); await printer("/_touch", { done: true }); return outside();
  });
  await notSeen("not when it was complete before anybody asked", /not printing/, async () => { await ready(); const t = await outside(); await printer("/_end"); return t; });
  await notSeen("not when the printer does not answer", /did not answer/, async () => { await ready(); const t = await outside(); await set({ offline: true }); return t; });
  await notSeen("not when the printer now dates an earlier print after their look", /since they looked/, async () => {
    await printer("/_touch", { done: true, beganAgo: 3_600 });
    await ready(looked(4 * MIN));
    await printer("/_age", { seconds: -3_500 });
    return outside();
  });
  check("  and that look does not count for anything else", (await live()) === 0);
  const paused = await notSeen("not while it is paused", /not printing it at this moment/, async () => { await ready(); const t = await outside(); await set({ printStatus: 6 }); return t; });
  await set({ printStatus: 3 });
  await notDone_attached(paused);
  async function notDone_attached(taskId: string) {
    const r = await done(ext.id, taskId);
    check("nor Done, before it was seen printing", r.status === 409 && (await statusOf(ext.id)) === "Accepted", r.text);
  }
  const at = await Promise.all([seen(ext.id, paused), seen(ext.id, paused), seen(ext.id, paused)]);
  check("printing it, on a live confirmation: Printing, once", all(at, 200) && at.filter((r) => r.body.moved).length === 1 && (await statusOf(ext.id)) === "Printing", at.map((r) => r.text).join("\n"));
  const spent = await db.printerConfirmation.findFirstOrThrow();
  check("the confirmation is spent by it", spent.spentAt !== null && (await db.printJob.findUniqueOrThrow({ where: { taskId: paused } })).confirmationId === spent.id);
  const seenRow = (await trail("print.seen", storyRef(ext.id))).at(-1);
  check("the trail has who, the token, and whose look at the plate it was", seenRow?.actorId === second.id && via(seenRow) === BY && /Kwame/.test(JSON.stringify(seenRow.detail)), JSON.stringify(seenRow));
  check("the site sent the printer no command to start", (await starts()) === 0);
  check("attached again after a lost answer it is the same one", (await job(ext.id, { ...slice, taskId: paused })).body.job?.state === "printing" && (await db.printJob.count()) === 1);
  check("but not with another file", (await job(ext.id, { ...slice, taskId: paused, sha256: "b".repeat(64) })).status === 409);
  check("nor to another ticket", (await job(other.id, { ...slice, modelSha256: other.model, taskId: paused })).status === 409);
  check("nor another print beside it", (await job(ext.id, { ...slice, taskId: "second" })).status === 409);

  section("how it ended");
  await notDone("Done is refused while it prints", ext.id, paused, /still at it/);
  check("and so is a note that it failed", (await ended(ext.id, paused, "failed", "Came off the plate")).status === 409);
  for (const [what, to] of Object.entries({ "it is pausing": { printStatus: 5 }, "it is paused": { printStatus: 6 },
    "it is paused, and the machine calls itself idle": { printStatus: 6, machine: [0] }, "it is paused for want of resin": { printStatus: 6, error: 5 } })) {
    await set(to);
    for (const outcome of ["failed", "cancelled"]) {
      const r = await ended(ext.id, paused, outcome, "The plate looked empty in the picture");
      check(`nor while ${what}: not ${outcome}`, r.status === 409 && /paused/.test(r.body.error) && (await statusOf(ext.id)) === "Printing" &&
            (await of(paused))[0]?.state === "printing", r.text);
    }
    await set({ printStatus: 3, machine: [1], error: 0 });
  }
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 12 });
  await notDone("Done is refused when it was stopped", ext.id, paused, /did not complete/);
  for (const [reason, words] of [["", /failed or was cancelled/], ["no", /failed or was cancelled/], ["x".repeat(201), /200/]] as const) {
    const r = await ended(ext.id, paused, "failed", reason);
    check(`a reason of ${reason.length} characters is refused, in words about the print`, r.status === 400 && /^reason: /.test(r.body.error) &&
          words.test(r.body.error) && !/flag/.test(r.body.error), r.text);
  }
  check("and so is a third outcome", (await ended(ext.id, paused, "done", "All good")).status === 400);

  // ------------------------------------------------------------------
  section("a failed print, and the ticket back to Accepted");
  const returns = (id: number) => trail("story.returned", storyRef(id));
  const back = (id: number) => db.notification.count({ where: { recipientId: ayla.id, storyId: id, text: { contains: "accepted again" } } });
  type Went = { from?: string; to?: string; reason?: string; taskId?: string };

  const who = (role: "client" | "admin", tool = false): Actor =>
    ({ id: "x", name: "X", email: "x@example.com", initials: "X", role, ...(tool ? { via: BY } : {}) });
  const may = (rule: () => void) => { try { rule(); return true; } catch { return false; } };
  const everyStatus = [...FLOW, "Declined"] as const;
  check("the rule: from Printing and Delivery alone, for an admin or a tool of theirs",
        [who("admin"), who("admin", true)].every((a) => everyStatus.filter((s) => may(() => assertPrintReturn(a, s))).join() === "Printing,Delivery"));
  check("  and for nobody else", everyStatus.every((s) => !may(() => assertPrintReturn(who("client"), s))));
  check("  the flow itself still has no step back", FLOW.every((from, i) => FLOW.slice(0, i + 1).every((to) => !may(() => assertTransition(who("admin"), from, to)))));

  // The trail refuses the row, as if the database had failed there.
  await db.$executeRawUnsafe(`CREATE FUNCTION no_return() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not now'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER no_return BEFORE INSERT ON "auditEvent" FOR EACH ROW WHEN (NEW."action" = 'story.returned') EXECUTE FUNCTION no_return()`);
  const halfway = await ended(ext.id, paused, "failed", "Came off the plate at layer 12").finally(() =>
    db.$executeRawUnsafe(`DROP FUNCTION no_return() CASCADE`));
  check("without its row in the trail nothing of it happens", halfway.status === 500 && (await statusOf(ext.id)) === "Printing" &&
        (await of(paused))[0]?.state === "printing" && (await trail("print.failed", storyRef(ext.id))).length === 0 &&
        (await back(ext.id)) === 0, halfway.text);

  /** Asks, and while that waits for the ticket something changes. */
  async function meanwhile(id: number, ask: () => Promise<Answer>, change: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<Answer> {
    let asked: Promise<Answer> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "story" WHERE "id" = ${id} FOR UPDATE`;
      asked = ask();
      let waits = 0;
      for (let i = 0; i < 60 && !waits; i++) {
        await pause(50);
        [{ n: waits }] = await db.$queryRaw<[{ n: number }]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "query" LIKE '%"story"%'` as [{ n: number }];
      }
      await change(tx);
    }, { timeout: 15_000 });
    return asked!;
  }
  const failNow = () => ended(ext.id, paused, "failed", "Came off the plate at layer 12");
  const demoted = await meanwhile(ext.id, failNow, (tx) => tx.user.update({ where: { id: second.id }, data: { role: "client" } }));
  await db.user.update({ where: { id: second.id }, data: { role: "admin" } });
  check("nor when whoever said so is no admin any more by then", demoted.status === 409 && (await statusOf(ext.id)) === "Printing", demoted.text);

  const moved = await meanwhile(ext.id, failNow, (tx) => tx.story.update({ where: { id: ext.id }, data: { status: "Done" } }));
  check("nor when somebody has moved the ticket on by then", moved.status === 409 && (await statusOf(ext.id)) === "Done" && (await returns(ext.id)).length === 0, moved.text);
  await db.story.update({ where: { id: ext.id }, data: { status: "Printing" } });

  const notes = await Promise.all(Array.from({ length: 3 }, () => ended(ext.id, paused, "failed", "Came off the plate at layer 12")));
  const note = notes.find((r) => r.body?.moved);
  check("a failed print is noted, and the ticket is Accepted again, once", all(notes, 200) && notes.filter((r) => r.body.moved).length === 1 &&
        note?.body.moved.from === "Printing" && note.body.moved.to === "Accepted" && notes.every((r) => r.body.job.state === "failed") &&
        (await statusOf(ext.id)) === "Accepted", notes.map((r) => r.text).join("\n"));
  const noteRows = await trail("print.failed", storyRef(ext.id));
  check("the trail has the print, with who, the token and why", noteRows.length === 1 && noteRows[0]!.actorId === second.id && via(noteRows[0]) === BY &&
        /layer 12/.test(JSON.stringify(noteRows[0]!.detail)), JSON.stringify(noteRows));
  const wentBack = await returns(ext.id);
  const went = wentBack[0]?.detail as Went | undefined;
  check("and the step back in a row of its own", wentBack.length === 1 && went?.from === "Printing" && went.to === "Accepted" && went.taskId === paused &&
        /layer 12/.test(went.reason ?? "") && wentBack[0]!.actorId === second.id && via(wentBack[0]) === BY, JSON.stringify(wentBack));
  check("the requester is told once, and not why", (await back(ext.id)) === 1 &&
        (await db.notification.count({ where: { recipientId: ayla.id, storyId: ext.id, text: { contains: "layer 12" } } })) === 0);
  check("the ticket shows it", (await ruben.send("GET", `/story/${ext.id}`)).text.includes("Came off the plate at layer 12"));
  await printer("/_end");
  const noLonger = [await finished(ext.id, paused), await done(ext.id, paused), await seen(ext.id, paused)];
  check("a print that was noted as failed moves nothing any more, whatever the printer says", all(noLonger, 409) && (await statusOf(ext.id)) === "Accepted", codes(noLonger));

  const second0 = await outside();
  await job(ext.id, { ...slice, taskId: second0 });
  const unlooked = await seen(ext.id, second0);
  check("the look that the failed one used does not count for the next", unlooked.status === 409 && /was used/.test(unlooked.body.error) && (await statusOf(ext.id)) === "Accepted", unlooked.text);
  await printer("/_end");
  await printer("/_age", { seconds: 3_600 });
  await pause(50);
  check("the next try needs its own look at the plate", (await ready()).status === 201);
  const second1 = await outside();
  await job(ext.id, { ...slice, taskId: second1 });
  const third = await seen(ext.id, second1);
  check("and is followed on the same ticket", third.status === 200 && third.body.job.state === "printing" && third.body.moved?.to === "Printing" && (await statusOf(ext.id)) === "Printing", third.text);
  const nowOn = (await ruben.send("GET", `/story/${ext.id}`)).text;
  check("which no longer shows the failure before it", nowOn.includes('data-print-job="printing"') && !nowOn.includes("Came off the plate"));
  await printer("/_end");
  await outside("somebody-elses.goo", 7);
  const byRecord = await finished(ext.id, second1);
  check("another print since: its record of this one is enough", byRecord.status === 200 && byRecord.body.moved?.to === "Delivery" && (await statusOf(ext.id)) === "Delivery", byRecord.text);
  const once = (await trail("print.finished", storyRef(ext.id))).length;
  await finished(ext.id, second1);
  check("asked again it changes nothing", once === 1 && (await trail("print.finished", storyRef(ext.id))).length === 1);
  const bent = await ended(ext.id, second1, "failed", "Complete, it said. The plate was empty");
  check("the printer said complete and somebody sees that it failed: from Delivery too, with the layer it claimed",
        bent.body?.job?.state === "failed" && bent.body.job.lastLayer === 40 && bent.body.moved?.from === "Delivery" && (await statusOf(ext.id)) === "Accepted" &&
        (await trail("print.failed", storyRef(ext.id))).length === 2 && ((await returns(ext.id)).at(-1)?.detail as Went).from === "Delivery" && (await back(ext.id)) === 2, bent.text);
  const never = await done(ext.id, second1);
  check("  and then no word makes it Done", never.status === 409 && /is failed/.test(never.body.error) && (await statusOf(ext.id)) === "Accepted", never.text);
  const byWord = (await ruben.send("GET", `/story/${ext.id}`)).text;
  check("  the ticket shows that it failed", byWord.includes('data-print-job="failed"') && byWord.includes("The plate was empty"));

  const finishedOne = await ticket("Drawer knob", "Printing");
  await fresh();
  await ready();
  const knob = await outside();
  await job(finishedOne.id, { ...slice, modelSha256: finishedOne.model, taskId: knob });
  await seen(finishedOne.id, knob);
  await printer("/_end");
  await finished(finishedOne.id, knob);
  await done(finishedOne.id, knob);
  const tooLate = await ended(finishedOne.id, knob, "failed", "It broke a week later");
  check("one that is Done stays so", tooLate.status === 409 && (await statusOf(finishedOne.id)) === "Done" && (await returns(finishedOne.id)).length === 0, tooLate.text);

  section("a failed print that was started here, and the next start");
  const redo = await ticket("Lamp foot");
  await attach(redo, pin);
  await checkIt(redo.id, pin);
  await fresh();
  await ready();
  await start(redo.id, pin);
  const try1 = (await until(redo.id, ["printing", "failed", "unknown"])).body.start.taskId as string;
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 2 });
  const stopped = await ended(redo.id, try1, "cancelled", "Stopped at the second layer");
  check("a cancelled one is Accepted again as well", stopped.body?.job?.state === "cancelled" && stopped.body.moved?.to === "Accepted" && (await statusOf(redo.id)) === "Accepted", stopped.text);
  const straight = await start(redo.id, pin);
  check("it cannot be started again on the look that was used", straight.status === 409 && /was used/.test(straight.body.error) && (await starts()) === 1, straight.text);
  const waiting = (await ruben.send("GET", `/story/${redo.id}`)).text;
  check("  and the ticket goes on saying how the last one ended", waiting.includes('data-print-job="cancelled"') && waiting.includes("Stopped at the second layer"));
  await printer("/_age", { seconds: 3_600 });
  await pause(50);
  await ready();
  const try2 = await start(redo.id, pin);
  const on2 = await until(redo.id, ["printing", "failed", "unknown"]);
  check("after a new look it can, with the same file", try2.status === 202 && on2.body.start?.state === "printing" && (await starts()) === 2 && (await statusOf(redo.id)) === "Printing", `${try2.text} ${on2.text}`);
  const shown2 = (await ruben.send("GET", `/story/${redo.id}`)).text;
  check("  and the old notice gives way to the new print", on2.body.job === null && !shown2.includes("data-print-job") && !shown2.includes("Stopped at the second layer"), JSON.stringify(on2.body.job));
  await db.story.update({ where: { id: redo.id }, data: { status: "Delivery" } });
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 2 });
  const handMoved = await ended(redo.id, on2.body.start.taskId, "failed", "Somebody had moved it on already");
  check("one that somebody moved on by hand comes back too", handMoved.body?.moved?.from === "Delivery" && (await statusOf(redo.id)) === "Accepted", handMoved.text);

  await fresh();
  const byButton = await ticket("Moved by hand");
  await job(byButton.id, { ...slice, modelSha256: byButton.model, taskId: "never-seen" });
  const notice = async () => /data-print-job="(\w+)"/.exec((await ruben.send("GET", `/story/${byButton.id}`)).text)?.[1] ?? null;
  const beforeMove = await notice();
  await db.story.update({ where: { id: byButton.id }, data: { status: "Delivery" } });
  check("one that was never seen printing is not shown once somebody moved the ticket on", beforeMove === "attached" && (await notice()) === null, String(beforeMove));
  const cancelled = await ticket("Coat peg", "Printing");
  await ready();
  const peg = await outside();
  await job(cancelled.id, { ...slice, modelSha256: cancelled.model, taskId: peg });
  await seen(cancelled.id, peg);
  await set({ offline: true });
  const inTheDark = await ended(cancelled.id, peg, "cancelled", "Out of resin");
  check("a cancelled one can be noted with the printer off", inTheDark.body?.job?.state === "cancelled" && (await statusOf(cancelled.id)) === "Accepted", inTheDark.text);
  await set({ offline: false });
  await fresh();
  const hers = await ticket("Coat hook");
  await ready();
  const hung = await outside();
  await job(hers.id, { ...slice, modelSha256: hers.model, taskId: hung });
  await seen(hers.id, hung);
  for (const [what, mute, state] of [["the details of its prints", 321, {}], ["the list of its prints", 320, {}], ["that list, with the print paused", 320, { printStatus: 6 }]] as const) {
    await set({ mute: [mute], ...state });
    const unsure = await ended(hers.id, hung, "failed", "It looks wrong");
    check(`a printer that keeps back ${what} can still say that it is not over`, unsure.status === 409 && (await statusOf(hers.id)) === "Printing", unsure.text);
  }
  await set({ mute: [], printStatus: 3 });
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 2 });
  await outside("else.goo");
  await set({ printStatus: 6 });
  check("and one that failed while the printer has another print paused",
        (await ended(hers.id, hung, "failed", "Came off the plate")).body?.moved?.to === "Accepted");

  // ------------------------------------------------------------------
  section("attached by mistake");
  await fresh();
  const [wrong, meant] = [await ticket("Left bracket"), await ticket("Right bracket")];
  const put = (t: { id: number; model: string }, taskId: string, more: object = {}) => job(t.id, { ...slice, modelSha256: t.model, taskId, ...more });
  await put(wrong, "task-a");
  await put(wrong, "task-b");
  const returned = await put(wrong, "task-a");
  check("one that was replaced can be attached again", returned.status === 201 && returned.body.job.state === "attached" &&
        (await of("task-a")).length === 1 && (await of("task-b"))[0]?.state === "replaced", returned.text);
  const fixed = await put(wrong, "task-a", { layers: 41 });
  check("a wrong number of layers can be put right", fixed.status === 201 && fixed.body.job.about.layers === 41 && (await of("task-a")).length === 1, fixed.text);
  const finer = await put(wrong, "task-a", { layers: 41, bottomLayers: 6 });
  check("and so can a figure that need not be given", finer.status === 201 && finer.body.job.about.bottomLayers === 6 && finer.body.job.about.layers === 41 &&
        (await of("task-a")).length === 1, finer.text);
  const fewer = await put(wrong, "task-a", { layers: 41, bottomLayers: undefined });
  check("or left out after all", fewer.status === 201 && fewer.body.job.about.bottomLayers == null && (await of("task-a")).length === 1, fewer.text);
  const [asItWas] = await of("task-a");
  await put(wrong, "task-a", { layers: 41, bottomLayers: undefined });
  check("the same figures again leave the record as it is", (await of("task-a"))[0]?.id === asItWas?.id);
  const taken = await put(meant, "task-a");
  const takenRow = (await trail("print.attached", storyRef(meant.id))).at(-1);
  check("on the wrong ticket: it goes to the right one, and is on that alone", taken.status === 201 && (await of("task-a")).map((j) => j.storyId).join() === String(meant.id) &&
        !(await ruben.send("GET", `/story/${wrong.id}`)).text.includes("data-print-job"), taken.text);
  check("  with the ticket it was on in the trail", (takenRow?.detail as { takenFrom?: string })?.takenFrom === storyRef(wrong.id), JSON.stringify(takenRow));
  check("  which cannot be moved by it any more", (await seen(wrong.id, "task-a")).status === 409);
  for (const status of ["Printing", "Delivery"] as const) {
    await db.story.update({ where: { id: meant.id }, data: { status } });
    const r = await put(wrong, "task-a");
    check(`not from a ticket that is ${status}: somebody may have moved it for this very print`, r.status === 409 && r.body.error.includes(storyRef(meant.id)) &&
          (await of("task-a"))[0]?.storyId === meant.id, r.text);
  }
  await db.story.update({ where: { id: meant.id }, data: { status: "Done" } });
  check("one that is Done has no more use for it", (await put(wrong, "task-a")).status === 201 && (await of("task-a"))[0]?.storyId === wrong.id);
  await db.story.update({ where: { id: meant.id }, data: { status: "Accepted" } });

  await put(wrong, "task-d");
  const byHandThen = await meanwhile(wrong.id, () => put(meant, "task-d"), (tx) => tx.story.update({ where: { id: wrong.id }, data: { status: "Printing" } }));
  check("nor from one that is being moved on at that moment", byHandThen.status === 409 && (await of("task-d"))[0]?.storyId === wrong.id, byHandThen.text);
  await db.story.update({ where: { id: wrong.id }, data: { status: "Accepted" } });
  const goneThen = await meanwhile(wrong.id, () => put(meant, "task-d"), (tx) => tx.printJobTicket.updateMany({ where: { job: { taskId: "task-d" } }, data: { storyId: other.id } }));
  check("nor when it went to a third one meanwhile", goneThen.status === 409 && /same moment/.test(goneThen.body.error) && (await of("task-d"))[0]?.storyId === other.id, goneThen.text);

  await ready();
  const real = await outside();
  await put(wrong, real);
  const tornAway = await meanwhile(wrong.id, () => seen(wrong.id, real), (tx) => tx.printJob.delete({ where: { taskId: real } }));
  check("a record that is taken away while the printer is asked about it moves nothing", tornAway.status === 409 && (await statusOf(wrong.id)) === "Accepted" && (await live()) === 1, tornAway.text);
  await put(wrong, real);
  await put(meant, real);
  const credited = await seen(meant.id, real);
  check("and the print it is counts for the right one", credited.body?.moved?.to === "Printing" && (await statusOf(wrong.id)) === "Accepted", credited.text);
  check("once it was seen printing it stays where it is", (await put(wrong, real)).status === 409 && (await of(real))[0]?.storyId === meant.id);
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 2 });
  await ended(meant.id, real, "failed", "Came off the plate");
  check("  and when it has failed", (await put(wrong, real)).status === 409 && (await of(real))[0]?.storyId === meant.id);

  for (let i = 0; i < 6; i++) {
    await fresh();
    await db.story.updateMany({ where: { id: { in: [wrong.id, meant.id] } }, data: { status: "Accepted" } });
    await ready();
    const t = await outside();
    await put(wrong, t);
    await put(meant, "task-c");
    const all4 = await Promise.all([seen(wrong.id, t), put(meant, t), put(wrong, "task-c"), seen(meant.id, t)]);
    const row = (await of(t))[0];
    const on = [];
    for (const { id } of [wrong, meant]) if ((await statusOf(id)) === "Printing") on.push(id);
    check(`moved and seen printing at the same moment (${i + 1}): one ticket has it at most, and no answer is a fault`,
          all4.every((r) => r.status < 500) && on.length <= 1 && (on.length === 0 || (row?.state === "printing" && row.storyId === on[0])), `${codes(all4)} ${on} ${JSON.stringify(row)}`);
  }

  // ------------------------------------------------------------------
  section("attached from outside, and started here after all");
  await fresh();
  const both = await ticket("Hinge");
  await attach(both, pin);
  await checkIt(both.id, pin);
  await job(both.id, { ...slice, modelSha256: both.model, taskId: "sent-elsewhere" });
  await ready();
  await start(both.id, pin);
  await until(both.id, ["printing", "failed", "unknown"]);
  const now = (await tool("GET", `requests/${both.id}/print`)).body;
  const shown = (await ruben.send("GET", `/story/${both.id}`)).text;
  check("the ticket shows the print that is on, and the other is out of the way", now.start.state === "printing" && now.job === null &&
        /data-print-panel="printing"/.test(shown) && !shown.includes("data-print-job") &&
        (await of("sent-elsewhere"))[0]?.state === "replaced", JSON.stringify(now));

  // ------------------------------------------------------------------
  section("a print started here, and attached to another ticket by mistake");
  const astray = await ticket("Hook");
  await fresh();
  await db.story.update({ where: { id: both.id }, data: { status: "Accepted" } });
  await ready();
  await set({ onStart: "lost" });
  const unheard = randomUUID();
  await start(both.id, pin, unheard);
  for (let i = 0; i < 100 && (await db.printStart.findUniqueOrThrow({ where: { requestId: unheard } })).state !== "unknown"; i++) await pause(200);
  // The answer is lost at once, and it begins a moment later.
  let theirs = "";
  for (let i = 0; i < 50 && !theirs; i++) { await pause(100); theirs = (await printer("/_seen")).state.taskId as string; }
  const mistaken = await job(astray.id, { ...slice, modelSha256: astray.model, taskId: theirs });
  /** A replay of it was sent as well, for these. Only what the database has of it. */
  const film = (on: number[]) => db.printReplay.create({ data: {
    taskId: theirs, storageKey: `film-${on.join("-")}`, fileSize: 1, received: 1, sha256: "d".repeat(64), sentBy: "x",
    printedAt: new Date(), completedAt: new Date(), tickets: { create: on.map((storyId) => ({ storyId })) },
  } });
  const filmOn = async () => (await aylaB.send("GET", "/api/replays")).body.replays.flatMap((r: { tickets: { id: number }[] }) => r.tickets.map((t) => t.id)).join();
  await film([astray.id]);
  const filmBefore = await filmOn();
  await pause(1_000);
  const cleared = await until(both.id, ["printing", "failed"], 25_000);
  check("while the start is open it can be", mistaken.status === 201, mistaken.text);
  check("  once the start knows its print, the mistaken record is gone", cleared.body.start.taskId === theirs && (await of(theirs)).length === 0, JSON.stringify(await of(theirs)));
  const filmAfter = await filmOn();
  check("  and its ticket no longer has the replay that was sent for it", filmBefore === String(astray.id) && filmAfter === "", `${filmBefore} | ${filmAfter}`);
  await db.printReplay.deleteMany();
  await film([both.id, astray.id]);
  // As if it had been written at that very moment.
  if ((await of(theirs)).length === 0) await db.printJob.create({ data: {
    taskId: theirs, filename: "x.goo", sha256: "c".repeat(64), about: {}, byId: admin.id, byName: "x",
    tickets: { create: { storyId: astray.id, modelSha256: astray.model } },
  } });
  await printer("/_end", { printStatus: 8, taskStatus: 3, layer: 2 });
  const settled = await ended(both.id, theirs, "failed", "Came off the plate");
  check("  and one that is there all the same does not stand in the way of how it ended", settled.body?.moved?.to === "Accepted" &&
        (await of(theirs)).map((j) => `${j.storyId} ${j.state}`).join() === `${both.id} failed` && (await statusOf(astray.id)) === "Accepted", settled.text);
  check("  and then too only its own ticket keeps the replay", (await filmOn()) === String(both.id), await filmOn());
  await db.printReplay.deleteMany();

  // ------------------------------------------------------------------
  section("one plate, several requests");
  {
    type On = { id: number; model: string };
    const onPlate = (on: On[], copies = 1) => on.map((t) => ({ request: t.id, modelSha256: t.model, copies }));
    const { modelSha256: _own, ...sheet } = { ...slice, filename: "plate.goo" };
    const plate = (on: On[], taskId: string, more: object = {}) => tool("POST", "prints", { ...sheet, taskId, plate: onPlate(on), ...more });
    const jobOf = async (id: number) => (await tool("GET", `requests/${id}/print`)).body?.job;
    const statuses = async (on: On[]) => (await Promise.all(on.map((t) => statusOf(t.id)))).join(" ");
    const isOut = (on: On[], taskId: string) => Promise.all(on.map(async (t) => { const j = await jobOf(t.id); return j?.taskId === taskId && j.state === "attached"; })).then((is) => is.every((yes) => !yes));
    const five: On[] = [];
    for (const name of ["Peg one", "Peg two", "Peg three", "Peg four", "Peg five"]) five.push(await ticket(name));
    const [one, two, three, four] = five as [On, On, On, On, On];
    const anew = async () => {
      await fresh();
      await db.story.updateMany({ where: { id: { in: five.map((t) => t.id) } }, data: { status: "Accepted", flagged: false } });
    };

    await anew();
    const shapes = await Promise.all([[], undefined, onPlate(five, 0), onPlate(five, 1.5), onPlate(five).map(({ copies: _, ...rest }) => rest),
      onPlate(five).map((t) => ({ ...t, status: "Printing" })), Array.from({ length: 51 }, (_, i) => ({ request: i + 1, modelSha256: one.model, copies: 1 }))]
      .map((p) => tool("POST", "prints", { ...sheet, taskId: "p", plate: p })));
    check("a plate that is empty, too long, or has a line that is not whole is refused", all(shapes, 400), codes(shapes));
    const twice = await plate([one, two, one], "p");
    check("and one that names a ticket twice, by its number", twice.status === 400 && twice.body.error.includes(storyRef(one.id)), twice.text);
    check("  nothing of them is on record", (await db.printJob.count()) === 0);
    const strange = await plate([one, { ...two, model: "0".repeat(64) }], "p");
    check("one ticket's file is another: none is attached, and it says which", strange.status === 409 && strange.body.error.includes(storyRef(two.id)) && !strange.body.error.includes(storyRef(one.id)) &&
          (await db.printJob.count()) === 0, strange.text);
    check("  with a row in the trail for each of them", (await trail("print.refused", storyRef(one.id))).length === 1 && (await trail("print.refused", storyRef(two.id))).length === 1);
    check("a ticket that is not there", (await plate([one, { id: 2_000_000_000, model: one.model }], "p")).status === 404 && (await db.printJob.count()) === 0);
    for (const [what, change] of Object.entries({ "not accepted yet": { status: "Requested" }, "declined": { status: "Declined" }, "done": { status: "Done" }, "flagged": { flagged: true } })) {
      await anew();
      await db.story.update({ where: { id: three.id }, data: change as object });
      const r = await plate(five, "p");
      check(`one of them ${what}: none is attached`, r.status === 409 && r.body.error.includes(storyRef(three.id)) && (await db.printJob.count()) === 0, r.text);
    }

    await anew();
    const put5 = await plate(five, "p", { plate: onPlate(five, 2) });
    check("five are attached to one print, each with its file and copies, and none moves", put5.status === 201 && put5.body.print.taskId === "p" && put5.body.print.plate.length === 5 &&
          five.every((t) => put5.body.print.plate.some((l: { request: number; modelSha256: string; copies: number; state: string }) =>
            l.request === t.id && l.modelSha256 === t.model && l.copies === 2 && l.state === "attached")) &&
          (await db.printJob.count()) === 1 && /^(Accepted ?){5}$/.test(await statuses(five)) && (await printer("/_seen")).connections === 0, put5.text);
    check("  with a row in the trail for each, which names the others", (await Promise.all(five.map((t) => trail("print.attached", storyRef(t.id))))).every((rows) =>
          rows.length === 1 && via(rows[0]) === BY && five.every((t) => JSON.stringify(rows[0]!.detail).includes(storyRef(t.id)))));
    const seenFrom = await jobOf(two.id);
    check("  and each ticket shows the print and who shares it", seenFrom?.state === "attached" && seenFrom.modelSha256 === two.model && seenFrom.plate?.length === 5, JSON.stringify(seenFrom));
    const lostAnswer = await plate([...five].reverse(), "p", { plate: onPlate([...five].reverse(), 2) });
    check("asked again, in another order, it is the same one", lostAnswer.status === 201 && lostAnswer.body.print.at === put5.body.print.at &&
          (await trail("print.attached", storyRef(one.id))).length === 1, lostAnswer.text);
    const recount = await plate(five, "p", { plate: onPlate(five, 3) });
    check("a wrong number of copies can be put right", recount.status === 201 && recount.body.print.plate.every((l: { copies: number }) => l.copies === 3) && (await db.printJob.count()) === 1, recount.text);

    await anew();
    const oneLook = await ready();
    const whole = await outside(sheet.filename);
    await plate(five, whole);
    const calls = await Promise.all([seen(one.id, whole), seen(four.id, whole), seen(one.id, whole)]);
    check("asked by two at once for two of its tickets: all five are Printing, once each", oneLook.status === 201 && all(calls, 200) && /^(Printing ?){5}$/.test(await statuses(five)) &&
          (await Promise.all(five.map((t) => trail("story.status_changed", storyRef(t.id))))).every((rows) => rows.length === 1 && via(rows[0]) === BY), calls.map((r) => r.text).join("\n"));
    check("  on one look at the plate, which is spent", (await live()) === 0 && (await db.printerConfirmation.count({ where: { spentAt: { not: null } } })) === 1);
    check("  with a row for each that says whose look it was, and a word to who asked", (await Promise.all(five.map((t) => trail("print.seen", storyRef(t.id))))).every((rows) =>
          rows.length === 1 && /Kwame/.test(JSON.stringify(rows[0]!.detail))) &&
          (await db.notification.count({ where: { recipientId: ayla.id, storyId: { in: five.map((t) => t.id) }, text: { contains: "Printing" } } })) === 5);
    check("  and the site sent no command to start", (await starts()) === 0);

    const sixth = await ticket("Peg six");
    const busy = await plate([sixth, two], "other");
    check("a ticket that is on another running print keeps the whole new plate out", busy.status === 409 && busy.body.error.includes(storyRef(two.id)) && (await db.printJob.count()) === 1 &&
          (await jobOf(sixth.id)) === null, busy.text);
    check("nor can the running plate be given another list", (await plate([one, two], whole)).status === 409 && (await job(one.id, { ...sheet, modelSha256: one.model, taskId: whole })).status === 409 &&
          (await jobOf(five[4]!.id)).plate.length === 5);

    await printer("/_end");
    const lift = await ended(two.id, whole, "failed", "Came off the plate");
    check("one of them failed: it alone goes back to Accepted", lift.status === 200 && lift.body.moved?.to === "Accepted" && (await statuses(five)) === "Printing Accepted Printing Printing Printing", lift.text);
    const rest = [one, three, four, five[4]!];
    const through = await Promise.all(rest.map((t) => finished(t.id, whole)));
    check("the other four go on to Delivery", all(through, 200) && (await statuses(five)) === "Delivery Accepted Delivery Delivery Delivery", through.map((r) => r.text).join("\n"));
    check("  which the failed one does not", (await finished(two.id, whole)).status === 409 && (await done(two.id, whole)).status === 409 && (await statusOf(two.id)) === "Accepted");
    const good4 = await Promise.all([one, three, four].map((t) => done(t.id, whole)));
    check("and to Done, each on a person's word about that one", all(good4, 200) && (await statuses(five)) === "Done Accepted Done Done Delivery");
    const lateOne = await ended(five[4]!.id, whole, "failed", "Cracked when it was washed");
    check("  or back, when the printer called it complete and it was not", lateOne.status === 200 && (await statuses(five)) === "Done Accepted Done Done Accepted", lateOne.text);
    const mixed = (await jobOf(one.id))?.plate ?? [];
    const lineOf = (t: On) => mixed.find((l: { request: number }) => l.request === t.id);
    check("the print has a result of its own for each", [one, three, four].every((t) => lineOf(t)?.state === "finished" && lineOf(t).note === null) &&
          lineOf(two)?.state === "failed" && lineOf(two).note === "Came off the plate" && lineOf(five[4]!)?.note === "Cracked when it was washed", JSON.stringify(mixed));
    await printer("/_age", { seconds: 3_600 });
    await ready();
    const nextTask = await outside("again.goo");
    const retry = await plate([two, sixth], nextTask, { filename: "again.goo" });
    const retried = await seen(sixth.id, nextTask);
    check("the failed one goes on a new plate, with a look of its own", retry.status === 201 && retried.status === 200 && (await statusOf(two.id)) === "Printing" && (await statusOf(sixth.id)) === "Printing", `${retry.text} ${retried.text}`);

    /** Attached and printing; then something happens to one of them before anybody asked. */
    async function stale(what: string, words: RegExp, change: () => Promise<unknown>, left = [one, two, three]) {
      await anew();
      await ready();
      const taskId = await outside(sheet.filename);
      const on = await plate([one, two, three], taskId);
      await change();
      const r = await seen(one.id, taskId);
      check(`${what}: the plate is out of date, and none of them moves`, on.status === 201 && r.status === 409 && words.test(r.body.error) && (await live()) === 1 &&
            !/Printing/.test(await statuses(left)), `${on.text} ${r.text} ${await statuses(left)}`);
      return taskId;
    }
    await stale("one is declined", /declined/, () => db.story.update({ where: { id: two.id }, data: { status: "Declined" } }));
    await stale("one is flagged", /flagged/, () => db.story.update({ where: { id: two.id }, data: { flagged: true } }));
    const { storageKey: was } = await db.story.findUniqueOrThrow({ where: { id: two.id }, select: { storageKey: true } });
    const borrowed = await db.story.findUniqueOrThrow({ where: { id: other.id }, select: { storageKey: true } });
    await stale("one has another file", /model has changed/, async () => {
      await db.story.update({ where: { id: other.id }, data: { storageKey: "aside" } });
      await db.story.update({ where: { id: two.id }, data: { storageKey: borrowed.storageKey } });
    });
    await db.story.update({ where: { id: two.id }, data: { storageKey: was } });
    await db.story.update({ where: { id: other.id }, data: borrowed });
    const moved3 = await stale("one was put on another print since", /replaced/, () => job(two.id, { ...slice, modelSha256: two.model, taskId: "on-its-own" }));
    check("  of which its other tickets let go as well", await isOut([one, three], moved3) && (await jobOf(two.id))?.taskId === "on-its-own");
    const short3 = await stale("one was withdrawn", /withdrawn/, () => aylaB.send("DELETE", `/api/stories/${two.id}`), [one, three]);
    const without2 = await plate([one, three], short3);
    check("  and attached again without it, it counts", without2.status === 201 && (await seen(three.id, short3)).status === 200 && (await statuses([one, three])) === "Printing Printing", without2.text);

    const lone = await ticket("Peg eight");
    await anew();
    await job(lone.id, { ...slice, modelSha256: lone.model, taskId: "alone" });
    await plate([one, lone], "shared");
    const [aloneThen, onIt] = [await db.printJob.count({ where: { taskId: "alone" } }), (await of("shared")).length];
    await aylaB.send("DELETE", `/api/stories/${lone.id}`);
    check("a record that a withdrawn ticket had to itself goes with it, and one it shared stays", aloneThen === 1 && onIt === 2 &&
          (await db.printJob.count({ where: { taskId: "alone" } })) === 0 && (await of("shared")).map((l) => l.storyId).join() === String(one.id));

    const pair = [one, four];
    const spare = await ticket("Peg seven");
    await anew();
    await ready();
    const racing = await outside(sheet.filename);
    await plate([...pair, spare], racing);
    const pulled = await meanwhile(spare.id, () => seen(one.id, racing), (tx) => tx.story.delete({ where: { id: spare.id } }));
    check("one is withdrawn while the printer is being asked: none moves", pulled.status === 409 && (await statuses(pair)) === "Accepted Accepted" && (await live()) === 1, pulled.text);
    for (let i = 0; i < 6; i++) {
      await anew();
      await ready();
      const t = await outside(sheet.filename);
      await plate([one, three, four], t);
      const both2 = await Promise.all([seen(one.id, t), plate([four, three], "beside"), seen(four.id, t), plate([three, four, one], "beside-too")]);
      const at3 = await statuses([one, three, four]);
      check(`seen printing while two others attach its tickets elsewhere (${i + 1}): all of it or none, and no answer is a fault`,
            both2.every((r) => r.status < 500) && (at3 === "Printing Printing Printing" || at3 === "Accepted Accepted Accepted"), `${codes(both2)} ${at3} ${both2.map((r) => r.text).join("\n")}`);
    }
  }

  // ------------------------------------------------------------------
  section("the database, by itself");
  const code = (p: Promise<unknown>) => p.then(() => "went through", (e: { code?: string; message: string }) => e.code ?? (/printJob_printing_has_confirmation/.test(e.message) ? "check" : e.message));
  const bare = (id: number, taskId: string) => ({
    taskId, filename: "x.goo", sha256: "c".repeat(64), about: {}, byId: admin.id, byName: "x", tickets: { create: { storyId: id, modelSha256: other.model } },
  });
  check("no print counts as printing without what it stands on", (await code(db.printJob.create({ data: { ...bare(other.id, "t1"), printingAt: new Date() } }))) === "check");
  await db.printJob.create({ data: bare(other.id, "t2") });
  check("one open print a ticket", (await code(db.printJob.create({ data: bare(other.id, "t3") }))) === "P2002");
  check("and one record a task", (await code(db.printJob.create({ data: bare(cancelled.id, "t2") }))) === "P2002");

  // ------------------------------------------------------------------
  section("what must not be told");
  const events = await db.auditEvent.findMany();
  const everything = said.join("\n") + JSON.stringify(events) + JSON.stringify(await db.notification.findMany());
  for (const [what, secret] of [["the operator token", TOKEN], ["the request token", REQUEST_TOKEN], ["the printer's address", "printer-stub"],
                                ["its address as a number", "127.0.0.1"], ["its board's id", BOARD]] as const) {
    check(`${what} is in no answer, page, audit row or notification`, !everything.includes(secret), everything.slice(Math.max(0, everything.indexOf(secret) - 80), everything.indexOf(secret) + 60));
  }
  const byTool = events.filter((e) => e.actorId === second.id);
  check("every row in the name of the admin who only ever used the tool says so", byTool.length > 100 && byTool.every((e) => via(e) === BY),
        JSON.stringify(byTool.find((e) => via(e) !== BY)));
  // On this ticket the other admin only ever pressed the button.
  const byHand = events.filter((e) => e.subject === storyRef(next.id) && e.actorId === admin.id);
  check("and none of the browser's does", byHand.length > 0 && byHand.every((e) => via(e) === undefined), JSON.stringify(byHand));

  // ------------------------------------------------------------------
  section("teardown");
  await db.story.deleteMany();
  await db.printJob.deleteMany();
  await db.printerConfirmation.deleteMany();
  await printer("/_reset");
  await db.user.deleteMany({ where: { id: { in: [second.id, left.id] } } });
  check("nothing is left for the next suite", (await db.slicedFile.count()) === 0 && (await db.printStart.count()) === 0 && (await db.printJob.count()) === 0);

  console.info(`\n${passed} checks passed, ${failures.length} failed` + (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""));
  process.exitCode = failures.length ? 1 : 0;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
