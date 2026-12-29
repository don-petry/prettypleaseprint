/**
 * End-to-end check of starting a print from the ticket.
 *
 *   npm run verify:printer
 *
 * Against a stand-in that speaks the printer's protocol and can be told to
 * misbehave (scripts/stubs/printer-stub.mjs). It counts the commands to start
 * that reach it, and that count is what most of this suite comes down to: none
 * for every reason there is not to, and one, never two, for a real start.
 *
 * The app under test needs PRINTER_ADDRESS to be the stand-in and the request
 * token below; docker-compose.test.yml sets both. Never point it at a printer.
 *
 * DESTRUCTIVE: wipes users, stories and what was sliced. Development database only.
 */
import "./_env";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import puppeteer from "puppeteer-core";

import { db } from "../src/lib/db";
import { printerAddress } from "../src/lib/printer-address";
import { storyRef } from "../src/lib/scope";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const STUB = process.env.PRINTER_STUB_URL ?? "http://localhost:4050";
const MODELS_ROOT = resolve(process.env.MODELS_ROOT ?? "./data/uploads");
/** The real executable, not a launcher; see `verify-passkey.ts`. */
const CHROME =
  process.env.CHROME_PATH ??
  ["/snap/chromium/current/usr/lib/chromium-browser/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
    .find((candidate) => existsSync(candidate));
const TOKEN = "stand-in-for-a-request-token-0123456789";
const BOARD = "00000000000stand";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");

/** Everything the app has answered, to look through for what must not be in it. */
const said: string[] = [];

type Answer = { status: number; body: any; text: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

class Browser {
  jar = new Map<string, string>();
  async raw(url: string, init: RequestInit = {}) {
    const headers: Record<string, string> = { origin: APP, ...(init.headers as Record<string, string>) };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await fetch(url, { ...init, redirect: "manual", headers });
    for (const line of r.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      this.jar.set(pair!.slice(0, i).trim(), pair!.slice(i + 1).trim());
    }
    return r;
  }
  async send(method: string, path: string, body?: unknown): Promise<Answer> {
    return answer(await this.raw(`${APP}${path}`, {
      method,
      ...(body === undefined ? {}
        : body instanceof Uint8Array ? { body: body as BodyInit }
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }));
  }
}

async function answer(r: Response): Promise<Answer> {
  const text = await r.text();
  said.push(text);
  let body = null;
  try { body = JSON.parse(text); } catch { /* a page */ }
  return { status: r.status, body, text };
}

/** The slicing script: no cookies, only the header. */
async function script(method: string, path: string, body?: unknown): Promise<Answer> {
  return answer(await fetch(`${APP}${path}`, {
    method, redirect: "manual",
    headers: { "x-request-token": TOKEN, ...(body === undefined || body instanceof Uint8Array ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body) }),
  }));
}

async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b as never, APP, usernameFor(user.email));
  return b;
}

/** A binary STL of a box. */
function stl(x: number, y: number, z: number): Uint8Array {
  const p = [[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]];
  const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,5,4],[0,1,5],[1,6,5],[1,2,6],[2,7,6],[2,3,7],[3,4,7],[3,0,4]];
  const buf = new Uint8Array(84 + faces.length * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, faces.length, true);
  faces.forEach((f, n) => f.flatMap((i) => p[i]!).forEach((v, i) => view.setFloat32(84 + n * 50 + 12 + i * 4, v, true)));
  return buf;
}

const HEADER = 0x2fb95;
type Goo = { x?: number; y?: number; layers?: number; layerBytes?: number; seed?: number; version?: string };
/** A `.goo` file by the published layout, with nothing sensible in its images. */
function goo({ x = 320, y = 200, layers = 4, layerBytes = 500, seed = 0, version = "V3.0" }: Goo = {}): Buffer {
  const head = Buffer.alloc(HEADER);
  head.write(version, 0, "latin1");
  Buffer.from([7, 0, 0, 0, 0x44, 0x4c, 0x50, 0]).copy(head, 4);
  head.write("Stand-in slicer", 0x0c); head.write("Stand-in machine", 0x7c); head.write("Gray resin", 0x9c);
  for (let i = 0; i < 290 * 290; i++) head.writeUInt16BE((i % 290 < 145) === (i < 290 * 145) ? 0x5d9b : 0x18c3, 0x69e4 + i * 2);
  head.writeUInt16BE(0x0d0a, 0x69e2); head.writeUInt16BE(0x0d0a, 0x2faec);
  head.writeUInt32BE(layers, 0x2faee); head.writeUInt16BE(x, 0x2faf2); head.writeUInt16BE(y, 0x2faf4);
  head.writeFloatBE(0.05, 0x2fb04); head.writeFloatBE(2.5, 0x2fb08); head.writeFloatBE(30, 0x2fb29); head.writeUInt32BE(2, 0x2fb2d);
  head.writeUInt32BE(5025, 0x2fb76); head.writeFloatBE(12.4, 0x2fb7a); head.writeUInt32BE(HEADER, 0x2fb8e);
  const layer = Buffer.alloc(70 + layerBytes + 2, seed);
  layer.writeUInt16BE(0x0d0a, 64); layer.writeUInt32BE(layerBytes, 66); layer[70] = 0x55; layer.writeUInt16BE(0x0d0a, 70 + layerBytes);
  return Buffer.concat([head, ...Array<Buffer>(layers).fill(layer), Buffer.from([0, 0, 0, 7, 0, 0, 0, 0x44, 0x4c, 0x50, 0])]);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function printer(path: string, body: unknown = {}): Promise<any> {
  return (await fetch(`${STUB}${path}`, { method: "POST", body: JSON.stringify(body) })).json();
}
const set = (to: Record<string, unknown>) => printer("/_set", to);
const starts = async () => (await printer("/_seen")).starts.length as number;

async function probe(address: string) {
  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx", ["--import", "./scripts/_server-only.mjs", "scripts/printer-probe.ts"],
    { encoding: "utf8", // Empty and not left out: the child would find one in `.env`.
      env: { ...process.env, REQUEST_TOKEN: TOKEN, PRINTER_ADDRESS: address } as NodeJS.ProcessEnv },
  );
  return JSON.parse(/^PROBE (.*)$/m.exec(stdout)?.[1] ?? "null") as
    { refused: string | null; answers: Record<string, number | string>; documented: string[] };
}

