/**
 * End-to-end check of the shared library.
 *
 *   npm run verify:library
 *
 * Models an admin adds, that anyone signed in may browse and request. Drives
 * the real pages, forms and endpoints, and looks at the stored files from
 * outside the app, because most of what is promised here is about files: who
 * owns which copy, and what is still on the disk after somebody lets go.
 *
 * The last section needs a browser. A grid that quietly downloads every model
 * in it renders exactly the same HTML as one that does not.
 *
 * DESTRUCTIVE: wipes users, stories and the library. Development database only.
 */
import "./_env";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import puppeteer from "puppeteer-core";

import { db } from "../src/lib/db";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
/** Read directly, for the reason `verify-upload.ts` gives. */
const MODELS_ROOT = resolve(process.env.MODELS_ROOT ?? "./data/uploads");
/** The real executable, not a launcher; see `verify-passkey.ts`. */
const CHROME =
  process.env.CHROME_PATH ??
  [
    "/snap/chromium/current/usr/lib/chromium-browser/chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find((candidate) => existsSync(candidate));

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) =>
  console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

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
  /** Replay the one server-action form that contains every substring. */
  async submit(path: string, contains: string[], values: Record<string, string> = {}) {
    const { html } = await this.page(path);
    const form = (html.match(/<form\b[\s\S]*?<\/form>/g) ?? []).find((f) => contains.every((s) => f.includes(s)));
    if (!form) throw new Error(`no form with ${contains.join(", ")} on ${path}`);
    const body = new FormData();
    for (const tag of form.match(/<input\b[^>]*>/g) ?? []) {
      if (!tag.includes('type="hidden"')) continue;
      const n = /name="([^"]*)"/.exec(tag)?.[1];
      if (n) body.append(unescapeHtml(n), unescapeHtml(/value="([^"]*)"/.exec(tag)?.[1] ?? ""));
    }
    for (const [k, v] of Object.entries(values)) body.set(k, v);
    return this.raw(`${APP}${path}`, { method: "POST", body });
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

