/**
 * End-to-end check of the live view and the replays.
 *
 *   npm run verify:camera
 *
 * The stand-in for the restreamer (scripts/stubs/camera-stub.mjs) counts the
 * connections it has open, which is most of what is looked at here: that there
 * are none while nobody watches, and that however a view ends, its own closes.
 * The rest is who may see what, and that a replay says nothing of anybody else's
 * request. In a browser too, because whether a video plays under the policy as it
 * is cannot be told from outside one.
 *
 * The app under test needs CAMERA_URL, CAMERA_STREAM, CAMERA_VIEW_MINUTES=1, the
 * stand-in printer and the operator token; docker-compose.test.yml sets them.
 *
 * DESTRUCTIVE: wipes users, stories and replays. Development database only.
 */
import "./_env";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import puppeteer, { type Page } from "puppeteer-core";

import { byteRange } from "../src/lib/byte-range";
import { cameraSource, replayDays, viewMinutes } from "../src/lib/camera-source";
import { buildCsp } from "../src/lib/csp";
import { db } from "../src/lib/db";
import { readLiveStart, readMp4 } from "../src/lib/mp4";
import { resolveSettings } from "../src/lib/settings";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";
import { stl } from "./_goo";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const STUB = process.env.CAMERA_STUB_URL ?? "http://localhost:4061";
const PRINTER = process.env.PRINTER_STUB_URL ?? "http://localhost:4050";
const MODELS_ROOT = resolve(process.env.MODELS_ROOT ?? "./data/uploads");
const TOKEN = "stand-in-for-an-operator-token-0123456789";
/** The real executable, not a launcher; see `verify-passkey.ts`. */
const CHROME =
  process.env.CHROME_PATH ??
  ["/snap/chromium/current/usr/lib/chromium-browser/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
    .find((candidate) => existsSync(candidate));

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail: unknown = "") {
  const more = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !more ? "" : `\n          ${more.slice(0, 900)}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fixture = (name: string) => readFileSync(new URL(`./stubs/media/${name}`, import.meta.url));

type Seen = { asked: Array<{ url: string; authorization: string | null; headers: string[] }>; open: number; most: number; elsewhere: number };
const camera = async (path: string, body?: unknown): Promise<Seen> =>
  (await fetch(`${STUB}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })).json() as Promise<Seen>;
const seen = () => camera("/_seen");
/** How long until that many connections are open, or null if it takes longer than `ms`. */
async function until(open: number, ms: number): Promise<number | null> {
  for (const from = Date.now(); ;) {
    if ((await seen()).open === open) return Date.now() - from;
    if (Date.now() - from > ms) return null;
    await pause(50);
  }
}
const printer = async (path: string, body: unknown = {}) => (await fetch(`${PRINTER}${path}`, { method: "POST", body: JSON.stringify(body) })).json();

/** Everything the app has said, to look through for what must not be in it. */
const said: string[] = [];
type Answer = { status: number; body: any; text: string; headers: Headers }; // eslint-disable-line @typescript-eslint/no-explicit-any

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
  async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const raw = body instanceof FormData || body instanceof Uint8Array;
    const r = await this.raw(`${APP}${path}`, {
      method, headers: { ...(body === undefined || raw ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: raw ? body as BodyInit : JSON.stringify(body) }),
    });
    const text = Buffer.from(await r.arrayBuffer()).toString("latin1");
    said.push(text, JSON.stringify([...r.headers]));
    let parsed = null;
    try { parsed = JSON.parse(Buffer.from(text, "latin1").toString("utf8")); } catch { /* not JSON */ }
    return { status: r.status, body: parsed, text, headers: r.headers };
  }
  page = async (path: string) => { const r = await this.send("GET", path); return { ...r, text: Buffer.from(r.text, "latin1").toString("utf8") }; };
}

async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b as never, APP, usernameFor(user.email));
  return b;
}

async function openView(b: Browser): Promise<string> {
  const r = await b.send("POST", "/api/camera/views");
  if (r.status !== 201) throw new Error(`no view: ${r.status} ${r.text}`);
  return `/api/camera/views/${r.body.view.id}`;
}

/** A live view that is being read, as a page does it. */
async function watch(b: Browser, view: string) {
  const hangUp = new AbortController();
  const r = await b.raw(`${APP}${view}/live`, { signal: hangUp.signal });
  const got = { status: r.status, type: r.headers.get("content-type"), headers: r.headers, bytes: 0, first: Buffer.alloc(0), over: null as number | null, hangUp: () => hangUp.abort() };
  const reading = (async () => {
    for await (const part of r.body as unknown as AsyncIterable<Uint8Array>) {
      if (got.bytes < 4096) got.first = Buffer.concat([got.first, part]);
      got.bytes += part.length;
    }
  })();
  void reading.catch(() => {}).finally(() => { got.over = Date.now(); });
  return got;
}
type Watching = Awaited<ReturnType<typeof watch>>;
async function untilOver(w: Watching, ms: number): Promise<number | null> {
  for (const from = Date.now(); Date.now() - from < ms; await pause(50)) if (w.over) return Date.now() - from;
  return null;
}