/** The sliced files on the disk, whatever the database says of them. */
const slicedOnDisk = async () =>
  (await readdir(join(MODELS_ROOT, "sliced"), { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((f) => f.isFile()).map((f) => f.name).sort();
const trail = (action: string) => db.auditEvent.findMany({ where: { action }, orderBy: { at: "asc" } });
const statusOf = async (id: number) => (await db.story.findUniqueOrThrow({ where: { id } })).status;
const newest = (storyId: number) => db.printStart.findFirstOrThrow({ where: { storyId }, orderBy: { createdAt: "desc" } });
const READY = { plateEmpty: true, resinReady: true, tankReady: true };

async function main() {
  section("setup");
  if (!(await fetch(`${STUB}/_seen`).catch(() => null))?.ok) throw new Error(`No stand-in printer at ${STUB}. See docker-compose.test.yml.`);
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await db.auditEvent.deleteMany();
  await db.notification.deleteMany();
  await db.story.deleteMany();
  await db.printerConfirmation.deleteMany();
  await db.session.deleteMany();
  await db.invite.deleteMany();
  await db.user.deleteMany({ where: { OR: [{ role: "client" }, { email: "second@office.example" }] } });
  const admin = await db.user.findFirstOrThrow({ where: { role: "admin" } }); // npm run db:seed
  const person = (email: string, name: string, initials: string, role: "client" | "admin") =>
    db.user.create({ data: { email, name, initials, role, emailVerified: true, invitedById: admin.id } });
  const ayla = await person("ayla@office.example", "Ayla Berg", "AY", "client");
  const second = await person("second@office.example", "Kwame Mensah", "KW", "admin");
  const ruben = await signIn(admin);
  const kwame = await signIn(second);
  const aylaB = await signIn(ayla);

  let models = 0;
  /** A ticket of Ayla's with a model of its own, accepted. */
  async function ticket(title: string, status = "Accepted"): Promise<{ id: number; model: string }> {
    const bytes = stl(20 + ++models, 20, 10);
    const form = new FormData();
    form.set("file", new File([bytes as BlobPart], "part.stl"));
    for (const [k, v] of Object.entries({ title, material: "PETG", colorName: "Slate", quantity: "1", tip: "A beer", note: "" })) form.set(k, v);
    const r = await answer(await aylaB.raw(`${APP}/api/upload`, { method: "POST", body: form }));
    const id = r.body?.id ?? r.body?.story?.id ?? r.body?.storyId;
    if (!id) throw new Error(`no ticket: ${r.status} ${r.text.slice(0, 200)}`);
    if (status === "Accepted") await ruben.send("POST", `/api/stories/${id}/advance`);
    return { id, model: sha256(bytes) };
  }
  const attached = (id: number) => `/api/stories/${id}/sliced`;
  /** Attaches as an admin, in one piece or a few. */
  async function attach(t: { id: number; model: string }, file: Buffer, filename = "part.goo", via: "admin" | "token" = "admin"): Promise<Answer> {
    const base = via === "admin" ? attached(t.id) : `/api/helper/requests/${t.id}/sliced`;
    const call = via === "admin" ? ruben.send.bind(ruben) : script;
    const opened = await call("POST", base, { filename, size: file.length, modelSha256: t.model, sha256: sha256(file) });
    if (!opened.body?.upload) return opened;
    const { id, pieceBytes } = opened.body.upload;
    for (let at = opened.body.upload.received; at < file.length; at += pieceBytes) {
      const r = await call("PUT", `${base}/uploads/${id}?offset=${at}`, file.subarray(at, at + pieceBytes));
      if (r.status !== 200) return r;
    }
    return call("POST", `${base}/uploads/${id}`);
  }
  const checkIt = (id: number, file: Buffer) => ruben.send("POST", `${attached(id)}/check`, { sha256: sha256(file) });
  const ready = (who = ruben) => who.send("POST", "/api/printer/ready", READY);
  const start = (id: number, file: Buffer, who = ruben) => who.send("POST", `/api/stories/${id}/print`, { sha256: sha256(file) });
  const how = (id: number) => ruben.send("GET", `/api/stories/${id}/print`);
  async function until(id: number, states: string[], ms = 40_000) {
    for (const end = Date.now() + ms; ;) {
      const now = await how(id);
      if (states.includes(now.body?.start?.state) || Date.now() > end) return now;
      await pause(300);
    }
  }
  /** Printer as new, no confirmations, no starts. */
  async function fresh() {
    await db.printStart.deleteMany();
    await db.printerConfirmation.deleteMany();
    await printer("/_reset");
  }

  // ------------------------------------------------------------------
  section("off unless it is set, and set properly");
  const off = await probe("");
  check("with no PRINTER_ADDRESS every operation is a 404, for an admin and for the token",
        Object.keys(off.answers).length === 10 && Object.values(off.answers).every((s) => s === 404), JSON.stringify(off));
  check("and the API document does not mention any", off.documented.length === 0 && off.refused === null, off.documented.join(" "));
  const wrong = await probe("http://10.1.2.3:3030");
  check("one with a scheme and a port stops the app, by name and without quoting it",
        (wrong.refused ?? "").includes("PRINTER_ADDRESS") && !(wrong.refused ?? "").includes("10.1.2.3"), JSON.stringify(wrong));
  const throws = (value: string) => { try { printerAddress({ PRINTER_ADDRESS: value }); return false; } catch { return true; } };
  const bad = ["8.8.8.8", "169.254.169.254", "10.1", "3232235777", "010.1.2.3", "0.0.0.0", "10.1.2.3/x", "user@10.1.2.3", "a b", "::1", "printer:80", "a..b", "192.168.1.2 "];
  check("so does an address elsewhere, a port, a path or anything that is not a host",
        bad.every(throws), bad.filter((v) => !throws(v)).join(" "));
  check("a name and a private address are taken", ["printer.lan", "printer-stub", "10.1.2.3", "192.168.1.20", "172.20.0.4"].every((v) => !throws(v)));

  // ------------------------------------------------------------------
  section("attaching a sliced file");
  await fresh();
  const box = await ticket("Cable clip");
  const first = goo({ seed: 1, layers: 6 });
  const waiting = await ticket("Not accepted yet", "Requested");
  const here = await ruben.send("GET", attached(box.id));
  if (here.status === 404) throw new Error("The app has no printer. Start it with PRINTER_ADDRESS as docker-compose.test.yml does.");
  check("the ticket says which model to slice, by its digest", here.body.modelSha256 === box.model && here.body.sliced === null, here.text);
  const scriptBase = `/api/helper/requests/${box.id}/sliced`;
  const announce = { filename: "clip.goo", size: first.length, modelSha256: box.model, sha256: sha256(first) };
  check("the script has to give the file's digest",
        (await script("POST", scriptBase, { ...announce, sha256: undefined })).status === 400);
  check("a file sliced from another model is refused", (await script("POST", scriptBase, { ...announce, modelSha256: "0".repeat(64) })).status === 409);
  check("so is one for a ticket nobody has accepted", (await attach(waiting, first)).status === 409);
  check("so is a name that is not a .goo's", (await script("POST", scriptBase, { ...announce, filename: "clip.ctb" })).status === 400);
  check("so is one over the limit, before a byte of it is sent", (await script("POST", scriptBase, { ...announce, size: 600 * 1024 * 1024 })).status === 413);

  const opened = await script("POST", scriptBase, announce);
  const up = `${scriptBase}/uploads/${opened.body?.upload?.id}`;
  check("an upload opens at nothing received", opened.status === 201 && opened.body.upload.received === 0, opened.text);
  const cut = 100_000;
  const twice = await Promise.all([0, 0].map(() => script("PUT", `${up}?offset=0`, first.subarray(0, cut))));
  check("the same piece twice at once is taken once",
        twice.map((r) => r.status).sort().join() === "200,409" && twice.every((r) => r.body.received === cut), twice.map((r) => r.text).join(" "));
  const skipped = await script("PUT", `${up}?offset=${cut + 5}`, first.subarray(cut + 5));
  check("a piece out of order is refused with where to go on", skipped.status === 409 && skipped.body.received === cut, skipped.text);
  check("it cannot be finished yet", (await script("POST", up)).status === 409);
  const resumed = await script("POST", scriptBase, announce);
  check("the same file announced again goes on where it was",
        resumed.body?.upload?.id === opened.body.upload.id && resumed.body.upload.received === cut, resumed.text);
  check("more than was announced is refused",
        (await script("PUT", `${up}?offset=${cut}`, Buffer.concat([first.subarray(cut), Buffer.alloc(1)]))).status === 400);
  check("so is a piece over eight megabytes", (await script("PUT", `${up}?offset=${cut}`, Buffer.alloc(8 * 1024 * 1024 + 1))).status === 413);
  await script("PUT", `${up}?offset=${cut}`, first.subarray(cut));
  const done = await script("POST", up);
  check("whole, it is attached, and nobody has checked it",
        done.status === 200 && done.body.sliced.sha256 === sha256(first) && done.body.sliced.checked === null, done.text);
  check("what it says of itself is read out of it",
        done.body.sliced?.about?.layers === 6 && done.body.sliced.about.resolutionX === 320 && done.body.sliced.about.printSeconds === 5025 &&
        done.body.sliced.about.layerHeightMm === 0.05 && done.body.sliced.about.resin === "Gray resin", JSON.stringify(done.body.sliced?.about));
  const again = await script("POST", scriptBase, announce);
  check("the same file once more is answered, not taken again", again.status === 200 && again.body.upload === null && again.body.sliced !== null, again.text);
  check("the bytes come back to an admin as they were",
        sha256(new Uint8Array(await (await ruben.raw(`${APP}${attached(box.id)}/file`)).arrayBuffer())) === sha256(first));
  const picture = await ruben.raw(`${APP}${attached(box.id)}/picture`);
  check("and its picture as a PNG", picture.headers.get("content-type") === "image/png" &&
        Buffer.from(await picture.arrayBuffer()).subarray(1, 4).toString() === "PNG");

  const before = await slicedOnDisk();
  const change = (at: number, value: number, bytes = 4) => { const f = Buffer.from(goo({ seed: 2 })); f.writeUIntBE(value, at, bytes); return f; };
  const whole = goo({ seed: 2 });
  const hostile: Record<string, Buffer> = {
    "a file that is something else": Buffer.alloc(HEADER + 400, 0x41),
    "a few bytes": Buffer.from("V3.0"),
    "a V5 file": goo({ version: "V5.1" }),
    "one cut short": whole.subarray(0, whole.length - 300),
    "one with something after its end": Buffer.concat([whole, Buffer.from("<script>")]),
    "one that says it has more layers": change(0x2faee, 5),
    "one with four billion layers": change(0x2faee, 0xffffffff),
    "one with none": change(0x2faee, 0),
    "a layer that says it is four gigabytes": change(HEADER + 66, 0xffffffff),
    "a layer of nothing": change(HEADER + 66, 0),
    "a screen of no width": change(0x2faf2, 0, 2),
    "a header that points elsewhere": change(0x2fb8e, 12),
  };
  for (const [what, file] of Object.entries(hostile)) {
    const r = await attach(box, file);
    check(`${what} is refused`, r.status === 422, `${r.status} ${r.text.slice(0, 200)}`);
  }
  const lied = await script("POST", scriptBase, { ...announce, sha256: "1".repeat(64) });
  const liedUp = `${scriptBase}/uploads/${lied.body.upload.id}`;
  await script("PUT", `${liedUp}?offset=0`, first);
  check("so is one that is not the file announced", (await script("POST", liedUp)).status === 422);
  check("none of them left a file behind, and the good one is still attached",
        (await slicedOnDisk()).join() === before.join() && (await ruben.send("GET", attached(box.id))).body.sliced?.sha256 === sha256(first),
        `${before.length} then ${(await slicedOnDisk()).length}`);
  check("each refusal is in the audit log, those from before a byte was sent too",
        (await trail("sliced.refused")).length === Object.keys(hostile).length + 4, String((await trail("sliced.refused")).length));
  // Rows alone: what counts is what they say they take.
  const room = (n: number) => db.slicedFile.createMany({ data: Array.from({ length: n }, (_, i) => ({
    storyId: waiting.id, modelSha256: waiting.model, filename: "big.goo", fileSize: 512 * 1024 * 1024, storageKey: `sliced/none-${i}`, sentBy: "x",
  })) });
  await room(5);
  const more = await script("POST", scriptBase, { ...announce, sha256: "3".repeat(64) });
  check("with two and a half gigabytes stored there is room for another", more.status === 201, more.text);
  await db.slicedFile.deleteMany({ where: { storyId: waiting.id } });
  await room(8);
  check("with four there is not", (await script("POST", scriptBase, { ...announce, sha256: "4".repeat(64) })).status === 507);
  await db.slicedFile.deleteMany({ where: { OR: [{ storyId: waiting.id }, { completedAt: null }] } });

  const odd = goo({ seed: 3 });
  const named = await attach(box, odd, "..\\..\\etc/evil\"\r\n‮<b>.goo");
  check("a name is only for reading, and what could mislead is taken out of it", named.body?.sliced?.filename === "evil<b>.goo", named.text);
  check("the printer is told another, made here", /^PPP-\d+-[0-9a-f]{12}\.goo$/.test(named.body?.sliced?.printerFilename ?? ""), named.text);
  check("a new file takes the old one's place on the disk too", (await slicedOnDisk()).length === before.length);

  // ------------------------------------------------------------------
  section("who may do what");
  const steps: Array<[string, string, unknown?]> = [
    ["GET", attached(box.id)], ["POST", attached(box.id), announce], ["POST", `${attached(box.id)}/check`, { sha256: sha256(odd) }],
    ["GET", `${attached(box.id)}/file`], ["GET", `${attached(box.id)}/picture`],
    ["PUT", `${attached(box.id)}/uploads/x?offset=0`, Buffer.alloc(1)], ["POST", `${attached(box.id)}/uploads/x`],
    ["POST", "/api/printer/ready", READY], ["GET", `/api/stories/${box.id}/print`], ["POST", `/api/stories/${box.id}/print`, { sha256: sha256(odd) }],
    ["POST", `/api/stories/${box.id}/print/cancel`], ["POST", `/api/stories/${box.id}/print/close`],
  ];
  const byOwner = await Promise.all(steps.map(async ([m, p, b]) => (await aylaB.send(m, p, b)).status));
  check("the person whose ticket it is gets 403 from all of it", byOwner.every((s) => s === 403), byOwner.join(" "));
  const byToken = await Promise.all(steps.map(async ([m, p, b]) => (await script(m, p, b)).status));
  check("the request token gets 401 from all of it", byToken.every((s) => s === 401), byToken.join(" "));
  const noDoor = await Promise.all(["sliced/check", "print", "print/cancel", "print/close", "ready", "sliced/file"].map(async (p) =>
    (await script("POST", `/api/helper/requests/${box.id}/${p}`, { sha256: sha256(odd), ...READY })).status));
  check("and under its own address there is no such route", noDoor.every((s) => s === 404), noDoor.join(" "));
  const stranger = await fetch(`${APP}/api/stories/${box.id}/print`, { method: "POST", redirect: "manual" });
  check("nobody at all gets 401", stranger.status === 401);
  const forged = await fetch(`${APP}/api/stories/${box.id}/print`, {
    method: "POST", redirect: "manual", headers: { origin: "https://evil.example", cookie: [...ruben.jar].map(([k, v]) => `${k}=${v}`).join("; "), "content-type": "application/json" },
    body: JSON.stringify({ sha256: sha256(odd) }),
  });
  check("another site's page cannot start one with an admin's cookie", forged.status === 403, String(forged.status));
  check("nothing of that reached the printer",
        (await printer("/_seen")).connections === 0 && (await db.printerConfirmation.count()) === 0 && (await db.printStart.count()) === 0);
  const pageOf = async (who: Browser) => (await who.send("GET", `/story/${box.id}`)).text;
  check("an admin's ticket page has the panel, and the requester's has nothing of it",
        (await pageOf(ruben)).includes("data-print-panel") && !/data-print-panel|sliced|evil&lt;b/.test(await pageOf(aylaB)));

  // ------------------------------------------------------------------
  section("checking it");
  check("a check of another file than the one there is refused", (await checkIt(box.id, first)).status === 409);
  const looked = await checkIt(box.id, odd);
  check("a check says who and when", looked.status === 200 && looked.body.sliced.checked.by === admin.name, looked.text);
  await attach(box, first);
  check("and does not carry over to the next file", (await ruben.send("GET", attached(box.id))).body.sliced.checked === null);
  await checkIt(box.id, first);

  // ------------------------------------------------------------------
  section("plate clear, printer ready");
  check("all three have to be said", (await ruben.send("POST", "/api/printer/ready", { ...READY, tankReady: false })).status === 400);
  const states: Record<string, Record<string, unknown>> = {
    "is printing": { machine: [1], printStatus: 3 },
    "is paused": { machine: [1], printStatus: 6 },
    "is paused, by the print's state alone": { printStatus: 6 },
    "is receiving a file": { machine: [2] },
    "is testing its exposure": { machine: [3] },
    "is preheating, a code that is not in the text": { printStatus: 16 },
    "reports a state nobody knows": { machine: [77] },
    "reports two states at once": { machine: [0, 1] },
    "has an error": { error: 9 },
    "has a sensor that is out": { devices: { LCDStatus: 0, ZMotorStatus: 1, RelaseFilmState: 1, TankStatus: 1 } },
    "speaks another version": { protocol: "V1.0.0" },
    "cannot be started over the network": { capabilities: ["VIDEO_STREAM"] },
    "does not say what it is doing": { machine: [null] },
    "does not give its list of prints": { noHistory: true },
    "leaves the question unanswered": { mute: [0] },
    "is off": { offline: true },
  };
  for (const [what, to] of Object.entries(states)) {
    await fresh();
    await set(to);
    const r = await ready();
    check(`no, when the printer ${what}`, [409, 502].includes(r.status) && (await db.printerConfirmation.count()) === 0, `${r.status} ${r.text}`);
  }
  await fresh();
  const confirmed = await ready();
  check("yes, when it is idle: with who, when and until when",
        confirmed.status === 201 && confirmed.body.confirmation.by === admin.name &&
        Date.parse(confirmed.body.confirmation.expiresAt) - Date.parse(confirmed.body.confirmation.at) === 30 * 60_000, confirmed.text);
  await ready(kwame);
  check("a second one replaces the first", (await db.printerConfirmation.count({ where: { cancelledAt: null, spentAt: null } })) === 1);
  await fresh();
  await set({ hidden: true });
  check("a printer that does not say over UDP who it is, is asked", (await ready()).status === 201);
  const both = await Promise.all([ready(), ready(kwame), ready(), ready(kwame)]);
  check("several at once leave one", (await db.printerConfirmation.count({ where: { cancelledAt: null, spentAt: null } })) === 1 &&
        both.every((r) => [201, 409].includes(r.status)), both.map((r) => r.status).join(" "));

  // ------------------------------------------------------------------
  section("not started");
  /** Everything in order but for `spoil`, and then Start. */
  async function refusedFor(what: string, spoil: () => Promise<unknown>, words: RegExp, status = 409, unspoil?: () => Promise<unknown>) {
    await fresh();
    await ready();
    await spoil();
    const audits = (await trail("print.refused")).length;
    const r = await start(box.id, first);
    if (r.status === 202) await until(box.id, ["printing", "failed", "unknown"]);
    const row = (await trail("print.refused")).slice(audits).at(-1);
    check(what, r.status === status && words.test(r.body?.error ?? "") && (await starts()) === 0 && (await statusOf(box.id)) === "Accepted" &&
          row?.actorId === admin.id && words.test(JSON.stringify(row.detail)), `${r.status} ${r.text} ${JSON.stringify(row)}`);
    await unspoil?.();
  }
  const slicedRow = () => db.slicedFile.findFirstOrThrow({ where: { storyId: box.id, removedAt: null, completedAt: { not: null } } });
  await refusedFor("nobody confirmed", () => db.printerConfirmation.deleteMany(), /Nobody has confirmed/);
  await refusedFor("the confirmation has expired", () => db.printerConfirmation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } }), /30 minutes old/);
  await refusedFor("the confirmation was used", () => db.printerConfirmation.updateMany({ data: { spentAt: new Date() } }), /was used/);
  await refusedFor("something was printed from the printer's own screen since", () => printer("/_touch", { done: true }), /has printed/);
  await refusedFor("the same, on a printer that remembers only the last task", async () => {
    await printer("/_touch", { done: true }); await set({ history: [], film: 1200 });
  }, /has printed/);
  await refusedFor("only the count of the film's lifts shows it", () => set({ film: 1201 }), /has printed/);
  await refusedFor("only its list of prints shows it", () => set({ history: ["another"] }), /has printed/);
  await refusedFor("its list of prints was cleared", async () => {
    await set({ history: ["old"] }); await ready(); await set({ history: [] });
  }, /has printed/);
  await refusedFor("another printer answers at the address", () => set({ board: "00000000000other" }), /changed/);
  await refusedFor("the printer is printing", () => set({ machine: [1], printStatus: 3 }), /is printing/);
  await refusedFor("the printer is paused", () => set({ machine: [1], printStatus: 6 }), /paused/);
  await refusedFor("the printer is receiving a file", () => set({ machine: [2] }), /receiving/);
  await refusedFor("the printer reports an error", () => set({ error: 9 }), /error \(9\)/);
  await refusedFor("the printer is preheating", () => set({ printStatus: 16 }), /not at rest/);
  await refusedFor("the printer is off", () => set({ offline: true }), /did not answer/);
  await refusedFor("the printer says nothing back", () => set({ mute: [0] }), /did not answer/);
  await refusedFor("the file is for another screen", () => set({ resolution: "640x400" }), /sliced for a screen/);
  await refusedFor("the printer has no room", () => set({ freeBytes: 1000 }), /no room/);
  const model = (await db.story.findUniqueOrThrow({ where: { id: box.id } })).storageKey;
  const other = (await db.story.findUniqueOrThrow({ where: { id: waiting.id } })).storageKey;
  await db.story.update({ where: { id: waiting.id }, data: { storageKey: "aside" } });
  await refusedFor("the ticket's model is another one now", () => db.story.update({ where: { id: box.id }, data: { storageKey: other } }), /model has changed/);
  check("and the sliced file is called out of date, in the panel too",
        (await ruben.send("GET", attached(box.id))).body.sliced.outOfDate === true && (await pageOf(ruben)).includes("The model has changed since this was sliced"));
  check("nor can it be checked", (await checkIt(box.id, first)).status === 409);
  await db.story.update({ where: { id: box.id }, data: { storageKey: model } });
  await db.story.update({ where: { id: waiting.id }, data: { storageKey: other } });
  const { id: slicedId, checkedAt, checkedBy } = await slicedRow();
  await refusedFor("nobody has checked the file", () => db.slicedFile.update({ where: { id: slicedId }, data: { checkedAt: null } }), /Nobody has checked/, 409,
    () => db.slicedFile.update({ where: { id: slicedId }, data: { checkedAt, checkedBy } }));
  await refusedFor("the model is flagged", () => db.story.update({ where: { id: box.id }, data: { flagged: true } }), /flagged/, 409,
    () => db.story.update({ where: { id: box.id }, data: { flagged: false } }));
  await fresh();
  await ready();
  check("another file than the one on the page", (await start(box.id, odd)).status === 409);
  check("a ticket that is not accepted", (await start(waiting.id, first)).status === 409);
  check("a ticket there is none of", (await start(999_999, first)).status === 404);
  check("and no name given", (await ruben.send("POST", `/api/stories/${box.id}/print`, {})).status === 400);
  check("none of that reached the printer as a start, or used the confirmation up",
        (await starts()) === 0 && (await how(box.id)).body.confirmation.ok === true);

  // ------------------------------------------------------------------
  section("started");
  const large = goo({ seed: 4, layers: 3, layerBytes: 900_000 });
  await attach(box, large, "clip-large.goo");
  await checkIt(box.id, large);
  await fresh();
  await ready();
  await set({ pieceDelayMs: 700 });
  const pressed = await start(box.id, large);
  check("Start answers at once, while the file is on its way", pressed.status === 202 && pressed.body.start.state === "sending", pressed.text);
  await pause(1_500);
  const half = await how(box.id);
  check("the ticket says how far it is, and is not printing yet",
        half.body.start.state === "sending" && half.body.start.sentBytes > 0 && half.body.start.sentBytes < large.length && (await statusOf(box.id)) === "Accepted", half.text);
  const sendingPage = await pageOf(ruben);
  check("and so does its page, with a way to call it off", sendingPage.includes('data-print-panel="sending"') && sendingPage.includes("Call it off"));
  check("the file cannot be exchanged meanwhile", (await attach(box, first)).status === 409);
  check("nor the plate confirmed", (await ready()).status === 409);
  check("nor the ticket withdrawn", (await aylaB.send("DELETE", `/api/stories/${box.id}`)).status === 409);
  await set({ pieceDelayMs: 0 });
  const printing = await until(box.id, ["printing", "failed", "unknown"]);
  let seen = await printer("/_seen");
  const name = `${storyRef(box.id)}-${sha256(large).slice(0, 12)}.goo`;
  check("it prints", printing.body.start.state === "printing", printing.text);
  check("the ticket is Printing now", (await statusOf(box.id)) === "Printing");
  check("the printer was told once, by our name for the file",
        seen.starts.length === 1 && seen.starts[0].Filename === `/local/${name}` && seen.starts[0].StartLayer === 0, JSON.stringify(seen.starts));
  check("the file arrived whole, with its MD5 and a wish to have it checked",
        seen.files.length === 1 && seen.files[0].md5 === md5(large) && seen.files[0].size === large.length && seen.files[0].check === "1", JSON.stringify(seen.files));
  check("in pieces of 256 KB", seen.largestPiece === 256 * 1024 && seen.pieces === Math.ceil(large.length / 256 / 1024));
  await pause(300);
  seen = await printer("/_seen");
  check("over one connection at a time, and none is left open", seen.mostOpen === 1 && seen.open === 0, `${seen.mostOpen} ${seen.open}`);
  check("only commands that read, and the one to start",
        seen.commands.every((c: number) => [0, 1, 128, 258, 320, 321].includes(c)), [...new Set(seen.commands)].join());
  const spent = await db.printerConfirmation.findFirstOrThrow();
  check("the confirmation is spent, by this start", spent.spentAt !== null && (await newest(box.id)).confirmationId === spent.id);
  check("the person who asked has been told", (await db.notification.count({ where: { recipientId: ayla.id, storyId: box.id } })) > 0);
  const actions = (await db.auditEvent.findMany({ where: { subject: { in: [storyRef(box.id), "printer"] } } })).map((e) => e.action);
  check("the audit log has the upload, the check, the confirmation, the press, the command and the start",
        ["sliced.attached", "sliced.checked", "printer.confirmed", "print.requested", "print.commanded", "print.started", "story.status_changed"]
          .every((a) => actions.includes(a)), [...new Set(actions)].join());
  check("it cannot be started twice", (await start(box.id, large)).status === 409 && (await starts()) === 1);

  const next = await ticket("Shelf pin");
  const pin = goo({ seed: 5, layerBytes: 50_000 });
  await attach(next, pin, "pin.goo", "token");
  await checkIt(next.id, pin);
  await set({ machine: [0], printStatus: 9 });
  const reuse = await start(next.id, pin);
  check("the next one needs its own look at the plate", reuse.status === 409 && /was used/.test(reuse.body.error) && (await starts()) === 1, reuse.text);

  // ------------------------------------------------------------------
  section("two at once");
  const third = await ticket("Drawer label");
  await attach(third, pin);
  await checkIt(third.id, pin);
  await fresh();
  await ready();
  const rush = await Promise.all([start(next.id, pin), start(third.id, pin, kwame), start(next.id, pin, kwame), start(third.id, pin), start(next.id, pin), start(third.id, pin, kwame)]);
  check("six presses on two tickets by two people: one goes through", rush.filter((r) => r.status === 202).length === 1 &&
        rush.filter((r) => r.status === 409).length === 5, rush.map((r) => r.status).join(" "));
  const winner = (await db.printStart.findFirstOrThrow({ where: { state: { notIn: ["failed"] } } })).storyId;
  const loser = winner === next.id ? third : next;
  await until(winner, ["printing", "failed", "unknown"]);
  check("one command, one ticket moved", (await starts()) === 1 && (await statusOf(winner)) === "Printing" && (await statusOf(loser.id)) === "Accepted");
  const code = (p: Promise<unknown>) => p.then(() => "went through", (e: { code?: string; message: string }) => e.code ?? (/printStart_commanded_has_confirmation/.test(e.message) ? "check" : e.message));
  const aFile = await db.slicedFile.findFirstOrThrow({ where: { storyId: loser.id, removedAt: null } });
  const row = { storyId: loser.id, slicedFileId: aFile.id, byId: admin.id, byName: "x" };
  const used = await db.printerConfirmation.findFirstOrThrow({ where: { spentAt: { not: null } } });
  check("the database itself refuses a confirmation spent twice",
        (await code(db.printStart.create({ data: { ...row, state: "commanding", commandedAt: new Date(), confirmationId: used.id } }))) === "P2002");
  const none = await code(db.printStart.create({ data: { ...row, state: "commanding", commandedAt: new Date() } }));
  check("a command without one", none === "check", none);
  await db.printStart.create({ data: row });
  check("and a second start under way", (await code(db.printStart.create({ data: { ...row, storyId: winner } }))) === "P2002");

  // ------------------------------------------------------------------
  section("the file does not arrive right");
  const again1 = loser;
  /** Starts, with the printer set to do something, and waits for how it ends. */
  async function attempt(to: Record<string, unknown>, during?: () => Promise<unknown>) {
    await fresh();
    await ready();
    await set(to);
    const r = await start(again1.id, pin);
    await during?.();
    return r.status === 202 ? until(again1.id, ["printing", "failed", "unknown", "cancelled"], 60_000) : r;
  }
  const live = () => db.printerConfirmation.count({ where: { spentAt: null, cancelledAt: null } });
  for (const [what, to, words] of [
    ["the printer's checksum is another", { onFile: "wrong-md5" }, /checksum/],
    ["the printer does not keep it", { onFile: "drop" }, /did not keep/],
    ["the printer refuses a piece", { refusePiece: 0 }, /refused the file/],
    ["the printer refuses a later piece", { refusePiece: 1 }, /refused the file/],
  ] as const) {
    const r = await attempt(to);
    check(`${what}: not started, with the reason on the ticket`,
          r.body?.start?.state === "failed" && words.test(r.body.start.reason) && (await starts()) === 0 && (await statusOf(again1.id)) === "Accepted", r.text);
    check("  and the confirmation still counts", (await live()) === 1);
    check("  and the printer is not left waiting for the rest", (await printer("/_seen")).state.machine[0] === 0);
  }
  check("a reason given after the press reaches whoever pressed, in Activity",
        (await db.notification.count({ where: { recipientId: admin.id, storyId: again1.id, text: { contains: "not seen to start" } } })) === 4);
  check("and the ticket's page", (await ruben.send("GET", `/story/${again1.id}`)).text.includes("refused the file"));

  // ------------------------------------------------------------------
  section("things change while it is being sent");
  const touched = await attempt({ touchAfterFile: true });
  check("somebody prints from the printer's screen: not started",
        touched.body.start?.state === "failed" && /has printed/.test(touched.body.start.reason) && (await starts()) === 0, touched.text);
  check("  and the confirmation is cancelled, with a row in the audit log", (await live()) === 0 && (await trail("printer.confirmation_cancelled")).length > 0);
  const slow = { pieceDelayMs: 2_000 };
  const late = await attempt(slow, () => db.printerConfirmation.updateMany({ data: { expiresAt: new Date() } }));
  check("the confirmation runs out: not started", late.body.start?.state === "failed" && /minutes old/.test(late.body.start.reason) && (await starts()) === 0, late.text);
  await ready();
  const quick = await start(again1.id, pin);
  await until(again1.id, ["printing", "failed", "unknown"]);
  seen = await printer("/_seen");
  check("  and after another look it starts without being sent again",
        quick.status === 202 && seen.files.length === 1 && seen.starts.length === 1 && (await statusOf(again1.id)) === "Printing", JSON.stringify(seen.files));
  const back = () => db.story.update({ where: { id: again1.id }, data: { status: "Accepted" } });
  await back();
  const key = (await db.story.findUniqueOrThrow({ where: { id: again1.id } })).storageKey;
  const swapped = await attempt(slow, () => db.story.update({ where: { id: again1.id }, data: { storageKey: model } }).catch(() =>
    db.$transaction([db.story.update({ where: { id: box.id }, data: { storageKey: "aside" } }), db.story.update({ where: { id: again1.id }, data: { storageKey: model } })])));
  check("the model is replaced: not started", swapped.body.start?.state === "failed" && /model has changed/.test(swapped.body.start.reason) && (await starts()) === 0, swapped.text);
  await db.story.update({ where: { id: again1.id }, data: { storageKey: key } });
  await db.story.update({ where: { id: box.id }, data: { storageKey: model } });
  const flagged = await attempt(slow, () => db.story.update({ where: { id: again1.id }, data: { flagged: true } }));
  check("the model is flagged: not started", flagged.body.start?.state === "failed" && (await starts()) === 0, flagged.text);
  await db.story.update({ where: { id: again1.id }, data: { flagged: false } });

  await fresh();
  await ready();
  await set(slow);
  await start(again1.id, pin, kwame);
  await db.user.update({ where: { id: second.id }, data: { role: "client" } });
  const demoted = await until(again1.id, ["printing", "failed", "unknown"]);
  check("whoever pressed is not an admin any more: not started", demoted.body.start.state === "failed" && (await starts()) === 0, demoted.text);
  await db.user.update({ where: { id: second.id }, data: { role: "admin" } });

  const off1 = await attempt(slow, async () => {
    await pause(500);
    check("calling it off is answered at once", (await ruben.send("POST", `/api/stories/${again1.id}/print/cancel`)).body.start.state === "cancelled");
  });
  await pause(5_000);
  seen = await printer("/_seen");
  check("  nothing is started, and the printer is told to stop waiting for the file",
        off1.body.start.state === "cancelled" && seen.starts.length === 0 && seen.commands.includes(255) && (await statusOf(again1.id)) === "Accepted");
  check("  there is nothing to call off after that", (await ruben.send("POST", `/api/stories/${again1.id}/print/cancel`)).status === 409);

  // ------------------------------------------------------------------
  section("the printer refuses to start");
  const nack = await attempt({ startAck: 1 });
  check("a refusal is shown with the printer's reason, and nothing is sent again",
        nack.body.start.state === "failed" && /busy/.test(nack.body.start.reason) && (await starts()) === 1 && (await statusOf(again1.id)) === "Accepted", nack.text);
  check("  the confirmation is used up: the command did go out", (await live()) === 0);

  // ------------------------------------------------------------------
  section("no answer to the command");
  /** Winds the clock on, for the waiting that is minutes long. */
  const older = (ms: number) => db.$executeRaw`
    UPDATE "printStart" SET "lookedAt" = "lookedAt" - ${ms} * interval '1 millisecond', "quietSince" = "quietSince" - ${ms} * interval '1 millisecond'
     WHERE "state" = 'unknown'`;
  // `until` reads the state from the database: asking the app would have it look.
  const settled = async (id: number) => {
    for (let i = 0; i < 200; i++) {
      const s = await newest(id);
      if (!["sending", "commanding"].includes(s.state)) return s;
      await pause(200);
    }
    return newest(id);
  };
  async function unanswered(onStart: string) {
    await fresh();
    await ready();
    await set({ onStart });
    await start(again1.id, pin);
    return settled(again1.id);
  }
  const lost = await unanswered("lost");
  check("the answer is lost: the ticket says that it is not known, and does not move",
        lost.state === "unknown" && /no answer came/.test(lost.reason ?? "") && (await statusOf(again1.id)) === "Accepted", JSON.stringify(lost));
  await pause(1_000);
  const found = await how(again1.id);
  check("the printer is asked, and it prints: the ticket moves",
        found.body.start.state === "printing" && (await statusOf(again1.id)) === "Printing", found.text);
  check("the command went out once", (await starts()) === 1);
  await back();

  await unanswered("lost");
  await pause(1_000);
  await set({ machine: [0], printStatus: 9, taskId: "something-else" });
  const history = await how(again1.id);
  check("it printed and finished before anybody looked: its list of prints shows it", history.body.start.state === "printing", history.text);
  await back();

  const ignored = await unanswered("ignored");
  check("it never got there: that is not known either", ignored.state === "unknown");
  check("nothing else can be started meanwhile", (await start(next.id, pin)).status === 409);
  check("nor confirmed", (await ready()).status === 409);
  check("nor can the ticket be withdrawn", (await aylaB.send("DELETE", `/api/stories/${again1.id}`)).status === 409);
  const unknownPage = (await ruben.send("GET", `/story/${again1.id}`)).text;
  check("the page says to go and look, and lets an admin close it", unknownPage.includes("Go and look") && unknownPage.includes("close this"));
  await how(again1.id);
  await older(60_000);
  check("an idle printer a minute later settles nothing", (await how(again1.id)).body.start.state === "unknown");
  await older(60_000);
  await set({ offline: true });
  await how(again1.id);
  await set({ offline: false });
  await older(100_000);
  check("nor does one that was out of reach in between", (await how(again1.id)).body.start.state === "unknown");
  await older(200_000);
  const quiet = await how(again1.id);
  check("one that stays idle and has printed nothing does", quiet.body.start.state === "failed" && /did not start/.test(quiet.body.start.reason), quiet.text);
  check("the command went out once, in all that time", (await starts()) === 1 && (await statusOf(again1.id)) === "Accepted");

  await unanswered("ignored");
  await printer("/_touch", { done: true });
  await how(again1.id);
  await older(400_000);
  check("somebody else's print since then settles nothing", (await how(again1.id)).body.start.state === "unknown");
  check("only an admin may close it", (await aylaB.send("POST", `/api/stories/${again1.id}/print/close`)).status === 403);
  // Moved along by hand, past where the panel is otherwise shown.
  await db.story.update({ where: { id: again1.id }, data: { status: "Delivery" } });
  const past = (await ruben.send("GET", `/story/${again1.id}`)).text;
  check("a ticket that moved on meanwhile still has the way to close it", past.includes("Go and look") && past.includes("close this"));
  const queued = await ticket("Waiting its turn");
  check("and the ones that wait for it say where", (await ruben.send("GET", `/story/${queued.id}`)).text.includes(`href="/story/${again1.id}#print"`));
  await back();
  const closed = await ruben.send("POST", `/api/stories/${again1.id}/print/close`);
  check("an admin who looked closes it, and the ticket stays where it is",
        closed.body.start.state === "closed" && (await statusOf(again1.id)) === "Accepted" && (await trail("print.closed")).length === 1, closed.text);

  // ------------------------------------------------------------------
  section("the app stops in the middle");
  await fresh();
  await ready();
  const longAgo = new Date(Date.now() - 10 * 60_000);
  const file1 = await db.slicedFile.findFirstOrThrow({ where: { storyId: again1.id, removedAt: null } });
  const orphan = { storyId: again1.id, slicedFileId: file1.id, byId: admin.id, byName: admin.name, heartbeatAt: longAgo, createdAt: longAgo };
  await db.printStart.create({ data: orphan });
  const died = await how(again1.id);
  check("while sending: nothing was started, and that is said", died.body.start.state === "failed" && /app stopped/.test(died.body.start.reason), died.text);
  const spentOne = await db.printerConfirmation.findFirstOrThrow();
  const { history: h, taskId, film, printerId } = spentOne;
  await db.printerConfirmation.update({ where: { id: spentOne.id }, data: { spentAt: longAgo } });
  await db.printStart.create({ data: { ...orphan, createdAt: new Date(), state: "commanding", commandedAt: longAgo, confirmationId: spentOne.id, before: { history: h, taskId, film, printerId } as object } });
  check("after the command: not known, and not sent again", (await how(again1.id)).body.start.state === "unknown" && (await starts()) === 0);

  // ------------------------------------------------------------------
  section("all of it by hand (real browser)");
  if (!CHROME) throw new Error("No Chrome or Chromium found. Set CHROME_PATH.");
  await fresh();
  const hand = await ticket("Desk hook");
  const chrome = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const dir = await mkdtemp(join(tmpdir(), "ppp-sliced-"));
  try {
    const page = await chrome.newPage();
    for (const [k, v] of ruben.jar) await page.setCookie({ name: k, value: v, url: APP });
    const complaints: string[] = [];
    page.on("console", (m) => { if (/Content.Security.Policy/i.test(m.text())) complaints.push(m.text()); });
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${APP}/story/${hand.id}`, { waitUntil: "networkidle2" });
    const panel = () => page.$eval("#print", (el) => (el as HTMLElement).innerText);
    /** By what it says, inside the panel. */
    const press = async (words: string) => {
      const found = await page.evaluateHandle((text) =>
        [...document.querySelectorAll("#print button, #print summary")].find((el) =>
          (el as HTMLElement).offsetParent !== null && (el.textContent ?? "").trim() === text) ?? null, words);
      const el = found.asElement();
      if (!el) throw new Error(`No "${words}" in the panel: ${await panel()}`);
      await (el as unknown as { evaluate(f: (e: HTMLElement) => void): Promise<void> }).evaluate((e) => e.click());
    };
    const says = (words: string, ms = 30_000) =>
      page.waitForFunction((text) => (document.querySelector("#print") as HTMLElement | null)?.innerText.includes(text), { timeout: ms }, words)
        .then(() => true, () => false);
    // Over eight megabytes, so that the browser has more than one piece to send.
    const heavy = goo({ seed: 6, layers: 3, layerBytes: 3_000_000 });
    await writeFile(join(dir, "hook.goo"), heavy);
    const input = await page.$('#print input[type="file"]');
    await (input as unknown as { uploadFile(path: string): Promise<void> }).uploadFile(join(dir, "hook.goo"));
    await press("Attach it");
    check("a file attached in the browser arrives whole", (await says("hook.goo")) &&
          (await ruben.send("GET", attached(hand.id))).body.sliced?.sha256 === sha256(heavy), await panel());
    await page.waitForFunction(() => (document.querySelector("#print img") as HTMLImageElement | null)?.naturalWidth === 290, { timeout: 10_000 }).catch(() => {});
    check("its picture shows, and the page's own policy allows all of it",
          (await page.$eval("#print img", (i) => (i as HTMLImageElement).naturalWidth)) === 290 && complaints.length === 0, complaints.join("\n"));
    check("there is no Start to press yet, and what is missing is said",
          !(await panel()).includes("Start print") && (await panel()).includes("somebody’s check of that file, a look at the printer"), await panel());
    await press("I looked through it: it is right");
    await says("Checked by");
    await press("Plate clear, printer ready");
    await page.$$eval('#print input[type="checkbox"]', (all) => all.slice(0, 2).forEach((c) => (c as HTMLInputElement).click()));
    await page.$eval('#print input[type="checkbox"]', (c) => (c as HTMLInputElement).form!.requestSubmit());
    check("two of the three are not enough", !(await says("confirmed it", 1_500)) && (await db.printerConfirmation.count()) === 0);
    await page.$eval('#print input[name="tankReady"]', (c) => { (c as HTMLInputElement).click(); (c as HTMLInputElement).form!.requestSubmit(); });
    check("all three are", await says("confirmed it"), await panel());
    await page.waitForNetworkIdle();
    await press("Start print");
    const asked = await panel();
    check("Start asks once more, and names the file", asked.includes("Yes, start hook.goo") && asked.includes("Start “hook.goo” on the printer now?") && (await starts()) === 0, asked);
    await set({ pieceDelayMs: 200 });
    await press("Yes, start hook.goo");
    check("the page says how far it is", await says("Sending the file:"), await panel());
    check("and by itself, that it prints", await says("started it from here"), await panel());
    check("the printer was told once", (await starts()) === 1 && (await statusOf(hand.id)) === "Printing");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await chrome.close();
  }

  // ------------------------------------------------------------------
  section("what is kept, and for how long");
  await fresh();
  const kept = (await db.slicedFile.findFirstOrThrow({ where: { storyId: box.id, removedAt: null, completedAt: { not: null } } })).storageKey.split("/").pop()!;
  check("the file of a ticket that is printing is still there", (await slicedOnDisk()).includes(kept));
  const left = await ruben.send("POST", `/api/stories/${box.id}/advance`);
  check("it goes when the print leaves the printer", (await statusOf(box.id)) === "Delivery" && !(await slicedOnDisk()).includes(kept), left.text);
  const half1 = await script("POST", `/api/helper/requests/${again1.id}/sliced`, { ...announce, modelSha256: again1.model, sha256: "2".repeat(64) });
  await script("PUT", `/api/helper/requests/${again1.id}/sliced/uploads/${half1.body.upload.id}?offset=0`, first.subarray(0, 100));
  const files = (await slicedOnDisk()).length;
  await db.slicedFile.update({ where: { id: half1.body.upload.id }, data: { createdAt: new Date(Date.now() - 25 * 3600_000) } });
  await db.slicedFile.updateMany({ where: { storyId: again1.id, completedAt: { not: null }, removedAt: null }, data: { completedAt: new Date(Date.now() - 31 * 86_400_000) } });
  const fourth = await ticket("Tablet stand");
  await attach(fourth, pin);
  check("an upload nobody finished goes after a day, and a file after thirty", (await slicedOnDisk()).length === files - 2 + 1, `${files} then ${(await slicedOnDisk()).length}`);
  const gone = (await slicedOnDisk()).length;
  check("one that is withdrawn takes its file along", (await aylaB.send("DELETE", `/api/stories/${fourth.id}`)).status === 200 && (await slicedOnDisk()).length === gone - 1);

  // ------------------------------------------------------------------
  section("what must not be told");
  const audit = JSON.stringify(await db.auditEvent.findMany()) + JSON.stringify(await db.notification.findMany());
  const everything = said.join("\n") + audit;
  for (const [what, secret] of [["its address", "printer-stub"], ["its address as a number", "127.0.0.1"], ["its board's id", BOARD], ["the token", TOKEN], ["where files are kept", MODELS_ROOT]] as const) {
    check(`${what} is in no answer, page, audit row or notification`, !everything.includes(secret), everything.slice(Math.max(0, everything.indexOf(secret) - 80), everything.indexOf(secret) + 60));
  }

  // ------------------------------------------------------------------
  section("teardown");
  await printer("/_reset");
  await ruben.send("POST", `/api/stories/${again1.id}/decline`, { reason: "Teardown" });
  await db.story.deleteMany();
  await db.printerConfirmation.deleteMany();
  await db.user.delete({ where: { id: second.id } });
  check("nothing is left for the next suite", (await db.slicedFile.count()) === 0 && (await db.printStart.count()) === 0);

  console.info(`\n${passed} checks passed, ${failures.length} failed` + (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""));
  process.exitCode = failures.length ? 1 : 0;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