async function addFile(b: Browser, fields: Record<string, string>, bytes: Uint8Array, filename = "part.stl") {
  const form = new FormData();
  form.set("file", new File([bytes as BlobPart], filename));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const r = await b.raw(`${APP}/api/library`, { method: "POST", body: form });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const WISH = { material: "PETG", colorName: "Slate", quantity: 2, tip: "A beer", note: "Whenever suits." };
const onDisk = (key: string) => stat(join(MODELS_ROOT, key)).then((s) => s.isFile(), () => false);
const libraryRow = (id: number) => db.libraryModel.findUniqueOrThrow({ where: { id } });
const storyRow = (id: number) => db.story.findUniqueOrThrow({ where: { id } });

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
  const person = (email: string, name: string, initials: string, role: "client" | "admin" = "client") =>
    db.user.create({ data: { email, name, initials, role, emailVerified: true, invitedById: admin.id } });
  await db.user.deleteMany({ where: { email: "second@office.example" } });
  const ayla = await person("ayla@office.example", "Ayla Berg", "AY");
  const jonas = await person("jonas@office.example", "Jonas Weiss", "JO");
  const second = await person("second@office.example", "Sena Okafor", "SE", "admin");

  const ruben = await signIn(admin);
  const sena = await signIn(second);
  const aylaB = await signIn(ayla);
  const jonasB = await signIn(jonas);
  const anon = new Browser();

  // ------------------------------------------------------------------
  section("an admin adds a model from a file");
  const added = await addFile(ruben, {
    title: "Cable clip", designer: "Mira Lund", license: "CC BY 4.0",
    sourceUrl: "https://models.example/cable-clip",
  }, stlBox(20, 10, 5), "final_v3 (1).stl");
  check("it is added", added.status === 201, `${added.status} ${JSON.stringify(added.body)}`);
  const clip: number = added.body?.model?.id;
  const clipRow = await libraryRow(clip);
  check("the server measured it", clipRow.dims !== null && added.body.model.file.dims === clipRow.dims, String(clipRow.dims));
  check("its file is on the disk, under library/",
        clipRow.storageKey.startsWith("library/") && (await onDisk(clipRow.storageKey)), clipRow.storageKey);
  check("adding is in the trail",
        (await db.auditEvent.count({ where: { action: "library.added", subject: `library:${clip}` } })) === 1);

  const drawn = await ruben.raw(`${APP}/api/library/${clip}/picture`);
  const png = Buffer.from(await drawn.arrayBuffer());
  check("a picture of it was made at once, and is kept beside it",
        (await onDisk(`${clipRow.storageKey}.png`)) && drawn.status === 200 &&
        drawn.headers.get("content-type") === "image/png" && png.subarray(1, 4).toString() === "PNG", `status ${drawn.status}`);
  check("and is small", png.length < 100_000, `${png.length} bytes`);

  const other = await addFile(sena, { title: "Desk hook, 100% infill" }, stlBox(30, 30, 8));
  check("any admin can add, and only a title is required", other.status === 201, `status ${other.status}`);
  const hook: number = other.body?.model?.id;

  // All but the last triangle of a box, so three edges are open.
  const whole = stlBox(12, 12, 12);
  const short = whole.slice(0, whole.length - 50);
  new DataView(short.buffer).setUint32(80, 11, true);
  const holed = await addFile(ruben, { title: "One triangle short" }, short);
  check("a model with a hole in it is taken as well", holed.status === 201, `status ${holed.status}`);
  const holedId: number = holed.body?.model?.id;
  check("and the admins are told how many edges are open",
        JSON.stringify(holed.body?.model?.file?.mesh) === JSON.stringify({ openEdges: 3, sharedEdges: 0, flippedEdges: 0, unchecked: null }) &&
        (await sena.page(`/library/${holedId}`)).html.includes('data-mesh-note="open=3"'), JSON.stringify(holed.body));
  check("a clean one has no note", !(await ruben.page(`/library/${clip}`)).html.includes("data-mesh-note"));
  const asMember = await jonasB.json("GET", `/api/library/${holedId}`);
  check("nor has a member's view of the one with the hole",
        asMember.status === 200 && !("mesh" in asMember.body.file) && !(await jonasB.page(`/library/${holedId}`)).html.includes("data-mesh-note"),
        JSON.stringify(asMember.body));
  await db.libraryModel.delete({ where: { id: holedId } });

  const rowsBefore = await db.libraryModel.count();
  const junk = await addFile(ruben, { title: "Not a model" }, new TextEncoder().encode("hello there"));
  check("a file that is not a model is refused", junk.status === 422, `status ${junk.status}`);
  const script = await addFile(ruben, { title: "Bad link", sourceUrl: "javascript:alert(1)" }, stlBox(5, 5, 5));
  check("so is a source link that is not a web address", script.status === 400, `status ${script.status}`);
  check("so is one with no title", (await addFile(ruben, { title: "  " }, stlBox(5, 5, 5))).status === 400);
  check("and none of the three left an entry", (await db.libraryModel.count()) === rowsBefore);

  // ------------------------------------------------------------------
  section("an admin adds a model from a ticket");
  const upload = new FormData();
  upload.set("file", new File([stlBox(40, 12, 9) as BlobPart], "for-ayla-berg-wedding.stl"));
  for (const [k, v] of Object.entries({
    title: "Ayla’s surprise", material: "PETG", colorName: "Slate", quantity: "1", tip: "A beer",
    note: "Keep this quiet, it is a present", printSettings: "0.12 mm, private profile",
    modelPageUrl: "https://models.example/private-link",
  })) upload.set(k, v);
  const uploaded = await aylaB.raw(`${APP}/api/upload`, { method: "POST", body: upload });
  check("a member uploads a ticket", uploaded.status === 200 || uploaded.status === 201, `status ${uploaded.status}`);
  const ticket = await db.story.findFirstOrThrow({ where: { uploaderId: ayla.id } });
  await db.comment.create({ data: { storyId: ticket.id, authorId: ayla.id, body: "Nobody else may read this" } });

  const ticketPage = await ruben.page(`/story/${ticket.id}`);
  check("the ticket offers an admin the way in", ticketPage.html.includes(`/library/new?story=${ticket.id}`));
  const form = await ruben.page(`/library/new?story=${ticket.id}`);
  check("which opens the form for that ticket", form.status === 200 && form.html.includes("Only the file goes across"));

  const untitled = await ruben.json("POST", "/api/library", { storyId: ticket.id });
  check("the ticket's own title is never taken unasked", untitled.status === 400, `status ${untitled.status}`);
  const copied = await ruben.json("POST", "/api/library", { storyId: ticket.id, title: "Table number stand", license: "CC0" });
  check("the model is added", copied.status === 201, `${copied.status} ${JSON.stringify(copied.body)}`);
  const stand: number = copied.body?.model?.id;
  const standRow = await libraryRow(stand);
  check("the library has its own copy of the file",
        standRow.storageKey !== ticket.storageKey && (await onDisk(standRow.storageKey)) && (await onDisk(ticket.storageKey)));
  check("a ticket that is not there cannot be copied",
        (await ruben.json("POST", "/api/library", { storyId: 999_999, title: "Nothing" })).status === 404);

  // Everything a member can fetch about the entry, searched for the ticket.
  const standFile = await jonasB.raw(`${APP}/api/library/${stand}/model`);
  const seen = [
    (await jonasB.page("/library")).html,
    (await jonasB.page(`/library/${stand}`)).html,
    (await jonasB.page(`/library/${stand}/request`)).html,
    JSON.stringify((await jonasB.json("GET", "/api/library")).body),
    JSON.stringify((await jonasB.json("GET", `/api/library/${stand}`)).body),
    [...standFile.headers].join("\n"),
  ].join("\n").toLowerCase();
  const leaked = ["ayla", "berg", "surprise", "wedding", "present", "private profile", "private-link",
                  "nobody else", `ppp-${100 + ticket.id}`, ticket.storageKey, standRow.storageKey]
    .filter((secret) => seen.includes(secret.toLowerCase()));
  check("nothing a member can fetch says whose ticket it was, or what it said", leaked.length === 0, `leaked: ${leaked.join(", ")}`);
  check("the trail, which only admins read, does say which ticket",
        JSON.stringify((await db.auditEvent.findFirst({ where: { action: "library.added", subject: `library:${stand}` } }))?.detail ?? {})
          .includes(`PPP-${100 + ticket.id}`));

  // ------------------------------------------------------------------
  section("anyone signed in can browse and search");
  const shelf = await jonasB.page("/library");
  check("a member sees every current entry",
        ["Cable clip", "Desk hook", "Table number stand"].every((title) => shelf.html.includes(title)));
  check("with designer, licence, dimensions and a link to the source",
        ["Mira Lund", "CC BY 4.0", clipRow.dims!, "https://models.example/cable-clip"].every((s) => shelf.html.includes(s)));
  const found = await jonasB.page("/library?q=CABLE");
  check("search matches part of a title in any case",
        found.html.includes("Cable clip") && !found.html.includes("Desk hook"));
  const wildcard = await jonasB.json("GET", "/api/library?q=%25");
  check("and a percent sign is a character, not a wildcard",
        wildcard.body?.models?.length === 1 && wildcard.body.models[0].id === hook,
        JSON.stringify(wildcard.body));
  const first = await jonasB.json("GET", "/api/library?limit=2");
  const next = await jonasB.json("GET", `/api/library?limit=2&before=${first.body.nextCursor}`);
  check("the API pages newest first, with no entry twice or missing",
        JSON.stringify([...first.body.models, ...next.body.models].map((m: { id: number }) => m.id)) ===
          JSON.stringify([stand, hook, clip]) && next.body.nextCursor === null);
  check("each entry carries the page a search result would link to",
        first.body.models[0].requestPage === `/library/${stand}/request`);
  check("a member can take the file",
        standFile.status === 200 && (standFile.headers.get("content-disposition") ?? "").startsWith("attachment"),
        `status ${standFile.status}`);
  check("nobody signed out can see any of it",
        (await anon.json("GET", "/api/library")).status === 401 &&
        (await anon.raw(`${APP}/api/library/${clip}/model`)).status === 401 &&
        (await anon.raw(`${APP}/api/library/${clip}/picture`)).status === 401 &&
        [302, 303, 307].includes((await anon.page("/library")).status));

  const etag = drawn.headers.get("etag") ?? "";
  const again = () => jonasB.raw(`${APP}/api/library/${clip}/picture`, { headers: { "if-none-match": etag } });
  check("a member can see the picture, and a browser that has it is not sent it twice", (await again()).status === 304);

  // ------------------------------------------------------------------
  section("models from before there were pictures, and ones that cannot be drawn");
  // Entries that name a ticket's file, which has none: nothing is taken out of
  // the store, which belongs to the container's user.
  const old = (title: string, storageKey: string) => db.libraryModel.create({
    data: { title, filename: "old.stl", fileSize: 684, mimeType: "model/stl", storageKey },
  });
  check("a ticket's model has no picture", !(await onDisk(`${ticket.storageKey}.png`)));
  const before = await old("Older than its picture", ticket.storageKey);
  const both = await Promise.all([jonasB, sena].map((b) => b.raw(`${APP}/api/library/${before.id}/picture`)));
  check("one that has none gets it the first time it is asked for, by however many at once",
        both.every((r) => r.status === 200) && (await onDisk(`${ticket.storageKey}.png`)), both.map((r) => r.status).join(" "));
  const lost = await old("Its file is gone", "library/2020-01/not-there.stl");
  check("one whose file is gone is a 502, as its model is",
        (await jonasB.raw(`${APP}/api/library/${lost.id}/picture`)).status === 502);
  await db.libraryModel.deleteMany({ where: { id: { in: [before.id, lost.id] } } });

  // Triangles that are all lines: measured like any model, and nothing to see.
  const wire = stlBox(20, 10, 5);
  for (let at = 84; at < wire.length; at += 50) wire.copyWithin(at + 36, at + 24, at + 36);
  const flat = await addFile(ruben, { title: "Cannot be drawn" }, wire);
  check("a model that cannot be drawn is added all the same", flat.status === 201, `status ${flat.status}`);
  const wireId: number = flat.body?.model?.id;
  check("and has no picture", (await jonasB.raw(`${APP}/api/library/${wireId}/picture`)).status === 404);

  const probe = spawnSync(process.execPath, ["--import", "tsx", "--import", "./scripts/_server-only.mjs", "scripts/picture-probe.ts"], {
    encoding: "utf8", timeout: 120_000,
  });
  console.info(probe.stdout.trimEnd());
  check("the queue for pictures holds", probe.status === 0, probe.stderr.slice(-600));

  // ------------------------------------------------------------------
  section("a member cannot run it");
  const denied = {
    "add a file": (await addFile(jonasB, { title: "Mine now" }, stlBox(5, 5, 5))).status,
    "add from a ticket": (await jonasB.json("POST", "/api/library", { storyId: ticket.id, title: "Mine now" })).status,
    "add from their own ticket": (await aylaB.json("POST", "/api/library", { storyId: ticket.id, title: "Mine now" })).status,
    "edit": (await jonasB.json("PATCH", `/api/library/${clip}`, { title: "Mine now" })).status,
    "retire": (await jonasB.json("PATCH", `/api/library/${clip}`, { retired: true })).status,
  };
  for (const [what, status] of Object.entries(denied)) check(`${what}: 403`, status === 403, `status ${status}`);
  check("the page for adding is a 404, like every admin page", (await jonasB.page("/library/new")).status === 404);
  check("and no admin control is in the pages a member gets",
        !shelf.html.includes("/library/new") && !shelf.html.includes("retired=1") &&
        !(await jonasB.page(`/library/${clip}`)).html.includes('name="retired"'));
  // The member's own session, posting the form an admin's page contains.
  const { html: adminHtml } = await ruben.page(`/library/${clip}`);
  const action = /name="(\$ACTION_ID_[^"]+)"(?:(?!<\/form>)[\s\S])*name="retired"/.exec(adminHtml)?.[1];
  check("the retire form was found to replay", Boolean(action));
  const crafted = new FormData();
  if (action) crafted.set(action, "");
  crafted.set("id", String(clip));
  crafted.set("retired", "true");
  await jonasB.raw(`${APP}/library/${clip}`, { method: "POST", body: crafted });
  const untouched = await libraryRow(clip);
  check("nor does posting an admin's form work", untouched.retiredAt === null && untouched.title === "Cable clip");

  // ------------------------------------------------------------------
  section("requesting makes an ordinary ticket");
  const ask = await jonasB.page(`/library/${clip}/request`);
  check("the form has the model chosen and nothing to upload",
        ask.status === 200 && ask.html.includes("cable-clip.stl") && !ask.html.includes('type="file"'));
  check("and asks for a material, a quantity and a note",
        ask.html.includes("PETG") && ask.html.includes('id="note"') && /quantity/i.test(ask.html));

  await db.notification.deleteMany();
  const requested = await jonasB.json("POST", `/api/library/${clip}/request`, WISH);
  check("a request is made", requested.status === 201, `${requested.status} ${JSON.stringify(requested.body)}`);
  const mine = await storyRow(requested.body?.story?.id);
  check("it is Requested, whatever the library thinks of the model", mine.status === "Requested", mine.status);
  check("it belongs to whoever asked, with their wish on it",
        mine.uploaderId === jonas.id && mine.quantity === 2 && mine.note === WISH.note && mine.material === "PETG");
  check("the title and the source link came from the entry",
        mine.title === "Cable clip" && mine.modelPageUrl === "https://models.example/cable-clip");
  check("it has its own copy of the file",
        mine.storageKey !== clipRow.storageKey && mine.storageKey.startsWith("models/") && (await onDisk(mine.storageKey)));
  check("both admins are told",
        (await db.notification.count({ where: { storyId: mine.id, recipientId: { in: [admin.id, second.id] } } })) === 2);

  const count = await db.story.count();
  const smuggled = await jonasB.json("POST", `/api/library/${clip}/request`, { ...WISH, status: "Printing", storageKey: clipRow.storageKey });
  const smuggledRow = await storyRow(smuggled.body?.story?.id);
  check("a crafted post cannot choose a status or a file",
        smuggledRow.status === "Requested" && smuggledRow.storageKey !== clipRow.storageKey);
  const refusals = {
    "a material that is not on the shelf": { ...WISH, material: "Unobtainium" },
    "a colour that is not on the shelf": { ...WISH, colorName: "Octarine" },
    "a tip that is not on the list": { ...WISH, tip: "A yacht, obviously" },
    "a quantity of nought": { ...WISH, quantity: 0 },
  };
  for (const [what, body] of Object.entries(refusals)) {
    const r = await jonasB.json("POST", `/api/library/${clip}/request`, body);
    check(`${what} is refused, as on an upload`, r.status === 400, `status ${r.status}`);
  }
  check("and none of those opened a ticket", (await db.story.count()) === count + 1);
  check("signed out, a request is a 401", (await anon.json("POST", `/api/library/${clip}/request`, WISH)).status === 401);

  // ------------------------------------------------------------------
  section("each copy outlives the other");
  const gone = await jonasB.json("DELETE", `/api/stories/${smuggledRow.id}`);
  check("the ticket is withdrawn, and its file with it", gone.status === 200 && !(await onDisk(smuggledRow.storageKey)));
  check("the library's file is still there, and still served",
        (await onDisk(clipRow.storageKey)) && (await jonasB.raw(`${APP}/api/library/${clip}/model`)).status === 200);
  await aylaB.json("DELETE", `/api/stories/${ticket.id}`);
  check("a model that is deleted takes its picture with it", !(await onDisk(`${ticket.storageKey}.png`)));
  check("so is the copy taken from a ticket that was withdrawn since",
        !(await onDisk(ticket.storageKey)) && (await onDisk(standRow.storageKey)));

  // ------------------------------------------------------------------
  section("editing");
  const edited = await ruben.submit(`/library/${clip}`, ['name="title"'], {
    title: "Cable clip, wide", designer: "", license: "CC0", sourceUrl: "https://models.example/wide",
  });
  const editedRow = await libraryRow(clip);
  check("the form changes what the entry says",
        editedRow.title === "Cable clip, wide" && editedRow.designer === null && editedRow.license === "CC0",
        edited.headers.get("location") ?? `status ${edited.status}`);
  check("and leaves the file and the ticket made from it alone",
        editedRow.storageKey === clipRow.storageKey && (await storyRow(mine.id)).title === "Cable clip");
  await ruben.submit(`/library/${clip}`, ['name="title"'], {
    title: "Cable clip", designer: "", license: "", sourceUrl: "javascript:alert(1)",
  });
  check("a bad link is refused and saves nothing", (await libraryRow(clip)).title === "Cable clip, wide");
  const patched = await sena.json("PATCH", `/api/library/${clip}`, { designer: "Mira Lund" });
  check("the API changes only what it is sent",
        patched.status === 200 && patched.body.model.designer === "Mira Lund" && patched.body.model.title === "Cable clip, wide");

  // ------------------------------------------------------------------
  section("retiring");
  await ruben.submit(`/library/${clip}`, ['name="retired"', 'value="true"']);
  check("an admin can retire an entry", (await libraryRow(clip)).retiredAt !== null);
  check("no file is deleted: not the entry's, not the ticket's",
        (await onDisk(clipRow.storageKey)) && (await onDisk(mine.storageKey)));
  check("the ticket made from it still has its model",
        (await jonasB.raw(`${APP}/api/models/${mine.id}`)).status === 200);
  check("a member no longer finds it",
        !(await jonasB.page("/library")).html.includes("Cable clip") &&
        !(await jonasB.page("/library?retired=1")).html.includes("Cable clip") &&
        (await jonasB.json("GET", "/api/library?retired=true")).body.models.length === 0 &&
        (await jonasB.page(`/library/${clip}`)).status === 404 &&
        (await jonasB.raw(`${APP}/api/library/${clip}/model`)).status === 404);
  check("nor its picture, even with a copy to ask about", (await again()).status === 404);
  check("which an admin still sees", (await ruben.raw(`${APP}/api/library/${clip}/picture`)).status === 200);
  const tickets = await db.story.count();
  for (const [who, browser] of [["a member", jonasB], ["an admin", ruben]] as const) {
    const late = await browser.json("POST", `/api/library/${clip}/request`, WISH);
    check(`${who} cannot request it with a crafted post`, late.status === 409, `status ${late.status}`);
  }
  check("and no ticket was opened", (await db.story.count()) === tickets);
  check("an admin still sees it among the retired",
        (await ruben.page("/library?retired=1")).html.includes("Cable clip, wide"));
  await sena.submit(`/library/${clip}`, ['name="retired"', 'value="false"']);
  check("and can put it back", (await jonasB.page("/library")).html.includes("Cable clip, wide"));
  check("both are in the trail",
        (await db.auditEvent.count({ where: { action: { in: ["library.retired", "library.restored"] } } })) === 2);

  // ------------------------------------------------------------------
  section("the storage migrator counts the library's files");
  // A directory of its own, filled through the app: the real one belongs to
  // the container's user, and taking a file out of it would break the entry.
  const root = await mkdtemp(join(tmpdir(), "ppp-library-"));
  try {
    const place = async (key: string, path: string) => {
      await mkdir(dirname(join(root, key)), { recursive: true });
      await writeFile(join(root, key), new Uint8Array(await (await ruben.raw(`${APP}${path}`)).arrayBuffer()));
    };
    for (const s of await db.story.findMany()) await place(s.storageKey, `/api/models/${s.id}`);
    for (const e of await db.libraryModel.findMany()) await place(e.storageKey, `/api/library/${e.id}/model`);
    const verify = () => {
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/export-storage.ts", "--verify-only"], {
        encoding: "utf8", timeout: 60_000, env: { ...process.env, MODELS_ROOT: root },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const whole = verify();
    check("with every file there, it passes and says how many are the library's",
          whole.status === 0 && /library\s+4\b/.test(whole.out), whole.out.slice(-600));
    await rm(join(root, clipRow.storageKey));
    const short = verify();
    check("with one of the library's missing, it fails and names it",
          short.status === 1 && short.out.includes(`library:${clip}`), short.out.slice(-600));
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------
  section("the grid shows every picture, and downloads no model until asked (real browser)");
  if (!CHROME) throw new Error("No Chrome or Chromium found. Set CHROME_PATH.");
  const chrome = await puppeteer.launch({
    executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const page = await chrome.newPage();
    for (const [name, value] of jonasB.jar) await page.setCookie({ name, value, url: APP });
    const fetched: string[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (/^\/api\/library\/\d+\/model$/.test(path)) fetched.push(path);
    });
    const complaints: string[] = [];
    page.on("console", (m) => { if (/Content.Security.Policy/i.test(m.text())) complaints.push(m.text()); });
    // A phone, where the cards are in one column and most start off the screen.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${APP}/library`, { waitUntil: "networkidle2" });
    await page.$$eval("[data-library-entry]", (cards) => cards.forEach((c) => c.scrollIntoView()));
    await page.waitForNetworkIdle();
    const pictures = await page.$$eval("[data-library-entry] img", (all) =>
      all.map((img) => ({ alt: (img as HTMLImageElement).alt, width: (img as HTMLImageElement).naturalWidth })));
    check("every card that can have one shows its picture, with no click",
          pictures.length === 3 && pictures.every((p) => p.width === 640), JSON.stringify(pictures));
    check("and says what it is of", pictures.some((p) => p.alt === "Picture of Cable clip, wide"), JSON.stringify(pictures));
    check("the one that cannot be drawn has its button and no broken image",
          await page.$eval(`[data-library-entry="${wireId}"]`, (c) => !c.querySelector("img") && Boolean(c.querySelector("button"))));
    check("the page's own policy allows all of it", complaints.length === 0, complaints.join("\n"));
    const buttons = () => page.$$eval("[data-library-entry]", (cards) =>
      cards.filter((c) => [...c.querySelectorAll("button")].some((b) => b.textContent === "Show it in 3D")).length);
    check("every card offers its preview", (await buttons()) === 4, `${await buttons()} buttons`);
    check("and none has been fetched", fetched.length === 0, fetched.join(" "));

    const open = async (id: number) => {
      // Clear of the header, which stays at the top of a phone's screen.
      await page.$eval(`[data-library-entry="${id}"]`, (c) => c.scrollIntoView({ block: "end" }));
      await page.click(`[data-library-entry="${id}"] button`);
      await page.waitForNetworkIdle();
    };
    await open(clip);
    check("asking for one fetches that one",
          fetched.join() === `/api/library/${clip}/model` && (await buttons()) === 3, fetched.join(" "));
    await open(hook);
    check("asking for another closes the first",
          fetched.length === 2 && (await buttons()) === 3 &&
          Boolean(await page.$(`[data-library-entry="${clip}"] button`)), fetched.join(" "));
  } finally {
    await chrome.close();
  }

  // ------------------------------------------------------------------
  section("teardown");
  await db.story.deleteMany();
  await db.libraryModel.deleteMany();
  await db.user.deleteMany({ where: { id: second.id } });
  check("one admin again, for the suites that expect it", (await db.user.count({ where: { role: "admin" } })) === 1);

  console.info(
    `\n${passed} checks passed, ${failures.length} failed` +
      (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
  );
  process.exitCode = failures.length ? 1 : 0;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
