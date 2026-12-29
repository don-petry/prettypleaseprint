/**
 * End-to-end check of the request token.
 *
 *   npm run verify:helper
 *
 * `REQUEST_TOKEN` lets the owner's own script add models to the library and
 * open requests for people. Half of this suite is what it can do. The other
 * half is what it cannot: be anybody, reach any other route, or do any of the
 * things an admin does to a request. What it added it may also change, and the
 * largest section is about that: a file is replaced whole or not at all, by
 * whoever knew which one was there, and the old one is kept.
 *
 * The app under test needs the token below; docker-compose.test.yml sets it.
 *
 * DESTRUCTIVE: wipes users, stories and the library. Development database only.
 */
import "./_env";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { zipSync } from "fflate";

import { db } from "../src/lib/db";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";
import { atOnce } from "./_race";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
/** Listed directly, for the reason `verify-upload.ts` gives. */
const MODELS_ROOT = resolve(process.env.MODELS_ROOT ?? "./data/uploads");
const TOKEN = "stand-in-for-a-request-token-0123456789";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) =>
  console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

class Browser {
  jar = new Map<string, string>();
  private store(r: Response) {
    for (const line of r.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      const k = pair!.slice(0, i).trim();
      const v = pair!.slice(i + 1).trim();
      if (!v || line.includes("Max-Age=0")) this.jar.delete(k);
      else this.jar.set(k, v);
    }
  }
  private headers(): Record<string, string> {
    const h: Record<string, string> = { origin: APP };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return h;
  }
  async raw(url: string, init: RequestInit = {}) {
    const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers ?? {}), ...this.headers() } });
    this.store(r);
    return r;
  }
  async page(path: string) {
    const r = await this.raw(`${APP}${path}`);
    return { status: r.status, html: await r.text() };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async json(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await this.raw(`${APP}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
}

/** A real 12-triangle binary STL. */
function stlBox(x: number, y: number, z: number): Uint8Array {
  const p = [[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]];
  const faces = [[0,1,2],[0,2,3],[4,6,5],[4,7,6],[0,4,5],[0,5,1],
                 [1,5,6],[1,6,2],[2,6,7],[2,7,3],[3,7,4],[3,4,0]];
  const tris = faces.map((f) => f.flatMap((i) => p[i]!));
  const buf = new Uint8Array(84 + tris.length * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, tris.length, true);
  let off = 84;
  for (const t of tris) {
    for (let i = 0; i < 9; i++) view.setFloat32(off + 12 + i * 4, t[i]!, true);
    off += 50;
  }
  return buf;
}

/** The same box as a 3MF, whose faces all share their corners. */
function threeMfBox(x: number, y: number, z: number): Uint8Array {
  const p = [[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]];
  const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,5,4],[0,1,5],
                 [1,6,5],[1,2,6],[2,7,6],[2,3,7],[3,4,7],[3,0,4]];
  return zipSync({
    "3D/3dmodel.model": new TextEncoder().encode(
      '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">' +
      `<resources><object id="1" type="model"><mesh><vertices>${p.map(([a, b, c]) => `<vertex x="${a}" y="${b}" z="${c}"/>`).join("")}</vertices>` +
      `<triangles>${faces.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("")}</triangles></mesh></object></resources>` +
      '<build><item objectid="1"/></build></model>'),
  });
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** Every file the library has on the disk, half-written ones included. */
const libraryFiles = async () =>
  (await readdir(join(MODELS_ROOT, "library"), { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().join("\n");

async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b, APP, usernameFor(user.email));
  return b;
}

type Answer = { status: number; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The script: no cookie jar and no Origin, only the header. */
async function helper(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const form = body instanceof FormData;
  const r = await fetch(`${APP}/api/helper/${path}`, {
    method,
    redirect: "manual",
    headers: {
      "x-request-token": TOKEN,
      ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

function modelForm(fields: Record<string, string>, bytes?: Uint8Array, filename = "part.stl") {
  const form = new FormData();
  if (bytes) form.set("file", new File([bytes as BlobPart], filename));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return form;
}

type Unread = { status: number; read: boolean };
type Probe = { refused: string | null; answers: Record<string, number>; oversized: Unread | null; replacing: Record<string, Unread> };
/**
 * The same routes in an app started with another REQUEST_TOKEN, or none.
 *
 * Not `execFileSync`: it stops this process for seconds, in which the app
 * closes the connection `fetch` kept open and `fetch` does not hear of it.
 */
async function probe(token: string | undefined, sends: string, entries: Record<string, number> = {}): Promise<Probe> {
  const { REQUEST_TOKEN: _, ...env } = process.env;
  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx",
    ["--import", "./scripts/_server-only.mjs", "scripts/request-token-probe.ts"],
    {
      encoding: "utf8",
      env: { ...env, PROBE_SENDS: sends, PROBE_ENTRIES: JSON.stringify(entries), ...(token === undefined ? {} : { REQUEST_TOKEN: token }) } as NodeJS.ProcessEnv,
    },
  );
  return JSON.parse(/^PROBE (.*)$/m.exec(stdout)?.[1] ?? '{"refused":null,"answers":{},"oversized":null,"replacing":{}}') as Probe;
}

const WISH = { material: "PETG", colorName: "Slate", quantity: 2, tip: "A beer", note: "Whenever suits." };
const storyRow = (id: number) => db.story.findUniqueOrThrow({ where: { id } });
const texts = async (recipientId: string) =>
  (await db.notification.findMany({ where: { recipientId } })).map((n) => n.text).join(" | ");

async function main() {
  section("setup");
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await db.auditEvent.deleteMany();
  await db.notification.deleteMany();
  await db.story.deleteMany();
  await db.libraryModel.deleteMany();
  await db.verification.deleteMany();
  await db.session.deleteMany();
  await db.invite.deleteMany();
  await db.user.deleteMany({ where: { role: "client" } });

  const admin = await db.user.findFirst({ where: { role: "admin" } });
  if (!admin) throw new Error("No admin — run npm run db:seed");
  const person = (email: string, name: string, initials: string, banned: boolean | null = false) =>
    db.user.create({ data: { email, name, initials, role: "client", emailVerified: true, invitedById: admin.id, banned } });
  const ayla = await person("ayla@office.example", "Ayla Berg", "AY");
  // The column is nullable, and nothing there is not a suspension.
  const jonas = await person("jonas@office.example", "Jonas Weiss", "JO", null);
  const kwame = await person("kwame@office.example", "Kwame Mensah", "KW", true);

  const ruben = await signIn(admin);
  const aylaB = await signIn(ayla);
  const jonasB = await signIn(jonas);

  // ------------------------------------------------------------------
  section("off unless it is set, and set properly");
  const off = await probe(undefined, TOKEN);
  check("with no REQUEST_TOKEN every endpoint is a 404, token or not",
        Object.keys(off.answers).length === 10 && Object.values(off.answers).every((s) => s === 404), JSON.stringify(off));
  check("and the app starts as it always did", off.refused === null, off.refused ?? "");
  const empty = await probe("", "");
  check("an empty one is the same, and an empty header does not match it",
        empty.refused === null && Object.keys(empty.answers).length === 10 && Object.values(empty.answers).every((s) => s === 404),
        JSON.stringify(empty));
  const short = "only-thirty-one-characters-long";
  const tooShort = await probe(short, short);
  check("one of 31 characters stops the app, by name and without quoting it",
        short.length === 31 && (tooShort.refused ?? "").includes("REQUEST_TOKEN") && !(tooShort.refused ?? "").includes(short),
        JSON.stringify(tooShort));
  const spaced = await probe(`${TOKEN} `, TOKEN);
  check("so does one with a space in it", (spaced.refused ?? "").includes("REQUEST_TOKEN"), JSON.stringify(spaced));

  // ------------------------------------------------------------------
  section("only the token opens it");
  const answers = await helper("GET", "people");
  if (answers.status === 404) {
    throw new Error(`The app has no request token. Start it with REQUEST_TOKEN=${TOKEN}, as docker-compose.test.yml does.`);
  }
  const doors: Array<[string, string]> = [
    ["GET", "people"], ["GET", "options"], ["GET", "library"], ["GET", "library/1"], ["POST", "library"],
    ["PATCH", "library/1"], ["PUT", "library/1/model"],
    ["GET", "requests"], ["GET", "requests/1"], ["POST", "requests"],
  ];
  for (const [what, headers] of Object.entries<Record<string, string>>({
    "no token": { "x-request-token": "" },
    "a wrong one": { "x-request-token": `${TOKEN.slice(0, -1)}0` },
    "the start of it": { "x-request-token": TOKEN.slice(0, 32) },
    "it as a bearer token": { "x-request-token": "", authorization: `Bearer ${TOKEN}` },
  })) {
    const got = await Promise.all(doors.map(async ([m, p]) => (await helper(m, p, undefined, headers)).status));
    check(`${what}: 401 from all ${doors.length}`, got.every((s) => s === 401), got.join(" "));
  }
  const sessions = await Promise.all(doors.map(async ([m, p]) => (await ruben.json(m, `/api/helper/${p}`)).status));
  check("an admin's session: 401 as well", sessions.every((s) => s === 401), sessions.join(" "));
  const foreign = await helper("POST", "requests", {}, { origin: "https://evil.example" });
  check("a write from another site's page is refused, token and all", foreign.status === 403, `status ${foreign.status}`);

  // ------------------------------------------------------------------
  section("what can be asked for, and for whom");
  const people: Array<{ id: string }> = answers.body?.people ?? [];
  check("people are listed with an id, a name and an address, and nothing else",
        JSON.stringify(people.find((p) => p.id === ayla.id)) ===
          JSON.stringify({ id: ayla.id, name: "Ayla Berg", email: "ayla@office.example" }), JSON.stringify(answers.body));
  check("everybody but the one who is suspended",
        people.map((p) => p.id).sort().join() === [admin.id, ayla.id, jonas.id].sort().join());
  const petg = await db.catalogMaterial.findFirstOrThrow({ where: { name: "PETG" } });
  const before = await helper("GET", "options");
  await db.catalogMaterial.update({ where: { id: petg.id }, data: { resin: true } });
  const after = await helper("GET", "options");
  await db.catalogMaterial.update({ where: { id: petg.id }, data: { resin: petg.resin } });
  const listed = (r: Answer) => r.body?.materials?.find((m: { name: string }) => m.name === "PETG");
  check("the options have materials with their colours and whether each is resin",
        listed(before)?.resin === false && listed(after)?.resin === true &&
        listed(before).colors.some((c: { name: string }) => c.name === "Slate"), JSON.stringify(before.body).slice(0, 400));
  check("the tips, the size of the printer and whether estimates are set up",
        before.body.tips.some((t: { label: string }) => t.label === "A beer") && "buildVolume" in before.body &&
        typeof before.body.resinEstimates?.time === "boolean" && typeof before.body.resinEstimates?.cost === "boolean",
        JSON.stringify({ ...before.body, materials: undefined }));

  // ------------------------------------------------------------------
  section("adding to the library");
  const bytes = stlBox(20, 10, 5);
  const added = await helper("POST", "library", modelForm({
    title: "Cable clip", designer: "Mira Lund", license: "CC BY 4.0", sourceUrl: "https://models.example/cable-clip",
  }, bytes, "final_v3 (1).stl"));
  check("a file is added", added.status === 201, `${added.status} ${JSON.stringify(added.body)}`);
  const clip: number = added.body?.model?.id;
  const entry = await helper("GET", `library/${clip}`);
  check("and reads back with the digest of what was sent",
        entry.status === 200 && entry.body.sha256 === createHash("sha256").update(bytes).digest("hex"), JSON.stringify(entry.body));
  check("with the rest of what was said about it",
        entry.body.title === "Cable clip" && entry.body.designer === "Mira Lund" && entry.body.license === "CC BY 4.0" &&
        entry.body.source === "https://models.example/cable-clip" && entry.body.file.size === bytes.length);
  check("a member finds it in the library like any other",
        (await jonasB.json("GET", `/api/library/${clip}`)).body?.title === "Cable clip");
  const addedRow = await db.auditEvent.findFirst({ where: { action: "library.added", subject: `library:${clip}` } });
  check("the trail says the request token added it, and no person",
        addedRow?.actorId === null && addedRow?.actorEmail === "request token", JSON.stringify(addedRow));

  const entriesBefore = await db.libraryModel.count();
  const refusedAdds: Array<[string, number, unknown]> = [
    ["a file that is not a model", 422, modelForm({ title: "Not a model" }, new TextEncoder().encode("hello there"))],
    ["one with no title", 400, modelForm({}, stlBox(5, 5, 5))],
    ["a source link that is not a web address", 400, modelForm({ title: "Bad link", sourceUrl: "javascript:alert(1)" }, stlBox(5, 5, 5))],
    ["a form with no file", 400, modelForm({ title: "Nothing" })],
    ["a ticket's model, which an admin could copy", 400, { storyId: 1, title: "Somebody's" }],
  ];
  for (const [what, status, body] of refusedAdds) {
    const r = await helper("POST", "library", body);
    check(`${what}: ${status}`, r.status === status && typeof r.body?.error === "string", `status ${r.status}`);
  }
  const large = (await probe(TOKEN, TOKEN)).oversized;
  check("one that says it is a gigabyte: 413, with the route reading none of it",
        large?.status === 413 && !large.read, JSON.stringify(large));
  check("and none of those left an entry", (await db.libraryModel.count()) === entriesBefore);

  const hook: number = (await helper("POST", "library", modelForm({ title: "Desk hook" }, stlBox(30, 30, 8)))).body?.model?.id;
  const found = await helper("GET", "library?q=CABLE");
  check("search works as in the library",
        found.body?.models?.length === 1 && found.body.models[0].id === clip && found.body.nextCursor === null, JSON.stringify(found.body));
  const firstPage = await helper("GET", "library?limit=1");
  const nextPage = await helper("GET", `library?limit=1&before=${firstPage.body?.nextCursor}`);
  check("and so does paging",
        firstPage.body.models[0].id === hook && nextPage.body.models[0].id === clip && nextPage.body.nextCursor === null);
  check("a filter that does not parse is a 400", (await helper("GET", "library?limit=lots")).status === 400);

  // ------------------------------------------------------------------
  section("opening a request for somebody");
  await db.notification.deleteMany();
  const opened = await helper("POST", "requests", {
    personId: ayla.id, libraryId: clip, ...WISH,
    // None of which it may choose.
    status: "Accepted", uploaderId: jonas.id, storageKey: "models/elsewhere.stl",
  });
  check("it is opened", opened.status === 201, `${opened.status} ${JSON.stringify(opened.body)}`);
  const id: number = opened.body?.request?.id;
  const row = await storyRow(id);
  check("it is hers, and Requested, whatever else the body said",
        row.uploaderId === ayla.id && row.status === "Requested" && row.storageKey !== "models/elsewhere.stl", JSON.stringify(row));
  check("with the wish that was sent, and the title and link from the entry",
        row.quantity === 2 && row.note === WISH.note && row.material === "PETG" && row.title === "Cable clip" &&
        row.modelPageUrl === "https://models.example/cable-clip");
  check("the answer says whose it is",
        JSON.stringify(opened.body.request.person) === JSON.stringify({ id: ayla.id, name: "Ayla Berg", email: "ayla@office.example" }) &&
        opened.body.request.status === "Requested");
  check("she sees it in her list",
        (await aylaB.json("GET", "/api/stories")).body.stories.some((s: { id: number }) => s.id === id));
  check("another member does not, there or by its number",
        !(await jonasB.json("GET", "/api/stories")).body.stories.some((s: { id: number }) => s.id === id) &&
        (await jonasB.json("GET", `/api/stories/${id}`)).status === 404);

  const trail = await db.auditEvent.findFirst({ where: { action: "story.created", subject: `PPP-${100 + id}` } });
  const detail = (trail?.detail ?? {}) as Record<string, unknown>;
  check("the trail says the request token opened it, not her",
        trail?.actorId === null && trail?.actorEmail === "request token", JSON.stringify(trail));
  check("and who it was for", detail.for === "ayla@office.example" && detail.forName === "Ayla Berg" && detail.libraryId === clip,
        JSON.stringify(detail));
  const log = (await ruben.page("/admin/audit")).html;
  check("an admin reads both in the audit log", log.includes("request token") && log.includes("for: ayla@office.example"));

  check("the admin is told it was added for her", (await texts(admin.id)) === "“Cable clip” was added for Ayla Berg from the library.",
        await texts(admin.id));
  check("she is told it was requested for her", (await texts(ayla.id)) === "“Cable clip” was requested for you from the library.",
        await texts(ayla.id));
  check("and nobody else is told", (await db.notification.count()) === 2);

  await db.notification.deleteMany();
  const forOwner = await helper("POST", "requests", { personId: admin.id, libraryId: hook, ...WISH });
  check("one for an admin waits for a yes like any other",
        forOwner.status === 201 && forOwner.body.request.status === "Requested", `status ${forOwner.status}`);
  check("and tells them once", (await texts(admin.id)) === "“Desk hook” was requested for you from the library.", await texts(admin.id));
  const forJonas = await helper("POST", "requests", { personId: jonas.id, libraryId: hook, ...WISH, title: "Hook for the bench" });
  check("a title that is sent is used", forJonas.body?.request?.title === "Hook for the bench", JSON.stringify(forJonas.body));

  // ------------------------------------------------------------------
  section("changing what it added");
  const holed = stlBox(24, 16, 6);
  const first = holed.slice(0, holed.length - 50); // a triangle short, so three open edges
  new DataView(first.buffer).setUint32(80, 11, true);
  const bracket: number = (await helper("POST", "library", modelForm({
    title: "Shelf bracket", designer: "Mira Lund", license: "CC BY 4.0", sourceUrl: "https://models.example/bracket",
  }, first))).body?.model?.id;
  const reads = (at = bracket) => helper("GET", `library/${at}`);
  const v1 = (await reads()).body;
  check("a new entry is at version 1, with that one in its list",
        v1?.version === 1 && JSON.stringify(v1.versions) ===
          JSON.stringify([{ version: 1, createdAt: v1.createdAt, note: null, sha256: sha256(first) }]), JSON.stringify(v1));

  const patch = (body: unknown, at = bracket) => helper("PATCH", `library/${at}`, body);
  const renamed = await patch({ designer: "Mira Lund and Teo Falk" });
  check("one field is changed and the rest keep their values",
        renamed.status === 200 && renamed.body.model.designer === "Mira Lund and Teo Falk" && renamed.body.model.title === "Shelf bracket" &&
        renamed.body.model.license === "CC BY 4.0" && renamed.body.model.source === "https://models.example/bracket",
        `${renamed.status} ${JSON.stringify(renamed.body)}`);
  check("and the answer is the entry as it reads back", JSON.stringify(renamed.body?.model) === JSON.stringify((await reads()).body));
  check("the file and its version are as they were", renamed.body?.model?.version === 1 && renamed.body.model.sha256 === sha256(first));
  await Promise.all([patch({ designer: null }), patch({ license: "CC0" })]);
  const both = (await reads()).body;
  check("two changes at once to different fields are both kept", both.designer === null && both.license === "CC0", JSON.stringify(both));
  for (const [what, body] of Object.entries<Record<string, unknown>>({
    "an empty title": { title: " " }, "a source that is not a web address": { sourceUrl: "javascript:alert(1)" },
    "retiring it": { title: "Gone", retired: true }, "a field there is not": { title: "Gone", source: "https://models.example/other" },
  })) {
    const r = await patch(body);
    check(`${what}: 400`, r.status === 400 && typeof r.body?.error === "string", `${r.status} ${JSON.stringify(r.body)}`);
  }
  check("and none of those changed it", JSON.stringify((await reads()).body) === JSON.stringify(both));
  const patchRow = await db.auditEvent.findFirst({ where: { action: "library.updated", subject: `library:${bracket}` } });
  check("the trail says the token did it", patchRow?.actorId === null && patchRow?.actorEmail === "request token", JSON.stringify(patchRow));

  // ------------------------------------------------------------------
  section("replacing a file it added");
  const bytesOf = async (b: Browser, path: string) => new Uint8Array(await (await b.raw(`${APP}${path}`)).arrayBuffer());
  const put = (fields: Record<string, string>, file?: Uint8Array, name = "part.stl", at = bracket) =>
    helper("PUT", `library/${at}/model`, modelForm(fields, file, name));
  const open = await helper("POST", "requests", { personId: ayla.id, libraryId: bracket, ...WISH });
  const ticket = await storyRow(open.body?.request?.id);
  const firstRow = await db.libraryModel.findUniqueOrThrow({ where: { id: bracket } });
  const firstPicture = await aylaB.raw(`${APP}/api/library/${bracket}/picture`);
  const firstPng = sha256(new Uint8Array(await firstPicture.arrayBuffer()));
  const adminSees = async () => (await ruben.json("GET", `/api/library/${bracket}`)).body;
  check("it starts with three open edges", (await adminSees()).file.mesh.openEdges === 3);

  const second = threeMfBox(60, 40, 12);
  const good = { expectedSha256: sha256(first), note: "Closed the hole, and wider" };
  const filesBefore = await libraryFiles();
  const unchanged = async () =>
    JSON.stringify(await db.libraryModel.findUniqueOrThrow({ where: { id: bracket } })) === JSON.stringify(firstRow) &&
    (await db.libraryVersion.count({ where: { modelId: bracket } })) === 0 && (await libraryFiles()) === filesBefore;
  const wrong = await put({ ...good, expectedSha256: sha256(second) }, second, "part.3mf");
  check("the wrong digest: 409, which says to read the entry again",
        wrong.status === 409 && /read the entry again/i.test(wrong.body?.error), `${wrong.status} ${JSON.stringify(wrong.body)}`);
  const badPuts: Array<[string, number, unknown]> = [
    ["no digest", 400, modelForm({ note: good.note }, second, "part.3mf")],
    ["one that is not a digest", 400, modelForm({ ...good, expectedSha256: "abc123" }, second, "part.3mf")],
    ["no note", 400, modelForm({ expectedSha256: good.expectedSha256 }, second, "part.3mf")],
    ["an empty note", 400, modelForm({ ...good, note: "  " }, second, "part.3mf")],
    ["a note of two lines", 400, modelForm({ ...good, note: "Wider\nand taller" }, second, "part.3mf")],
    ["a note of 201 characters", 400, modelForm({ ...good, note: "x".repeat(201) }, second, "part.3mf")],
    ["no file", 400, modelForm(good)],
    ["a body that is not a form", 400, good],
    ["a file that is not a model", 422, modelForm(good, new TextEncoder().encode("hello there"))],
    ["an STL that says it is a 3MF", 422, modelForm(good, stlBox(5, 5, 5), "part.3mf")],
  ];
  for (const [what, status, body] of badPuts) {
    const r = await helper("PUT", `library/${bracket}/model`, body);
    check(`${what}: ${status}`, r.status === status && typeof r.body?.error === "string", `${r.status} ${JSON.stringify(r.body)}`);
  }
  check("and after all of those the entry is as it was, with no file left over", await unchanged());

  // A row in the way of the one the replacement writes, so the write fails
  // after the new file is on the disk.
  const planted = await db.libraryVersion.create({
    data: { modelId: bracket, version: 1, sha256: "0".repeat(64), fileSize: 1, storageKey: "library/planted.stl", createdAt: new Date() },
  });
  const failed = await put(good, second, "part.3mf");
  await db.libraryVersion.delete({ where: { id: planted.id } });
  check("a write that fails is a 500, and leaves the entry and the disk as they were", failed.status === 500 && (await unchanged()),
        `status ${failed.status}`);

  const replaced = await put({ ...good, expectedSha256: good.expectedSha256.toUpperCase() }, second, "whatever (2).3mf");
  const now = replaced.body?.model;
  check("the right digest replaces it, under the same number",
        replaced.status === 200 && now.id === bracket && now.version === 2 && now.sha256 === sha256(second), `${replaced.status} ${JSON.stringify(replaced.body)}`);
  check("the answer is the entry as it reads back", JSON.stringify(now) === JSON.stringify((await reads()).body));
  check("the versions are newest first, each with its note and digest",
        now?.versions.length === 2 && now.versions[0].version === 2 && now.versions[0].note === good.note && now.versions[0].sha256 === sha256(second) &&
        now.versions[0].createdAt > now.createdAt && JSON.stringify(now.versions[1]) === JSON.stringify(v1.versions[0]), JSON.stringify(now?.versions));
  check("the name, type, size and dimensions are the new file's",
        now?.file.filename === "shelf-bracket.3mf" && now.file.mimeType === "model/3mf" && now.file.size === second.length &&
        now.file.dims !== v1.file.dims && /60 × 40 × 12/.test(now.file.dims), JSON.stringify(now?.file));
  check("so are the counted edges", (await adminSees()).file.mesh.openEdges === 0, JSON.stringify((await adminSees()).file));
  check("what the entry says is not changed by it", now?.title === "Shelf bracket" && now.license === "CC0");
  const secondPicture = await aylaB.raw(`${APP}/api/library/${bracket}/picture`, { headers: { "if-none-match": firstPicture.headers.get("etag") ?? "" } });
  check("a browser that kept the old picture is sent the new one",
        secondPicture.status === 200 && sha256(new Uint8Array(await secondPicture.arrayBuffer())) !== firstPng, `status ${secondPicture.status}`);
  check("a member downloads the new file", sha256(await bytesOf(jonasB, `/api/library/${bracket}/model`)) === sha256(second));
  const files = await libraryFiles();
  check("the old file and its picture are still on the disk", filesBefore.split("\n").every((f) => files.split("\n").includes(f)));
  check("the open ticket has the file it was opened with, and is not touched",
        JSON.stringify(await storyRow(ticket.id)) === JSON.stringify(ticket) && sha256(await bytesOf(aylaB, `/api/models/${ticket.id}`)) === sha256(first));
  const later = await helper("POST", "requests", { personId: ayla.id, libraryId: bracket, ...WISH });
  check("one opened after it has the new file", sha256(await bytesOf(aylaB, `/api/models/${later.body?.request?.id}`)) === sha256(second));

  const putRow = await db.auditEvent.findFirst({ where: { action: "library.replaced", subject: `library:${bracket}` } });
  const putDetail = (putRow?.detail ?? {}) as Record<string, unknown>;
  check("the trail has the version, both digests, the note, and that the token did it",
        putRow?.actorId === null && putRow?.actorEmail === "request token" && putDetail.version === 2 && putDetail.note === good.note &&
        putDetail.fromSha256 === sha256(first) && putDetail.sha256 === sha256(second), JSON.stringify(putRow));
  check("and none for the ones that were refused",
        (await db.auditEvent.count({ where: { action: "library.replaced", subject: `library:${bracket}` } })) === 1);

  const same = await put({ expectedSha256: sha256(second), note: "The same again" }, second, "part.3mf");
  check("the file it already has makes no version",
        same.status === 200 && JSON.stringify(same.body.model) === JSON.stringify(now) && (await libraryFiles()) === files, `${same.status} ${JSON.stringify(same.body)}`);

  const rivals = [stlBox(10, 10, 10), stlBox(11, 11, 11)];
  const { results: outcome, waiting } = await atOnce(bracket, () =>
    rivals.map((file, i) => put({ expectedSha256: sha256(second), note: `Rival ${i}` }, file)));
  check("two at once really were at once", waiting === 2, `${waiting} waiting`);
  check("one replaces it and the other is told to read it again",
        outcome.map((r) => r.status).sort().join() === "200,409" && /read the entry again/i.test(outcome.find((r) => r.status === 409)?.body?.error ?? ""),
        JSON.stringify(outcome.map((r) => [r.status, r.body?.error])));
  const won = outcome.findIndex((r) => r.status === 200);
  const afterRace = (await reads()).body;
  check("there is one new version, and it is the winner's",
        afterRace.version === 3 && afterRace.versions.length === 3 && won >= 0 && afterRace.sha256 === sha256(rivals[won]!), JSON.stringify(afterRace));
  // The winner's model and its picture.
  check("and the loser's file is gone", (await libraryFiles()).split("\n").length === files.split("\n").length + 2);

  // ------------------------------------------------------------------
  section("what it did not add, it cannot change");
  const upload = async (title: string) => {
    const r = await ruben.raw(`${APP}/api/library`, { method: "POST", body: modelForm({ title }, stlBox(9, 9, 9)) });
    return ((await r.json()) as { model: { id: number } }).model.id;
  };
  const foreignEntry = await upload("Door wedge");
  const wedge = await db.libraryModel.findUniqueOrThrow({ where: { id: foreignEntry } });
  for (const [what, r] of Object.entries({
    "what an admin's entry says": await patch({ title: "Mine now" }, foreignEntry),
    "its file": await put({ expectedSha256: sha256(stlBox(9, 9, 9)), note: "Mine now" }, second, "part.3mf", foreignEntry),
  })) check(`${what}: 403, with the reason`, r.status === 403 && /added/.test(r.body?.error ?? ""), `${r.status} ${JSON.stringify(r.body)}`);
  check("it can still read it, versions and all", (await reads(foreignEntry)).body?.versions?.length === 1);
  check("and it is as it was",
        JSON.stringify(await db.libraryModel.findUniqueOrThrow({ where: { id: foreignEntry } })) === JSON.stringify(wedge));
  const unread = (await probe(TOKEN, TOKEN, { own: bracket, foreign: foreignEntry })).replacing;
  check("neither that nor one that says it is a gigabyte has its body read",
        unread.foreign?.status === 403 && !unread.foreign.read && unread.own?.status === 413 && !unread.own.read, JSON.stringify(unread));
  await db.libraryModel.update({ where: { id: bracket }, data: { retiredAt: new Date() } });
  const gone = [await patch({ title: "Back" }), await put({ expectedSha256: afterRace.sha256, note: "Back" }, second, "part.3mf"),
                await patch({ title: "Nothing" }, 999_999), await put(good, second, "part.3mf", 999_999)];
  check("a retired entry of its own and one that is not there: 404", gone.every((r) => r.status === 404), gone.map((r) => r.status).join(" "));

  // ------------------------------------------------------------------
  section("which entries count as its own, from before that was recorded");
  const migration = readFileSync("prisma/migrations/20261228220000_library_versions/migration.sql", "utf8");
  const backfill = migration.slice(migration.indexOf('UPDATE "libraryModel"'));
  const tokenRow = { actorId: null, actorEmail: "request token" };
  const leaver = await db.user.create({ data: { email: "leaver@example.com", name: "Lena Vogt", initials: "LV", role: "client", emailVerified: true } });
  const cases: Array<[string, boolean, Array<{ actorId: string | null; actorEmail: string | null; at?: Date }>]> = [
    ["the token added it", true, [tokenRow]],
    ["an admin did", false, [{ actorId: admin.id, actorEmail: admin.email }]],
    ["somebody whose account is gone did", false, [{ actorId: leaver.id, actorEmail: leaver.email }]],
    ["the trail does not say", false, []],
    ["the trail names nobody", false, [{ actorId: null, actorEmail: null }]],
    ["the trail says both", false, [tokenRow, { actorId: admin.id, actorEmail: admin.email }]],
    ["the row is older than the entry", false, [{ ...tokenRow, at: new Date(Date.now() - 86_400_000) }]],
  ];
  const staged: number[] = [];
  for (const [i, [title, , rows]] of cases.entries()) {
    const { id: at } = await db.libraryModel.create({
      data: { title, filename: "old.stl", fileSize: 1, mimeType: "model/stl", storageKey: `library/staged-${i}.stl` },
    });
    staged.push(at);
    for (const who of rows) await db.auditEvent.create({ data: { action: "library.added", subject: `library:${at}`, ...who } });
  }
  await db.user.delete({ where: { id: leaver.id } });
  await db.libraryModel.updateMany({ data: { tokenAdded: false } });
  await db.$executeRawUnsafe(backfill);
  for (const [i, [title, own]] of cases.entries()) {
    const found = await db.libraryModel.findUniqueOrThrow({ where: { id: staged[i]! } });
    check(`${title}: ${own ? "its own" : "not its own"}`, found.tokenAdded === own);
  }
  check("and of the ones added here, those it added",
        (await db.libraryModel.findMany({ where: { id: { in: [clip, bracket, foreignEntry] } }, orderBy: { id: "asc" } }))
          .map((e) => e.tokenAdded).join() === "true,true,false");
  await db.libraryModel.deleteMany({ where: { id: { in: [...staged, bracket, foreignEntry] } } });
  await db.story.deleteMany({ where: { id: { in: [ticket.id, later.body?.request?.id] } } });

  // ------------------------------------------------------------------
  section("what it refuses to open");
  await db.libraryModel.update({ where: { id: hook }, data: { retiredAt: new Date() } });
  const tickets = await db.story.count();
  const told = await db.notification.count();
  const refusals: Array<[string, number, Record<string, unknown>]> = [
    ["for somebody who is suspended", 404, { personId: kwame.id }],
    ["for nobody here", 404, { personId: "nobody-at-all" }],
    ["for nobody named", 400, { personId: undefined }],
    ["for an address instead of an id", 400, { personId: "ayla@office.example" }],
    ["of an entry that is retired", 409, { libraryId: hook }],
    ["of an entry that is not there", 404, { libraryId: 999_999 }],
    ["of no entry", 400, { libraryId: undefined }],
    ["in a material that is not on the shelf", 400, { material: "Unobtainium" }],
    ["in a colour that is not on the shelf", 400, { colorName: "Octarine" }],
    ["with a tip that is not on the list", 400, { tip: "A yacht, obviously" }],
    ["of none", 400, { quantity: 0 }],
  ];
  for (const [what, status, change] of refusals) {
    const r = await helper("POST", "requests", { personId: ayla.id, libraryId: clip, ...WISH, ...change });
    check(`${what}: ${status}`, r.status === status && typeof r.body?.error === "string", `${r.status} ${JSON.stringify(r.body)}`);
  }
  check("and none of those opened a ticket or told anybody",
        (await db.story.count()) === tickets && (await db.notification.count()) === told);
  check("the retired entry is not in the list, by its number, or for the asking",
        (await helper("GET", "library")).body.models.every((m: { id: number }) => m.id !== hook) &&
        (await helper("GET", "library?retired=true")).body.models.every((m: { id: number }) => m.id !== hook) &&
        (await helper("GET", `library/${hook}`)).status === 404);

  // ------------------------------------------------------------------
  section("reading requests back");
  const hers = await helper("GET", `requests?person=${ayla.id}`);
  check("one person's, and only theirs",
        hers.body?.requests?.map((r: { id: number }) => r.id).join() === String(id) && hers.body.nextCursor === null &&
        hers.body.requests[0].person.email === "ayla@office.example", JSON.stringify(hers.body));
  const owners = await helper("GET", `requests?person=${admin.id}`);
  check("an admin's are theirs, not everybody's",
        owners.body?.requests?.map((r: { id: number }) => r.id).join() === String(forOwner.body?.request?.id), JSON.stringify(owners.body));
  const one = await helper("GET", `requests/${id}`);
  check("one by its number, with whose it is and where it stands",
        one.status === 200 && one.body.ref === `PPP-${100 + id}` && one.body.person.id === ayla.id && one.body.status === "Requested");
  check("without where the file is kept", !JSON.stringify([one.body, hers.body, entry.body]).includes(row.storageKey) &&
        !JSON.stringify([one.body, entry.body]).toLowerCase().includes("storagekey"));
  check("for nobody named, 400; for the suspended and the unknown, 404",
        (await helper("GET", "requests")).status === 400 &&
        (await helper("GET", `requests?person=${kwame.id}`)).status === 404 &&
        (await helper("GET", "requests?person=nobody-at-all")).status === 404);
  check("a number no request has is a 404, however large",
        (await helper("GET", "requests/999999")).status === 404 && (await helper("GET", "requests/99999999999")).status === 404);

  // ------------------------------------------------------------------
  section("there is no route for anything else");
  const absent: Array<[string, string, unknown?]> = [
    ...["approve", "advance", "decline", "flag", "withdraw", "comments", "priority", "requeue", "model"]
      .flatMap((verb): Array<[string, string, unknown?]> => [["POST", `requests/${id}/${verb}`, { reason: "no", body: "hello" }], ["GET", `requests/${id}/${verb}`]]),
    ["DELETE", `requests/${id}`], ["PATCH", `requests/${id}`, { status: "Accepted" }], ["PUT", `requests/${id}`, { status: "Accepted" }],
    ["DELETE", `library/${clip}`], ["PUT", `library/${clip}`, { retired: true }], ["POST", `library/${clip}/versions`, { version: 1 }],
    ["GET", `library/${clip}/versions`], ["DELETE", `library/${clip}/versions`], ["GET", `library/${clip}/model`], ["DELETE", `library/${clip}/model`], ["POST", `library/${clip}/request`, WISH],
    ["POST", "people", { email: "new@office.example" }], ["PATCH", `people/${ayla.id}`, { role: "admin" }], ["POST", "invites", { email: "new@office.example" }],
    ["POST", "options", { buildVolume: null }],
  ];
  const got = await Promise.all(absent.map(async ([m, p, b]) => [`${m} ${p}`, (await helper(m, p, b)).status] as const));
  check(`${absent.length} things it might try are 404 or 405`, got.every(([, s]) => s === 404 || s === 405),
        got.filter(([, s]) => s !== 404 && s !== 405).map(([p, s]) => `${p} ${s}`).join(", "));

  // ------------------------------------------------------------------
  section("and it is worth nothing on any other route");
  const elsewhere: Array<[string, string, unknown?]> = [
    ["GET", "/api/stories"], ["GET", `/api/stories/${id}`], ["DELETE", `/api/stories/${id}`],
    ["POST", `/api/stories/${id}/advance`], ["POST", `/api/stories/${id}/decline`], ["POST", `/api/stories/${id}/flag`, { reason: "No good" }],
    ["GET", `/api/stories/${id}/comments`], ["POST", `/api/stories/${id}/comments`, { body: "hello" }],
    ["POST", `/api/stories/${id}/priority`, { priority: "high" }], ["POST", `/api/stories/${id}/requeue`, {}],
    ["GET", "/api/library"], ["GET", `/api/library/${clip}`], ["POST", "/api/library", { storyId: id, title: "Copied" }],
    ["PATCH", `/api/library/${clip}`, { retired: true }], ["POST", `/api/library/${clip}/request`, WISH],
    ["PUT", `/api/library/${clip}/model`, {}], ["POST", `/api/library/${clip}/versions`, { version: 1 }],
    ["GET", `/api/library/${clip}/model`], ["GET", `/api/models/${id}`], ["GET", "/api/catalog"],
    ["GET", "/api/notifications"], ["POST", "/api/notifications/read", {}], ["POST", "/api/upload", {}],
    ["POST", "/api/import", {}], ["POST", "/api/import/files", {}], ["GET", "/api/openapi.json"],
  ];
  const carried: Record<string, Record<string, string>> = {
    "in its own header": { "x-request-token": TOKEN },
    "as a bearer token": { authorization: `Bearer ${TOKEN}` },
    "as a session cookie": { cookie: `ppp.session_token=${TOKEN}` },
  };
  for (const [how, headers] of Object.entries(carried)) {
    const statuses = await Promise.all(elsewhere.map(async ([method, path, body]) => {
      const r = await fetch(`${APP}${path}`, {
        method, redirect: "manual",
        headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return [`${method} ${path}`, r.status] as const;
    }));
    check(`${how}: 401 from all ${elsewhere.length}`, statuses.every(([, s]) => s === 401),
          statuses.filter(([, s]) => s !== 401).map(([p, s]) => `${p} ${s}`).join(", "));
    const session = await fetch(`${APP}/api/auth/get-session`, { headers });
    check(`${how}: it is nobody's session`, ["null", ""].includes(await session.text()));
    const pages = await Promise.all(["/queue", "/admin/invites", "/admin/audit"].map(async (path) =>
      (await fetch(`${APP}${path}`, { headers, redirect: "manual" })).status));
    check(`${how}: no page opens`, pages.every((s) => s >= 300 && s < 400), pages.join(" "));
  }
  const untouched = await storyRow(id);
  const shelf = await db.libraryModel.findUniqueOrThrow({ where: { id: clip } });
  check("after all of that the request and the entry are as they were",
        untouched.updatedAt.getTime() === row.updatedAt.getTime() && untouched.status === "Requested" &&
        shelf.title === "Cable clip" && shelf.retiredAt === null &&
        (await db.comment.count()) === 0 && (await db.invite.count()) === 0 && (await db.story.count()) === tickets);
  check("an admin's yes still moves it",
        (await ruben.json("POST", `/api/stories/${id}/advance`)).status === 200 &&
        (await helper("GET", `requests/${id}`)).body.status === "Accepted");
  check("the token is nowhere in the trail or the notifications",
        !JSON.stringify([await db.auditEvent.findMany(), await db.notification.findMany()]).includes(TOKEN));

  // ------------------------------------------------------------------
  section("teardown");
  await db.story.deleteMany();
  await db.libraryModel.deleteMany();
  check("nothing is left for the next suite", (await db.story.count()) === 0 && (await db.libraryModel.count()) === 0);

  console.info(
    `\n${passed} checks passed, ${failures.length} failed` +
      (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
  );
  process.exitCode = failures.length ? 1 : 0;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
