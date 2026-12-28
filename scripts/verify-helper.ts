/**
 * End-to-end check of the request token.
 *
 *   npm run verify:helper
 *
 * `REQUEST_TOKEN` lets the owner's own script add models to the library and
 * open requests for people. Half of this suite is what it can do. The other
 * half is what it cannot: be anybody, reach any other route, or do any of the
 * things an admin does to a request.
 *
 * The app under test needs the token below; docker-compose.test.yml sets it.
 *
 * DESTRUCTIVE: wipes users, stories and the library. Development database only.
 */
import "./_env";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import { db } from "../src/lib/db";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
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

type Probe = { refused: string | null; answers: Record<string, number>; oversized: { status: number; read: boolean } | null };
/**
 * The same routes in an app started with another REQUEST_TOKEN, or none.
 *
 * Not `execFileSync`: it stops this process for seconds, in which the app
 * closes the connection `fetch` kept open and `fetch` does not hear of it.
 */
async function probe(token: string | undefined, sends: string): Promise<Probe> {
  const { REQUEST_TOKEN: _, ...env } = process.env;
  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx",
    ["--import", "./scripts/_server-only.mjs", "scripts/request-token-probe.ts"],
    {
      encoding: "utf8",
      env: { ...env, PROBE_SENDS: sends, ...(token === undefined ? {} : { REQUEST_TOKEN: token }) } as NodeJS.ProcessEnv,
    },
  );
  return JSON.parse(/^PROBE (.*)$/m.exec(stdout)?.[1] ?? '{"refused":null,"answers":{},"oversized":null}') as Probe;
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
        Object.keys(off.answers).length === 8 && Object.values(off.answers).every((s) => s === 404), JSON.stringify(off));
  check("and the app starts as it always did", off.refused === null, off.refused ?? "");
  const empty = await probe("", "");
  check("an empty one is the same, and an empty header does not match it",
        empty.refused === null && Object.keys(empty.answers).length === 8 && Object.values(empty.answers).every((s) => s === 404),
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
    ["PATCH", `library/${clip}`, { title: "Mine now", retired: true }], ["DELETE", `library/${clip}`],
    ["GET", `library/${clip}/model`], ["POST", `library/${clip}/request`, WISH],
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