const box = (type: string, ...parts: Uint8Array[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
/** Another video than the one before: something ignorable behind it makes it so. */
const replayFile = (n: number, padding = 0) => Buffer.concat([fixture("replay.mp4"), box("free", Buffer.alloc(padding + 4, n))]);

async function probe(env: Record<string, string>) {
  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx", ["--import", "./scripts/_server-only.mjs", "scripts/camera-probe.ts"],
    { encoding: "utf8", env: { ...process.env, OPERATOR_TOKEN: TOKEN, ...env } as NodeJS.ProcessEnv },
  );
  return JSON.parse(/^PROBE (.*)$/m.exec(stdout)?.[1] ?? "null") as { refused: string | null; answers: Record<string, unknown> };
}

const threw = (work: () => unknown): string => { try { work(); return ""; } catch (error) { return String((error as Error).message); } };
const trail = (action: string) => db.auditEvent.findMany({ where: { action }, orderBy: { at: "asc" } });
const videos = async () => (await readdir(join(MODELS_ROOT, "replays"), { recursive: true }).catch(() => [])).filter((f) => f.endsWith(".mp4"));

async function main() {
  section("what the settings may say");
  const at = (CAMERA_URL: string, CAMERA_STREAM = "printer") => () => cameraSource({ CAMERA_URL, CAMERA_STREAM });
  check("unset or empty is off", cameraSource({}) === null && cameraSource({ CAMERA_URL: "" }) === null);
  check("an address is taken with a path, and without what is wrong with its end", at("http://go2rtc.example:1984/video//")()?.base === "http://go2rtc.example:1984/video/");
  const secret = at(Object.assign(new URL("http://go2rtc.example:1984"), { username: "me", password: "pä" }).href)()!;
  check("a name and password become a header, and leave the address", secret.base === "http://go2rtc.example:1984/" &&
        Buffer.from(secret.authorization!.slice(6), "base64").toString() === "me:pä", secret);
  for (const bad of ["go2rtc-somewhere", "ftp://hidden-host/x", "http://hidden-host/?src=x", "http://hidden-host/#x", "rtsp://hidden-host/x", "http://%zz@hidden-host/"]) {
    const no = threw(at(bad));
    check(`${bad.slice(0, 12)}… is refused by the variable’s name, without its value`, no.startsWith("CAMERA_URL") && !no.includes("hidden-host") && !no.includes("somewhere"), no);
  }
  check("so is a camera without a name there, or with an address for one",
        threw(at("http://h", "")).startsWith("CAMERA_STREAM") && threw(at("http://h", "a&src=b")).startsWith("CAMERA_STREAM"));
  check("the minutes and the days have an amount that goes without saying, and limits",
        viewMinutes({}) === 10 && replayDays({}) === 90 && viewMinutes({ CAMERA_VIEW_MINUTES: "3" }) === 3 &&
        threw(() => viewMinutes({ CAMERA_VIEW_MINUTES: "0" })) !== "" && threw(() => replayDays({ REPLAY_KEEP_DAYS: "soon" })) !== "");
  const admins = (row: boolean | null, env?: string) => {
    const { value, source } = resolveSettings({ passkeyRpName: null, importSources: [], mailFromName: null, cameraAdminsOnly: row }, { CAMERA_ADMINS_ONLY: env }).cameraAdminsOnly;
    return `${value} ${source}`;
  };
  check("members may watch unless the owner or the environment says not, and the environment wins",
        [admins(null), admins(true), admins(true, "false"), admins(null, "true"), admins(false, "yes")].join() ===
        "false default,true db,false env,true env,true env");

  section("what counts as a video, and as a part of one");
  const good = fixture("replay.mp4");
  const read = (bytes: Buffer) => readMp4({ read: async (into, offset, length, from) => ({ bytesRead: bytes.copy(into, offset, from, from + length) }) }, bytes.length);
  const top = (bytes: Buffer) => { const all: Buffer[] = []; for (let i = 0; i < bytes.length; i += bytes.readUInt32BE(i)) all.push(bytes.subarray(i, i + bytes.readUInt32BE(i))); return all; };
  const [ftyp, moov, ...rest] = top(good);
  const track = moov!.subarray(moov!.indexOf("trak") - 4);
  const altered = (find: string, to: string) => { const b = Buffer.from(good); b.write(to, b.indexOf(find), "latin1"); return b; };
  const entry = good.indexOf("avc1", good.indexOf("stsd"));
  const v = await read(good);
  check("the drawing is one, with its size, its length and its codec", typeof v === "object" && v.width === 320 && v.height === 180 && v.seconds === 6 && /^avc1\.64[0-9A-F]{4}$/.test(v.codec), v);
  const long = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from("mdat"), Buffer.from([0, 0, 0, 0, 0, 0, 0, 20]), Buffer.alloc(4)]);
  check("so is one with a box of the long kind, or a last one that runs to the end",
        typeof await read(Buffer.concat([good, long])) === "object" && typeof await read(Buffer.concat([good, Buffer.from([0, 0, 0, 0]), Buffer.from("free....")])) === "object");
  const not: Array<[string, Buffer, string]> = [
    ["a page", Buffer.from("<!doctype html><title>x</title>"), "not_mp4"],
    ["a few bytes", Buffer.from("ftyp"), "not_mp4"],
    ["half of it", good.subarray(0, good.length / 2), "cut_short"],
    ["one with something behind it", Buffer.concat([good, Buffer.from("<script>")]), "cut_short"],
    ["one with bytes behind it", Buffer.concat([good, Buffer.alloc(3)]), "cut_short"],
    ["one without a description", Buffer.concat([ftyp!, ...rest]), "cut_short"],
    ["one with two", Buffer.concat([good, moov!]), "cut_short"],
    ["a description of nothing", Buffer.concat([ftyp!, box("moov"), ...rest]), "no_picture"],
    ["one whose parts do not add up", Buffer.concat([ftyp!, box("moov", Buffer.from([0, 0, 9, 9, 1, 1, 1, 1])), ...rest]), "cut_short"],
    ["one with a second track", Buffer.concat([ftyp!, box("moov", moov!.subarray(8), track.subarray(0, track.readUInt32BE(0))), ...rest]), "sound"],
    ["one that is only sound", altered("vide", "soun"), "no_picture"],
    ["one in another codec", Buffer.from(good).fill("hvc1", entry, entry + 4), "no_picture"],
    ["one still being made", fixture("live.mp4"), "no_length"],
  ];
  for (const [what, bytes, why] of not) check(`${what} is not: ${why}`, await read(bytes) === why, await read(bytes));
  check("one of no size at all has no picture", await read(Buffer.from(good).fill(0, entry + 28, entry + 32)) === "no_picture");
  const live = fixture("live.mp4");
  const start = 28 + live.readUInt32BE(28);
  check("the beginning of a live one is known when its description is whole, and not before",
        [0, 7, 20, 40, start - 1].every((n) => readLiveStart(live.subarray(0, n)) === null) && typeof readLiveStart(live.subarray(0, start)) === "object");
  check("and is no beginning if it is something else", readLiveStart(Buffer.from("<html>not a video</html>")) === "not_mp4" &&
        readLiveStart(Buffer.concat([ftyp!, Buffer.from([0, 0, 0, 0]), Buffer.from("mdat"), Buffer.alloc(20)])) === "not_mp4" &&
        readLiveStart(Buffer.concat([ftyp!, Buffer.from([0, 0, 0, 3]), Buffer.from("mdat"), Buffer.alloc(20)])) === "not_mp4");
  const asked: Array<[string | null, unknown]> = [
    [null, null], ["bytes=0-", { start: 0, end: 99 }], ["bytes=10-19", { start: 10, end: 19 }], ["bytes=90-500", { start: 90, end: 99 }], ["bytes=-10", { start: 90, end: 99 }],
    ["bytes=-500", { start: 0, end: 99 }], ["bytes=100-", "none"], ["bytes=-0", "none"], ["bytes=9-3", null], ["bytes=-", null], ["bytes=0-1,5-6", null], ["lines=1-2", null],
  ];
  check("a range means what it should", asked.every(([header, means]) => JSON.stringify(byteRange(header, 100)) === JSON.stringify(means)), asked.map(([h]) => byteRange(h, 100)));

  section("off unless it is set");
  const off = await probe({ CAMERA_URL: "", CAMERA_STREAM: "" });
  const { policy, ...none } = off.answers;
  check("without CAMERA_URL there is no view, no replay and no sending one, for an admin either",
        JSON.stringify(none) === JSON.stringify({ watch: false, view: 404, end: 404, list: 404, one: null, onTicket: [], video: 404, send: 404, documented: [] }), off);
  check("and the policy is what it was", policy === buildCsp("n", true) && !String(policy).includes("media-src"), policy);
  const wrong = await probe({ CAMERA_URL: "rtsp://hidden-host/video", CAMERA_STREAM: "printer" });
  check("a wrong address stops the app by name, and is not repeated", /^CAMERA_URL/.test(wrong.refused ?? "") && !wrong.refused!.includes("hidden"), wrong);
  check("so does a word for who may watch that is neither",
        /^CAMERA_ADMINS_ONLY/.test((await probe({ CAMERA_URL: "http://127.0.0.1:9", CAMERA_STREAM: "printer", CAMERA_ADMINS_ONLY: "admins" })).refused ?? ""));

  // ------------------------------------------------------------------
  section("setup");
  if (!(await fetch(`${STUB}/_seen`).catch(() => null))?.ok) throw new Error(`No stand-in camera at ${STUB}. See docker-compose.test.yml.`);
  if (!(await fetch(`${PRINTER}/_seen`).catch(() => null))?.ok) throw new Error(`No stand-in printer at ${PRINTER}. See docker-compose.test.yml.`);
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await db.auditEvent.deleteMany();
  await db.printReplay.deleteMany();
  await rm(join(MODELS_ROOT, "replays"), { recursive: true, force: true });
  await db.story.deleteMany();
  await db.printJob.deleteMany();
  await db.printerConfirmation.deleteMany();
  await db.session.deleteMany();
  await db.invite.deleteMany();
  await db.instanceSettings.updateMany({ data: { cameraAdminsOnly: null } });
  await db.user.deleteMany({ where: { OR: [{ role: "client" }, { email: "second@example.com" }] } });
  await printer("/_reset");
  await camera("/_reset", {});
  const admin = await db.user.findFirstOrThrow({ where: { role: "admin" } }); // npm run db:seed
  const person = (name: string, initials: string, role: "client" | "admin" = "client") => {
    const email = `${role === "admin" ? "second" : name.split(" ")[0]!.toLowerCase()}@example.com`;
    return db.user.create({ data: { email, name, initials, role, emailVerified: true, invitedById: admin.id } });
  };
  const [ayla, bruno, chloe, kwame] = [await person("Ayla Berg", "AY"), await person("Bruno Falk", "BF"), await person("Chloe Marsh", "CM"), await person("Kwame Mensah", "KW", "admin")];
  const [rubenB, aylaB, brunoB, chloeB, kwameB] = [await signIn(admin), await signIn(ayla), await signIn(bruno), await signIn(chloe), await signIn(kwame)];
  const nobody = new Browser();
  const end = (b: Browser, view: string) => b.send("DELETE", view);

  const documented = Object.keys((await aylaB.send("GET", "/api/openapi.json")).body.paths).filter((path) => /camera|replay/.test(path));
  check("with a camera the API document has the seven for people and the two for a tool", documented.length === 9, documented.join(" "));

  // ------------------------------------------------------------------
  section("nobody reads the camera while nobody watches");
  await Promise.all([aylaB.page("/board"), aylaB.page("/watch"), aylaB.page("/replays"), rubenB.page("/queue")]);
  const aylaView = await openView(aylaB);
  await pause(1_000);
  check("not for a page, nor for a view that has only been opened", (await seen()).asked.length === 0, await seen());
  const one = await watch(aylaB, aylaView);
  for (const by = Date.now() + 5_000; one.bytes < 6_000 && Date.now() < by;) await pause(50);
  const during = await seen();
  check("watching opens one connection", during.open === 1 && during.asked.length === 1, during);
  check("to the one address, for the picture and no sound, and tells the camera nothing of who asks",
        during.asked[0]?.url === "/api/stream.mp4?src=printer&video=h264" && during.asked[0].headers.sort().join() === "connection,host" , during.asked);
  check("what comes says what it is, and is for one person",
        one.status === 200 && /^video\/mp4; codecs="avc1\.64[0-9A-F]{4}"$/.test(one.type ?? "") && one.headers.get("cache-control") === "private, no-store" && one.first.toString("latin1", 4, 8) === "ftyp", one.type);
  const second = await openView(brunoB);
  const two = await watch(brunoB, second);
  check("a second person is a second connection", await until(2, 3_000) !== null, await seen());
  one.hangUp();
  check("when one hangs up theirs closes, at once, and the other’s does not", (await until(1, 2_000)) !== null && two.over === null, await seen());
  two.hangUp();
  check("and with the last there are none", await until(0, 2_000) !== null, await seen());
  await end(brunoB, second);
  const again = await watch(aylaB, aylaView);
  check("the same view can be taken up again", again.status === 200 && await until(1, 2_000) !== null);
  const instead = await watch(aylaB, aylaView);
  check("and has one connection, not two", instead.status === 200 && await untilOver(again, 2_000) !== null && (await seen()).open === 1, await seen());
  await end(aylaB, aylaView);
  check("giving the view back ends the video and the connection", await untilOver(instead, 2_000) !== null && await until(0, 2_000) !== null, await seen());
  check("and the view is over", (await aylaB.send("GET", `${aylaView}/live`)).status === 410 && (await aylaB.send("GET", `${aylaView}/still`)).status === 410);
  const before = (await seen()).asked.length;
  await pause(2_500);
  check("then nothing is asked of it any more", (await seen()).asked.length === before && (await seen()).open === 0);

  // ------------------------------------------------------------------
  section("who is asking");
  const brunoView = await openView(brunoB);
  const doors: Array<[string, string]> = [["POST", "/api/camera/views"], ["DELETE", brunoView], ["GET", `${brunoView}/live`], ["GET", `${brunoView}/still`], ["GET", `${brunoView}/printing`], ["GET", "/api/replays"], ["GET", "/api/replays/x/video"]];
  const out = await Promise.all(doors.map(([m, p]) => nobody.send(m, p)));
  check("signed out, every door is a 401", out.every((r) => r.status === 401), out.map((r) => r.status));
  check("and the pages lead to sign-in", (await Promise.all(["/watch", "/replays", "/replays/x"].map((p) => nobody.send("GET", p)))).every((r) => r.status === 307 && r.headers.get("location")?.includes("/signin")));
  const others = await Promise.all(["live", "still", "printing"].map((what) => aylaB.send("GET", `${brunoView}/${what}`)));
  check("somebody else’s view is over, as far as they can tell, and one that never was", others.every((r) => r.status === 410) && (await aylaB.send("GET", `/api/camera/views/${randomUUID()}/live`)).status === 410, others.map((r) => r.status));
  await end(aylaB, brunoView);
  check("nor can they end it", (await brunoB.send("GET", `${brunoView}/printing`)).status === 200);
  check("another site’s page can open none", (await aylaB.send("POST", "/api/camera/views", undefined, { origin: "https://elsewhere.example" })).status === 403);
  const steered = await brunoB.send("GET", `${brunoView}/still?src=other&url=http://elsewhere.example/`);
  check("nothing in a request changes what the camera is asked", steered.status === 200 && (await seen()).asked.at(-1)?.url === "/api/frame.jpeg?src=printer", (await seen()).asked.at(-1));

  section("stills, for a browser that cannot take the video");
  check("a still is a whole JPEG for one person", steered.headers.get("content-type") === "image/jpeg" && steered.headers.get("cache-control") === "private, no-store" && Buffer.from(steered.text, "latin1").equals(fixture("still.jpg")));
  check("one a second is enough", (await brunoB.send("GET", `${brunoView}/still`)).status === 429);
  check("and its connection is closed with it", await until(0, 2_000) !== null);
  await end(brunoB, brunoView);

  // ------------------------------------------------------------------
  section("watching is not using the app");
  const unattended = await openView(chloeB);
  // As if she had last done something ten minutes ago, of the twenty there are.
  const runsOut = new Date(Date.now() + 10 * 60_000);
  await db.session.updateMany({ where: { userId: chloe.id }, data: { expiresAt: runsOut } });
  const lastsUntil = async () => Math.max(...(await db.session.findMany({ where: { userId: chloe.id } })).map((x) => x.expiresAt.getTime()));
  const byItself = await watch(chloeB, unattended);
  byItself.hangUp();
  const asks = [(await chloeB.send("GET", `${unattended}/printing`)).status, (await chloeB.send("GET", `${unattended}/still`)).status, (await chloeB.send("DELETE", unattended)).status];
  check("what a page left open asks for by itself does not put off the end of a session",
        byItself.status === 200 && asks.every((status) => status === 200) && await lastsUntil() === runsOut.getTime(), [byItself.status, asks, (await lastsUntil() - runsOut.getTime()) / 1000]);
  const anew = await openView(chloeB);
  check("somebody who begins to watch does", await lastsUntil() > runsOut.getTime() + 9 * 60_000);
  await end(chloeB, anew);
  await until(0, 2_000);

  // ------------------------------------------------------------------
  section("how many");
  const mine = [await openView(aylaB), await openView(aylaB)];
  const third = await aylaB.send("POST", "/api/camera/views");
  check("two views a person", third.status === 429 && /other windows/.test(third.body.error), third.text);
  await end(aylaB, mine[0]!);
  mine[0] = await openView(aylaB);
  const theirs = [await openView(brunoB), await openView(brunoB), await openView(chloeB), await openView(chloeB)];
  const full = await rubenB.send("POST", "/api/camera/views");
  check("six in all, for an admin too", full.status === 503 && /Too many people/.test(full.body.error), full.text);
  const kept = await watch(aylaB, mine[1]!);
  await pause(16_000);
  const late = await rubenB.send("POST", "/api/camera/views");
  check("one that nobody uses for fifteen seconds makes room", late.status === 201 && (await aylaB.send("GET", `${mine[0]}/live`)).status === 410, late.text);
  check("one that is being watched does not", kept.over === null && (await seen()).open === 1);
  kept.hangUp();
  await Promise.all([end(aylaB, mine[1]!), end(rubenB, `/api/camera/views/${late.body.view.id}`), ...theirs.map((view, i) => end(i < 2 ? brunoB : chloeB, view))]);

  // ------------------------------------------------------------------
  section("a camera that is off, slow or not one");
  await until(0, 2_000);
  const elsewhereBefore = (await seen()).elsewhere;
  let bad = await openView(chloeB);
  const tries: Array<[string, "live" | "still"]> = [
    ["error", "live"], ["redirect", "live"], ["sound", "live"], ["junk", "live"], ["endless", "live"], ["error", "still"], ["redirect", "still"], ["junk", "still"], ["half", "still"],
  ];
  for (const [how, kind] of tries) {
    await camera("/_set", { [kind]: how });
    if (kind === "still") await pause(1_050);
    const r = await chloeB.send("GET", `${bad}/${kind}`);
    check(`${kind}, ${how}: it is not answering, and nothing is left open`, r.status === 502 && r.body?.error === "The camera is not answering." && await until(0, 2_000) !== null, `${r.status} ${r.text.slice(0, 200)}`);
  }
  check("a redirect is not followed", (await seen()).elsewhere === elsewhereBefore);
  await camera("/_set", { live: "hang", still: "ok" });
  const hung = new AbortController();
  const waiting = chloeB.raw(`${APP}${bad}/live`, { signal: hung.signal }).catch(() => null);
  check("one that does not answer is waited for", await until(1, 2_000) !== null);
  hung.abort();
  await waiting;
  check("and let go when the browser goes", await until(0, 2_000) !== null, await seen());
  const from = Date.now();
  const never = await chloeB.send("GET", `${bad}/live`);
  check("or after twenty seconds", never.status === 502 && Date.now() - from > 19_000 && Date.now() - from < 23_000 && await until(0, 2_000) !== null, `${never.status} ${Date.now() - from}`);
  await camera("/_set", { live: "cut" });
  const cut = await watch(chloeB, bad);
  check("a video that ends there ends here", cut.status === 200 && await untilOver(cut, 4_000) !== null && await until(0, 2_000) !== null);
  await end(chloeB, bad);
  bad = await openView(chloeB);
  await camera("/_set", { live: "stall" });
  const stalled = await watch(chloeB, bad);
  const gaveUp = await untilOver(stalled, 20_000);
  check("one that stops coming is closed after fifteen seconds", gaveUp !== null && gaveUp > 13_000 && await until(0, 2_000) !== null, gaveUp);
  await end(chloeB, bad);
  await camera("/_set", { live: "ok" });

  // ------------------------------------------------------------------
  section("losing the right to watch while watching");
  const sees = await Promise.all([aylaB, brunoB, rubenB].map(async (b) => watch(b, await openView(b))));
  check("three watch", sees.every((w) => w.status === 200) && await until(3, 3_000) !== null, await seen());
  await db.user.update({ where: { id: ayla.id }, data: { banned: true } });
  await brunoB.send("POST", "/api/auth/sign-out", {});
  const gone = await Promise.all([untilOver(sees[0]!, 13_000), untilOver(sees[1]!, 13_000)]);
  check("somebody suspended loses it within ten seconds, and so does somebody who signed out", gone.every((ms) => ms !== null && ms < 12_000), gone);
  check("their connections are closed, and the third goes on", await until(1, 1_000) !== null && sees[2]!.over === null, await seen());
  check("and cannot come back", (await aylaB.send("POST", "/api/camera/views")).status === 401 && (await brunoB.send("POST", "/api/camera/views")).status === 401);
  await db.user.update({ where: { id: ayla.id }, data: { banned: false } });
  const back = await signIn(bruno);
  brunoB.jar = back.jar;
  const chloeW = await watch(chloeB, await openView(chloeB));
  await db.instanceSettings.upsert({ where: { id: "instance" }, create: { id: "instance", cameraAdminsOnly: true }, update: { cameraAdminsOnly: true } });
  check("when it becomes the admins’ alone, a member’s view ends as well", (await untilOver(chloeW, 13_000)) !== null && sees[2]!.over === null);
  const shut = await Promise.all([aylaB.send("POST", "/api/camera/views"), aylaB.send("GET", "/watch"), aylaB.page("/replays"), rubenB.page("/replays")]);
  check("then a member is refused, has no such page and is shown no way to it",
        shut[0]!.status === 403 && shut[1]!.status === 404 && shut[2]!.status === 200 && !shut[2]!.text.includes('href="/watch"') && /<nav.*href="\/replays".*<\/nav>/.test(shut[2]!.text) && shut[3]!.text.includes('href="/watch"'), shut.map((r) => r.status));
  await db.instanceSettings.update({ where: { id: "instance" }, data: { cameraAdminsOnly: null } });
  sees[2]!.hangUp();
  await until(0, 2_000);

  // ------------------------------------------------------------------
  section("the owner’s setting");
  const menu = /<nav.*<\/nav>/.exec((await chloeB.page("/library")).text)?.[0] ?? "";
  check("the menu has one entry for all of it", menu.includes('href="/watch"') && !menu.includes('href="/replays"'), menu);
  const settingsPage = await rubenB.page("/admin/settings");
  check("is on the settings page, not ticked", /data-setting="cameraAdminsOnly"/.test(settingsPage.text) && !/name="cameraAdminsOnly"[^>]*checked/.test(settingsPage.text));

  // ------------------------------------------------------------------
  let models = 0;
  async function ticket(b: Browser, title: string, status: "Requested" | "Accepted" | "Printing" | "Delivery" | "Done"): Promise<number> {
    const form = new FormData();
    form.set("file", new File([stl(20 + ++models, 20, 10) as BlobPart], "part.stl"));
    for (const [k, value] of Object.entries({ title, material: "PETG", colorName: "Slate", quantity: "1", tip: "A beer", note: "" })) form.set(k, value);
    const r = await b.send("POST", "/api/upload", form);
    const id = r.body?.id ?? r.body?.story?.id ?? r.body?.storyId;
    if (!id) throw new Error(`no ticket: ${r.status} ${r.text.slice(0, 200)}`);
    await db.story.update({ where: { id }, data: { status } });
    return id;
  }
  /** A print on a ticket's record, as if it had been attached and seen. */
  async function job(storyId: number, taskId: string, state: "printing" | "finished" | "failed", printingAt = new Date()) {
    const look = await db.printerConfirmation.create({
      data: { byId: admin.id, byName: "Ruben", expiresAt: printingAt, spentAt: printingAt, printerId: "00000000000stand", history: [], taskId: "", film: null },
    });
    return db.printJob.create({ data: {
      taskId, filename: "plate.goo", sha256: "1".repeat(64), about: { layers: 100 }, byId: admin.id, byName: "Ruben",
      printingAt, confirmationId: look.id,
      tickets: { create: { storyId, modelSha256: "0".repeat(64), state, note: state === "failed" ? "Ayla’s vase fell off" : null } },
    } });
  }

  section("what is printing");
  const vase = await ticket(aylaB, "Ayla’s secret vase", "Printing");
  await job(vase, "plate-0", "printing");
  const idleView = await openView(brunoB);
  const idle = await brunoB.send("GET", `${idleView}/printing`);
  check("an idle printer is idle", idle.body?.printing?.state === "idle" && idle.body.printing.ticket === null, idle.text);
  await end(brunoB, idleView);
  await pause(15_100); // An answer is good for that long, for everybody.
  await printer("/_set", { machine: [1], printStatus: 3, taskId: "plate-0", filename: "plate.goo", layer: 412, layers: 1000, ticks: 3_600_000, totalTicks: 9_000_000 });
  const [va, vb, vr] = [await openView(aylaB), await openView(brunoB), await openView(rubenB)];
  const heard = async () => (await printer("/_seen") as { connections: number }).connections;
  const talks = await heard();
  const [pa, pb, pr] = (await Promise.all([[aylaB, va], [brunoB, vb], [rubenB, vr]].map(([b, view]) => (b as Browser).send("GET", `${view as string}/printing`)))).map((r) => r.body.printing);
  check("the layer and the time left are for everybody", [pa, pb, pr].every((p) => p.state === "printing" && p.layer === 412 && p.layers === 1000 && p.secondsLeft === 5400), [pa, pb, pr]);
  check("whose it is, only for who may open the ticket", pa.ticket?.title === "Ayla’s secret vase" && pr.ticket?.id === vase && pb.ticket === null && !JSON.stringify(pb).includes("Ayla") && !JSON.stringify(pb).includes("goo"), pb);
  check("and the printer was asked once for the three of them", await heard() === talks + 1, `${talks} ${await heard()}`);
  await Promise.all([end(aylaB, va), end(brunoB, vb), end(rubenB, vr)]);
  check("outside a view nobody can have it asked", (await aylaB.send("GET", `${va}/printing`)).status === 410);
  check("a ticket that is printing leads to the camera", (await aylaB.page(`/story/${vase}`)).text.includes("Watch it print"));

  // ------------------------------------------------------------------
  section("sending a replay");
  const op = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    nobody.send(method, `/api/operator/replays${path}`, body, { "x-operator-token": TOKEN, "x-on-behalf-of": kwame.id, ...headers });
  /** As if these, and no others, had been attached to that print. */
  async function onPlate(taskId: string, tickets: number[]) {
    const print = await db.printJob.findUnique({ where: { taskId }, include: { tickets: true } });
    if (!print) return;
    await db.printJobTicket.deleteMany({ where: { jobId: print.id, storyId: { notIn: tickets } } });
    await db.printJobTicket.createMany({ skipDuplicates: true, data: tickets.map((storyId) => ({ jobId: print.id, storyId, modelSha256: "0".repeat(64), state: print.tickets[0]!.state })) });
  }
  const named = (taskId: string, file: Buffer) => op("POST", "", { taskId, size: file.length, sha256: sha256(file) });
  async function opened(taskId: string, tickets: number[], file: Buffer) {
    await onPlate(taskId, tickets);
    return named(taskId, file);
  }
  async function sendReplay(taskId: string, tickets: number[], file: Buffer, piece = 8 * 1024 * 1024): Promise<Answer> {
    const r = await opened(taskId, tickets, file);
    if (!r.body?.upload) return r;
    for (let i = r.body.upload.received; i < file.length; i += piece) {
      const p = await op("PUT", `/${r.body.upload.id}?offset=${i}`, file.subarray(i, i + piece));
      if (p.status !== 200) return p;
    }
    return op("POST", `/${r.body.upload.id}`);
  }
  const lamp = await ticket(brunoB, "Bruno’s birthday lamp", "Delivery");
  const mug = await ticket(aylaB, "Ayla’s mug", "Done");
  const fresh = await ticket(chloeB, "Chloe’s idea", "Requested");
  await job(mug, "plate-1", "finished", new Date(Date.now() - 3 * 86_400_000));
  const film = replayFile(1, 200_000);
  check("a session does nothing there, nor the wrong token, nor nobody’s name",
        (await rubenB.send("POST", "/api/operator/replays", {})).status === 401 && (await op("POST", "", {}, { "x-operator-token": `${TOKEN}x` })).status === 401 &&
        (await op("POST", "", {}, { "x-on-behalf-of": ayla.id })).status === 403);
  const nonsense = await Promise.all([{}, { taskId: "../x", tickets: [mug], size: 1, sha256: "0".repeat(64) }, { taskId: "plate-1", size: 0, sha256: "0".repeat(64) }, { taskId: "plate-1", size: 1, sha256: "0".repeat(64), url: "http://x" }].map((b) => op("POST", "", b)));
  check("what does not say enough, or says more, is a 400", nonsense.every((r) => r.status === 400), nonsense.map((r) => r.text));
  const claimed = await op("POST", "", { taskId: "plate-1", tickets: [mug, lamp], size: film.length, sha256: sha256(film) });
  check("the sender has no say in whose print it was: the record has it", claimed.status === 400 && /^tickets: /.test(claimed.body.error) && await db.printReplay.count() === 0, claimed.text);
  const unknown = await opened("plate-9", [mug], film);
  check("a print that none of them has on record is refused", unknown.status === 409 && /on record/.test(unknown.body.error), unknown.text);
  const byHand = await probe({ CAMERA_URL: "http://127.0.0.1:9", CAMERA_STREAM: "printer", PRINTER_ADDRESS: "", PROBE_TICKETS: JSON.stringify([[mug], null, [mug, 999_999], [mug, fresh]]) });
  check("but not where there is no printer to put one there", (byHand.answers.sent as unknown[])[0] === true, byHand);
  check("  there the sender has to say which: tickets that exist, and were not only asked for", (byHand.answers.sent as unknown[]).slice(1).join() === "400,404,409", byHand);
  await db.printReplay.deleteMany();
  check("so is one of half a gigabyte and a byte", (await op("POST", "", { taskId: "plate-1", size: 512 * 1024 * 1024 + 1, sha256: "0".repeat(64) })).status === 413);

  const first = await opened("plate-1", [mug, lamp], film);
  check("otherwise there is an upload", first.status === 201 && first.body.replay === null && first.body.upload.received === 0 && first.body.upload.pieceBytes === 8 * 1024 * 1024, first.text);
  const up = first.body.upload.id as string;
  await op("PUT", `/${up}?offset=0`, film.subarray(0, 100_000));
  const twice = await op("PUT", `/${up}?offset=0`, film.subarray(0, 100_000));
  check("a piece sent twice is told where to go on", twice.status === 409 && twice.body.received === 100_000, twice.text);
  check("finishing early is refused", (await op("POST", `/${up}`)).status === 409);
  check("more than was said is refused", (await op("PUT", `/${up}?offset=100000`, Buffer.alloc(200_000))).status === 400);
  check("nobody sees one that has not all arrived", (await aylaB.send("GET", "/api/replays")).body.replays.length === 0);
  const resumed = await opened("plate-1", [lamp, mug], film);
  check("opened again it goes on from there", resumed.body.upload.id === up && resumed.body.upload.received === 100_000, resumed.text);
  const whole = await sendReplay("plate-1", [lamp, mug], film);
  check("and is finished, with what the file says of itself",
        whole.status === 200 && whole.body.replay.seconds === 6 && whole.body.replay.width === 320 && whole.body.replay.tickets.join() === [lamp, mug].sort((a, b) => a - b).join(), whole.text);
  const id = whole.body.replay.id as string;
  const repeat = await sendReplay("plate-1", [lamp, mug], film);
  check("the same again is answered with that one", repeat.status === 200 && repeat.body.replay.id === id && repeat.body.upload === null);
  check("two tickets, one row and one file", await db.printReplay.count() === 1 && (await videos()).length === 1, await videos());
  const [row] = await trail("replay.attached");
  check("the trail has who, through what, and which tickets", row?.actorEmail === "second@example.com" && (row.detail as { via?: string; tickets?: string[] }).via === "operator token" && (row.detail as { tickets: string[] }).tickets.length === 2, row);
  for (const [what, file, why] of [["not a video", Buffer.from("<html>".repeat(50)), /not an MP4/], ["cut short", film.subarray(0, film.length - 9), /cut short/]] as const) {
    const r = await sendReplay("plate-1", [mug], Buffer.from(file));
    check(`${what} is refused, in words, and leaves the one before`, r.status === 422 && why.test(r.body.error) && (await videos()).length === 1 && await db.printReplay.count() === 1, r.text);
  }
  const lied = await op("POST", "", { taskId: "plate-1", size: good.length, sha256: "a".repeat(64) });
  await op("PUT", `/${lied.body.upload.id}?offset=0`, good);
  check("so is another file than was named", (await op("POST", `/${lied.body.upload.id}`)).status === 422 && (await videos()).length === 1);
  check("refusals are on the trail", (await trail("replay.refused")).length >= 6);

  // ------------------------------------------------------------------
  section("who may watch a replay");
  const lists = await Promise.all([aylaB, brunoB, chloeB, rubenB].map((b) => b.send("GET", "/api/replays")));
  const titles = lists.map((r) => r.body.replays.flatMap((x: { tickets: Array<{ title: string }> }) => x.tickets.map((t) => t.title)).sort().join("|"));
  check("each sees it by their own ticket, an admin by both, and somebody with none not at all",
        titles.join("; ") === "Ayla’s mug; Bruno’s birthday lamp; ; Ayla’s mug|Bruno’s birthday lamp", titles);
  const aylaSees = [await aylaB.page("/replays"), await aylaB.page(`/replays/${id}`), await aylaB.page(`/story/${mug}`), { ...lists[0]!, text: JSON.stringify(lists[0]!.body) }];
  check("nothing she is shown has his name, his title or his ticket’s number",
        aylaSees.every((p) => p.status === 200 && !/Bruno|birthday|lamp/.test(p.text) && !p.text.includes(`PPP-${100 + lamp}`) && !p.text.includes(`/story/${lamp}"`)), aylaSees.map((p) => `${p.status} ${/.{40}(Bruno|birthday|lamp).{40}/.exec(p.text)?.[0] ?? ""}`));
  check("nor that somebody else’s was on it", !/"others|others":|more ticket/i.test(aylaSees[3]!.text) && Object.keys(lists[0]!.body.replays[0]).sort().join() === "height,id,outcome,printedAt,seconds,size,tickets,url,width", Object.keys(lists[0]!.body.replays[0]));
  check("her ticket has it, to play", aylaSees[2]!.text.includes(`src="/api/replays/${id}/video#t=0.1"`) && /<video[^>]* controls/.test(aylaSees[2]!.text) && !/autoplay/i.test(aylaSees[2]!.text));
  const film1 = `/api/replays/${id}/video`;
  const get = (b: Browser, headers: Record<string, string> = {}, path = film1) => b.send("GET", path, undefined, headers);
  const all = await get(aylaB);
  check("she gets the very file", all.status === 200 && all.headers.get("content-type") === "video/mp4" && all.headers.get("accept-ranges") === "bytes" && sha256(Buffer.from(all.text, "latin1")) === sha256(film), all.status);
  check("somebody with no ticket on it is told there is none, on the page as well, and it is on the trail",
        (await get(chloeB)).status === 404 && (await chloeB.send("GET", `/replays/${id}`)).status === 404 && (await trail("file.refused")).length === 1);
  const part = await get(brunoB, { range: "bytes=100-199" });
  check("a part is that part", part.status === 206 && part.headers.get("content-range") === `bytes 100-199/${film.length}` && Buffer.from(part.text, "latin1").equals(film.subarray(100, 200)), `${part.status} ${part.headers.get("content-range")}`);
  const probed = await get(brunoB, { range: "bytes=0-1" });
  check("Safari’s first question is answered", probed.status === 206 && probed.text.length === 2);
  check("the last part too", Buffer.from((await get(brunoB, { range: "bytes=-50" })).text, "latin1").equals(film.subarray(-50)));
  const past = await get(brunoB, { range: `bytes=${film.length}-` });
  check("past the end is a 416", past.status === 416 && past.headers.get("content-range") === `bytes */${film.length}`, past.status);
  check("a part of another version is the whole", (await get(brunoB, { range: "bytes=0-1", "if-range": '"other"' })).status === 200 && (await get(brunoB, { range: "bytes=0-1", "if-range": part.headers.get("etag")! })).status === 206);
  const head = await brunoB.send("HEAD", film1);
  check("asked for its head, it gives that", head.status === 200 && head.headers.get("accept-ranges") === "bytes" && head.headers.get("etag") === part.headers.get("etag") && head.text === "", head.status);
  await db.user.update({ where: { id: bruno.id }, data: { banned: true } });
  check("suspended, every part is a 401", (await get(brunoB, { range: "bytes=0-1" })).status === 401);
  await db.user.update({ where: { id: bruno.id }, data: { banned: false } });

  // A browser that reads slowly: the app has to notice by asking again who it is.
  const big = await sendReplay("plate-0", [vase], replayFile(7, 60 * 1024 * 1024));
  const slow = await aylaB.raw(`${APP}/api/replays/${big.body.replay.id}/video`);
  const reader = slow.body!.getReader();
  let got = (await reader.read()).value!.length;
  await db.user.update({ where: { id: ayla.id }, data: { banned: true } });
  await pause(11_000);
  const broke = await (async () => { for (;;) { const r = await reader.read(); if (r.done) return "done"; got += r.value.length; } })().catch(() => "broken off");
  check("a long one is broken off for somebody suspended meanwhile", broke === "broken off" && got < 61 * 1024 * 1024, `${broke} ${got}`);
  await db.user.update({ where: { id: ayla.id }, data: { banned: false } });
  await op("DELETE", `/${big.body.replay.id}`);

  // ------------------------------------------------------------------
  section("putting it right, and cleaning up");
  await opened("plate-1", [mug], film);
  check("sent again with one ticket, the other no longer has it", (await brunoB.send("GET", "/api/replays")).body.replays.length === 0 && (await get(brunoB)).status === 404 && (await get(aylaB)).status === 200 && (await trail("replay.tickets")).length === 1);
  const better = await sendReplay("plate-1", [mug, lamp], replayFile(2));
  check("a better film of the same print takes its place", better.status === 200 && better.body.replay.id !== id && await db.printReplay.count() === 1 && (await videos()).length === 1 && (await get(aylaB)).status === 404, better.text);
  const failedTry = await job(mug, "plate-2", "failed", new Date(Date.now() - 5 * 86_400_000));
  await sendReplay("plate-2", [mug], replayFile(3));
  const both = (await aylaB.send("GET", "/api/replays")).body.replays;
  check("a failed try can have one, says that it failed and not why, and comes after the newer", both.length === 2 && both[0].outcome === "finished" && both[1].outcome === "failed" && !(await aylaB.page("/replays")).text.includes("fell off"), both);
  const onTicket = await aylaB.page(`/story/${mug}`);
  check("her ticket plays the newest and leads to the other", (onTicket.text.match(/<video/g) ?? []).length === 1 && onTicket.text.includes(`href="/replays/${both[1].id}"`));
  const after = await aylaB.send("GET", `/api/replays?after=${both[0].id}`);
  check("the list goes on after the one named", after.body.replays.length === 1 && after.body.replays[0].id === both[1].id && after.body.nextCursor === null, after.text);

  // Eleven of two gigabytes that are only said to be there, and 20 are the limit.
  for (let i = 0; i < 11; i++) {
    await db.printReplay.create({ data: {
      taskId: `heavy-${i}`, storageKey: `heavy-${i}`, fileSize: 2_000_000_000, received: 2_000_000_000, sha256: "0".repeat(64), sentBy: "nobody",
      printedAt: new Date(), completedAt: new Date(), tickets: { create: { storyId: mug } },
    } });
  }
  const noRoom = await opened("plate-2", [mug], replayFile(4));
  check("with all of them past what they may take together, another is refused", noRoom.status === 507 && /no room/.test(noRoom.body.error), noRoom.text);
  await db.printReplay.deleteMany({ where: { taskId: { startsWith: "heavy-" } } });

  // A print that was attached to the wrong ticket, with its replay, and then to the right one.
  const [notHis, hers] = [await ticket(brunoB, "Bruno’s hook", "Accepted"), await ticket(aylaB, "Ayla’s hook", "Accepted")];
  const attach = async (id: number) => nobody.send("POST", `/api/operator/requests/${id}/job`, {
    filename: "hook.goo", modelSha256: sha256(Buffer.from((await rubenB.send("GET", `/api/models/${id}`)).text, "latin1")),
    sha256: "2".repeat(64), taskId: "plate-4", layers: 100, exposureS: 2,
  }, { "x-operator-token": TOKEN, "x-on-behalf-of": kwame.id });
  const first4 = await attach(notHis);
  const hook = await sendReplay("plate-4", [notHis], replayFile(6));
  const hookUrl = `/api/replays/${hook.body.replay?.id}/video`;
  const had = await get(brunoB, {}, hookUrl);
  const moved = await attach(hers);
  check("when a print’s record goes to another ticket, the first one no longer has its replay",
        first4.status === 201 && had.status === 200 && moved.status === 201 && (await get(brunoB, {}, hookUrl)).status === 404, [first4.text, had.status, moved.text]);
  const again4 = await sendReplay("plate-4", [hers], replayFile(6));
  const hersUrl = `/api/replays/${again4.body.replay?.id}/video`;
  check("and the other has it once it is sent for that one", (await get(aylaB, {}, hersUrl)).status === 200 && (await get(brunoB, {}, hersUrl)).status === 404, again4.text);
  await op("DELETE", `/${again4.body.replay?.id}`);

  // The record goes to another ticket between the last piece and the word that that was all.
  const lastFilm = replayFile(8, 200_000);
  await attach(notHis);
  const lastUp = (await named("plate-4", lastFilm)).body.upload.id as string;
  await op("PUT", `/${lastUp}?offset=0`, lastFilm);
  await attach(hers);
  const [tooLate, filed] = [await op("POST", `/${lastUp}`), (await trail("replay.attached")).length];
  check("an upload that has no ticket left is refused, and not said to be there",
        tooLate.status === 409 && /on record/.test(tooLate.body?.error ?? "") && await db.printReplay.count({ where: { taskId: "plate-4" } }) === 0 &&
        !JSON.stringify((await trail("replay.attached"))[filed - 1]?.detail).includes(sha256(lastFilm)), tooLate.text);
  const resent = await sendReplay("plate-4", [hers], lastFilm);
  check("  sent again it is for the right one", resent.body?.replay?.tickets.join() === String(hers), resent.text);
  await op("DELETE", `/${resent.body.replay?.id}`);

  // And while the upload is being opened: it waits for the ticket, which is let go of meanwhile.
  await attach(notHis);
  let opening: Promise<Answer> | undefined;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "story" WHERE "id" = ${notHis} FOR UPDATE`;
    opening = named("plate-4", lastFilm);
    for (let i = 0, waits = 0; i < 60 && !waits; i++) {
      await pause(50);
      [{ n: waits }] = await db.$queryRaw<[{ n: number }]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "query" LIKE '%"printReplayTicket"%'`;
    }
    await tx.printJobTicket.updateMany({ where: { job: { taskId: "plate-4" } }, data: { storyId: hers } });
  }, { timeout: 15_000 });
  const opens = await opening!;
  check("one that is opened while the record moves is refused, and the first ticket gets nothing",
        opens.status === 409 && await db.printReplayTicket.count({ where: { storyId: notHis } }) === 0, opens.text);
  await db.printReplay.deleteMany({ where: { taskId: "plate-4" } });

  await opened("plate-2", [mug], replayFile(4));
  await db.printReplay.updateMany({ where: { completedAt: null }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
  await db.printReplay.update({ where: { id: both[1].id }, data: { completedAt: new Date(Date.now() - 91 * 86_400_000) } });
  check("one past its time is shown to nobody at once", (await get(rubenB, {}, both[1].url)).status === 404 && (await rubenB.send("GET", `/replays/${both[1].id}`)).status === 404);
  await aylaB.send("GET", "/api/replays");
  check("and looking at the list removes it and the upload nobody finished", await db.printReplay.count() === 1 && (await videos()).length === 1, await videos());
  await db.printJob.delete({ where: { id: failedTry.id } });
  const solo = await ticket(chloeB, "Chloe’s clip", "Accepted");
  await job(solo, "plate-3", "failed");
  await sendReplay("plate-3", [solo], replayFile(5));
  // Not the moment to clear out others: the camera may have been switched off, and its settings with it.
  const { id: plate1, completedAt: arrived } = await db.printReplay.findUniqueOrThrow({ where: { id: better.body.replay.id } });
  await db.printReplay.update({ where: { id: plate1 }, data: { completedAt: new Date(Date.now() - 91 * 86_400_000) } });
  const withdrawn = await chloeB.send("DELETE", `/api/stories/${solo}`);
  check("a ticket withdrawn takes its own replay along, and nobody else’s, not even one past its time", withdrawn.status < 300 && await db.printReplay.count() === 1 && (await videos()).length === 1, `${withdrawn.status} ${await db.printReplay.count()}`);
  await db.printReplay.updateMany({ where: { id: plate1 }, data: { completedAt: arrived } });
  await onPlate("plate-1", [mug, lamp]);
  await db.printJobTicket.updateMany({ where: { storyId: lamp, job: { taskId: "plate-1" } }, data: { state: "failed", note: "Snapped" } });
  const outcomes = await Promise.all([aylaB, brunoB, rubenB].map(async (b) => (await b.send("GET", "/api/replays")).body.replays.find((r: { id: string }) => r.id === plate1)?.outcome));
  check("one piece failed: each is told how theirs ended, and who has both is told neither", outcomes[0] === "finished" && outcomes[1] === "failed" && outcomes[2] === null, outcomes);
  check("one can be taken away", (await op("DELETE", `/${better.body.replay.id}`)).status === 200 && await db.printReplay.count() === 0 && (await videos()).length === 0 && (await op("DELETE", `/${better.body.replay.id}`)).status === 404);
  await onPlate("plate-0", [mug]);
  await db.printJobTicket.updateMany({ where: { job: { taskId: "plate-0" } }, data: { state: "finished" } });

  // ------------------------------------------------------------------
  await inABrowser({ aylaB, brunoB, chloeB, rubenB, mug, lamp, sendReplay });

  section("what must not have been said");
  const leaks = said.filter((text) => /camera-stub|go2rtc|:4060|frame\.jpeg|stream\.mp4|CAMERA_URL|storageKey|replays\/20/.test(text) && !text.includes('"openapi"'));
  check(`the camera’s address, or where a file is kept, in any of ${said.length / 2} answers`, leaks.length === 0, leaks[0]?.slice(0, 400));

  await db.printReplay.deleteMany();
  await rm(join(MODELS_ROOT, "replays"), { recursive: true, force: true }).catch(() => { /* The container's own, and a few kilobytes. */ });
  await db.story.deleteMany();
  await db.printJob.deleteMany();
  await db.printerConfirmation.deleteMany();
  await db.user.deleteMany({ where: { id: kwame.id } });
  await camera("/_reset", {});
  await printer("/_reset");
  console.info(`\n${passed} checks passed, ${failures.length} failed` + (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""));
  process.exitCode = failures.length ? 1 : 0;
}

type Cast = {
  aylaB: Browser; brunoB: Browser; chloeB: Browser; rubenB: Browser; mug: number; lamp: number;
  sendReplay: (taskId: string, tickets: number[], file: Buffer) => Promise<Answer>;
};

async function inABrowser({ aylaB, brunoB, chloeB, rubenB, mug, lamp, sendReplay }: Cast) {
  section("in a browser");
  if (!CHROME) throw new Error("No Chrome or Chromium found. Set CHROME_PATH.");
  await until(0, 2_000);
  const chrome = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const complaints: string[] = [];
    async function tab(b: Browser, phone = false): Promise<Page> {
      const context = await chrome.createBrowserContext();
      const page = await context.newPage();
      page.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) complaints.push(m.text()); });
      page.on("pageerror", (e) => complaints.push(String(e)));
      await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 900 });
      await context.setCookie(...[...b.jar].map(([name, value]) => ({ name, value, domain: new URL(APP).hostname, path: "/" })));
      return page;
    }
    const state = (page: Page, is: string, timeout = 15_000) => page.waitForSelector(`[data-live="${is}"]`, { timeout }).then(() => true, () => false);
    const press = async (page: Page, words: string) => page.evaluate((w) => { [...document.querySelectorAll("button")].find((b) => b.textContent === w)!.click(); }, words);
    const front = (page: Page, hidden: boolean) => page.evaluate(`Object.defineProperty(document, "hidden", { configurable: true, value: ${hidden} }); document.dispatchEvent(new Event("visibilitychange"))`);

    const page = await tab(aylaB);
    await page.goto(`${APP}/watch`);
    const plays = await state(page, "live");
    const moving = await page.evaluate(async () => { const v = document.querySelector("video")!; const was = v.currentTime; await new Promise((r) => setTimeout(r, 1_500)); return { wide: v.videoWidth, on: v.currentTime - was, muted: v.muted }; });
    check("the video plays, without sound, on one connection", plays && moving.wide === 320 && moving.on > 0.7 && moving.muted && (await seen()).open === 1, { plays, moving, seen: (await seen()).open });
    await front(page, true);
    check("hidden behind another tab, the camera is let go", await until(0, 3_000) !== null, await seen());
    await front(page, false);
    check("and in front again it goes on", await state(page, "live") && await until(1, 3_000) !== null);
    await page.click('a[href="/replays"]');
    check("leaving for another page lets it go", await until(0, 5_000) !== null, await seen());
    await page.click('nav a[href="/watch"]');
    check("coming back by a link works too", await state(page, "live"));
    await page.focus("main button");
    await page.keyboard.press("Enter");
    check("it stops with a key", await state(page, "stopped") && await until(0, 3_000) !== null);
    await press(page, "Watch");
    await state(page, "live");
    await page.close();
    check("closing the tab lets it go", await until(0, 3_000) !== null, await seen());

    // The minute this stack gives a view. The same one for a page and for a script.
    const patient = await tab(brunoB, true);
    const plain = await watch(chloeB, await openView(chloeB));
    const since = Date.now();
    await patient.goto(`${APP}/watch`);
    const phoneLive = await state(patient, "live");
    const fits = await patient.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    check("on a phone’s screen it plays and fits", phoneLive && fits, { phoneLive, fits });

    const old = await tab(aylaB);
    await old.evaluateOnNewDocument(() => { Object.defineProperty(window, "MediaSource", { value: undefined }); Object.defineProperty(window, "ManagedMediaSource", { value: undefined }); });
    await old.goto(`${APP}/watch`);
    check("a browser that cannot take the video gets stills", await state(old, "stills") && await old.waitForFunction(() => document.querySelector("img[alt]")?.getAttribute("src")?.startsWith("blob:"), { timeout: 5_000 }).then(() => true, () => false));
    await camera("/_set", { still: "dark" });
    check("a dark one is said to be dark", await old.waitForFunction(() => document.body.innerText.includes("It is dark in there"), { timeout: 8_000 }).then(() => true, () => false));
    await old.close();
    const began = (await seen()).asked.length;
    await camera("/_set", { live: "silent", still: "ok" });
    const silent = await tab(aylaB);
    await silent.goto(`${APP}/watch`);
    const gotStills = await state(silent, "stills", 40_000);
    const askedLive = (await seen()).asked.slice(began).filter((a) => a.url.includes("stream.mp4")).length;
    check("a video that begins and never has a picture gives way to stills, after two tries", gotStills && askedLive === 2, { gotStills, askedLive });
    await silent.close();
    await camera("/_set", { live: "error", still: "error" });
    const broken = await tab(aylaB);
    await broken.goto(`${APP}/watch`);
    check("a camera that is off is said to be off, and the page is still there", await state(broken, "off", 25_000) && (await broken.$("nav a")) !== null);
    await camera("/_set", { live: "ok", still: "ok" });
    await press(broken, "Try again");
    check("and trying again works once it is back", await state(broken, "live"));
    await broken.goto("about:blank");

    const ran = await untilOver(plain, 70_000);
    const lasted = Date.now() - since;
    check("after its minute a view is over", ran !== null && lasted > 58_000 && lasted < 63_000, lasted);
    check("the page asks whether anybody is there, with the connection closed", await state(patient, "asking", 10_000) && await until(0, 3_000) !== null, await seen());
    const count = (await seen()).asked.length;
    await pause(2_500);
    check("and does not ask the camera until somebody says so", (await seen()).asked.length === count);
    await press(patient, "Yes, go on");
    check("a yes goes on", await state(patient, "live"));
    await patient.close();

    const crowd = [await openView(aylaB), await openView(aylaB)];
    const busy = await tab(aylaB);
    await busy.goto(`${APP}/watch`);
    check("in a third window it is said to be busy", await state(busy, "busyYou"));
    await Promise.all(crowd.map((view) => aylaB.send("DELETE", view)));

    // The replay, played and wound on.
    const sent = await sendReplay("plate-0", [mug, lamp], replayFile(9));
    for (const phone of [false, true]) {
      const film = await tab(aylaB, phone);
      await film.goto(`${APP}/story/${mug}`);
      const wound = await film.evaluate(async () => {
        const v = document.querySelector("video")!;
        const still = v.paused;
        v.currentTime = 4;
        await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
        await v.play();
        await new Promise((r) => setTimeout(r, 700));
        return { still, at: v.currentTime, wide: v.videoWidth, fits: document.documentElement.scrollWidth <= window.innerWidth };
      });
      check(`a replay on a ticket waits to be played, plays, and can be wound on (${phone ? "phone" : "desktop"})`, wound.still && wound.at > 4.2 && wound.wide === 320 && wound.fits, { wound, sent: sent.text.slice(0, 200) });
      await film.close();
    }
    const listPage = await tab(rubenB, true);
    await listPage.goto(`${APP}/replays`);
    await listPage.focus("[data-replay] a");
    await Promise.all([listPage.waitForNavigation({ waitUntil: "networkidle0" }).catch(() => {}), listPage.keyboard.press("Enter")]);
    check("the list opens one with a key", await listPage.waitForSelector("video[controls]", { timeout: 5_000 }).then(() => true, () => false));
    check("nothing was refused by the policy, and nothing threw", complaints.length === 0, complaints);
  } finally {
    await chrome.close();
  }
  check("with the browser gone no connection is left", await until(0, 3_000) !== null, await seen());
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
