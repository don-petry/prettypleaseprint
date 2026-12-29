/**
 * End-to-end check of searching other sites from the library.
 *
 *   npm run verify:search
 *
 * Drives the real page against `scripts/stubs/search-stub.mjs`, which stands in
 * for all three sites and misbehaves on request, so nothing here calls one of
 * them. By hand, beside the app:
 *
 *   node scripts/stubs/thingiverse-stub.mjs &
 *   node scripts/stubs/search-stub.mjs &
 *   SEARCH_BASE=http://localhost:4040 SEARCH_SOURCES=thingiverse,cults3d,myminifactory \
 *     CULTS3D_USERNAME=stand-in CULTS3D_API_KEY=stand-in-for-a-cults-key \
 *     MYMINIFACTORY_API_KEY=stand-in-for-a-myminifactory-key \
 *     IMPORT_THINGIVERSE_BASE=http://localhost:4030 \
 *     THINGIVERSE_TOKEN=stand-in-for-an-app-token npm start
 *
 * DESTRUCTIVE: wipes users, stories and the library. Development database only.
 */
import "./_env";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";

import { db } from "../src/lib/db";
import {
  Budget, IMAGE_ORIGINS, addressOn, imageType, plainText, searchQuery, searchSources,
} from "../src/lib/search-source";
import { ensureCredentials, signInWithPassword, usernameFor } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const STUB = process.env.SEARCH_STUB_URL ?? "http://localhost:4040";
const IMPORT_STUB = process.env.THINGIVERSE_STUB_URL ?? "http://localhost:4030";
const SECRETS = ["stand-in-for-an-app-token", "stand-in-for-a-cults-key", "stand-in-for-a-myminifactory-key"];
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
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const plain = (s: string) =>
  s.replace(/<!--[\s\S]*?-->/g, "").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&");

/** Ends every search, so that a second run is not answered from the first one's memory. */
const RUN = Date.now().toString(36);

/** Everything a browser was sent, to look for a secret in at the end. */
const said: string[] = [];

class Browser {
  jar = new Map<string, string>();
  async raw(url: string, init: RequestInit = {}) {
    const headers: Record<string, string> = { origin: APP, ...(init.headers as Record<string, string>) };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await fetch(url, { ...init, redirect: "manual", headers });
    for (const line of r.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      const value = pair!.slice(i + 1).trim();
      if (!value || line.includes("Max-Age=0")) this.jar.delete(pair!.slice(0, i).trim());
      else this.jar.set(pair!.slice(0, i).trim(), value);
    }
    return r;
  }
  async page(path: string) {
    const r = await this.raw(`${APP}${path}`);
    const html = plain(await r.text());
    said.push(html);
    return { status: r.status, html, location: r.headers.get("location") ?? "" };
  }
  search(q: string) {
    return this.page(`/library/search?${new URLSearchParams({ q: `${q} ${RUN}` })}`);
  }
}

async function signIn(user: { id: string; email: string }): Promise<Browser> {
  const b = new Browser();
  await db.$executeRawUnsafe('DELETE FROM "rateLimit"');
  await ensureCredentials(APP, user.id, usernameFor(user.email));
  await signInWithPassword(b, APP, usernameFor(user.email));
  return b;
}

/** A 12-triangle binary STL. */
function boxStl(): Buffer {
  const p = [[0,0,0],[20,0,0],[20,10,0],[0,10,0],[0,0,5],[20,0,5],[20,10,5],[0,10,5]];
  const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const out = Buffer.alloc(84 + faces.length * 50);
  out.writeUInt32LE(faces.length, 80);
  faces.forEach((face, f) => face.flatMap((i) => p[i]!).forEach((n, i) => out.writeFloatLE(n, 96 + f * 50 + i * 4)));
  return out;
}

type Seen = { at: string; method: string; url: string; headers: Record<string, string>; body: string };
const seen = async () => (await fetch(`${STUB}/_seen`)).json() as Promise<Seen[]>;
const reset = () => fetch(`${STUB}/_reset`, { method: "POST" });

/** The models on the page, as `title → its card`. */
function cards(html: string): Map<string, string> {
  const found = html.match(/<li\b[^>]*data-site-model[\s\S]*?<\/li>/g) ?? [];
  return new Map(found.map((c) => [/<h3[^>]*>([\s\S]*?)<\/h3>/.exec(c)?.[1] ?? "", c]));
}
const picture = (card = "") => /<img src="([^"]+)"/.exec(card)?.[1] ?? null;
const refusal = (env: Record<string, string>) => {
  try { searchSources(env); return ""; } catch (e) { return (e as Error).message; }
};

async function main() {
  // ------------------------------------------------------------------
  section("what is switched on");
  check("nothing, unless it says so", searchSources({}).length === 0 && searchSources({ SEARCH_SOURCES: " " }).length === 0);
  check("a credential alone switches nothing on", searchSources({ THINGIVERSE_TOKEN: "abc" }).length === 0);
  const all = { THINGIVERSE_TOKEN: "a", CULTS3D_USERNAME: "b", CULTS3D_API_KEY: "c", MYMINIFACTORY_API_KEY: "d" };
  check("the ones named are", searchSources({ ...all, SEARCH_SOURCES: "Cults3D, thingiverse" }).join() === "thingiverse,cults3d");
  check("a misspelt one is an error that names it", refusal({ ...all, SEARCH_SOURCES: "thingivers" }).includes('"thingivers"'));
  check("so is one this app does not search", refusal({ ...all, SEARCH_SOURCES: "printables" }).includes('"printables"'));
  for (const [source, name] of [
    ["thingiverse", "THINGIVERSE_TOKEN"], ["cults3d", "CULTS3D_USERNAME"],
    ["cults3d", "CULTS3D_API_KEY"], ["myminifactory", "MYMINIFACTORY_API_KEY"],
  ] as const) {
    const without = refusal({ ...all, SEARCH_SOURCES: source, [name]: "" });
    const mangled = refusal({ ...all, SEARCH_SOURCES: source, [name]: "se cret" });
    check(`${source} without ${name} is refused, and never quoted`,
          without.includes(name) && mangled.includes(name) && !mangled.includes("cret"), `${without} | ${mangled}`);
  }

  section("what is sent, and what is believed");
  check("words are tidied", searchQuery("  Cable \n CLIP ") === "cable clip");
  check("one letter, or none, is not a search", searchQuery("a") === null && searchQuery("  ") === null && searchQuery("!!") === null);
  check("nor is a path that climbs", searchQuery("..") === null && searchQuery("../..") === null);
  check("other alphabets are words", searchQuery("чашка") === "чашка");
  check("a very long one is cut", searchQuery("x".repeat(500))?.length === 80);
  check("text loses what would turn its line around", plainText("a‮b\u0000c\nd", 50) === "a b c d");
  const hosts = IMAGE_ORIGINS.thingiverse;
  check("a picture on the site's own host is allowed", addressOn("https://cdn.thingiverse.com/a.png", hosts) !== null);
  const elsewhere = [
    "http://cdn.thingiverse.com/a.png", "https://cdn.thingiverse.com:8443/a.png", "https://cdn.thingiverse.com.evil.example/a",
    "https://cdn.thingiverse.com@evil.example/a", "https://u:p@cdn.thingiverse.com/a", "https://evil.example/cdn.thingiverse.com",
    "https://169.254.169.254/latest/meta-data", "https://localhost/a", "file:///etc/passwd", "data:image/png;base64,AA==",
    "//cdn.thingiverse.com/a.png", "", null, 7,
  ].filter((url) => addressOn(url, hosts) !== null);
  check("and nowhere else is", elsewhere.length === 0, elsewhere.join(" "));
  const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  check("a picture is one by its bytes",
        imageType(bytes("\x89PNG\r\n\x1a\n....")) === "image/png" && imageType(bytes("\xff\xd8\xff\xe0")) === "image/jpeg" &&
        imageType(bytes("RIFF....WEBPVP8 ")) === "image/webp");
  check("an SVG or a page is not", imageType(bytes("<svg xmlns=")) === null && imageType(bytes("<!doctype html>")) === null);
  const budget = new Budget([{ ms: 1000, max: 2 }, { ms: 10_000, max: 3 }]);
  check("a budget runs out, comes back, and has a longer limit behind it",
        [budget.take(0), budget.take(1), budget.take(2), budget.take(1500), budget.take(3000), budget.take(10_002)].join() ===
          "true,true,false,true,false,true");

  // ------------------------------------------------------------------
  section("setup");
  let up = false;
  try { up = (await fetch(`${STUB}/_seen`)).ok; } catch { /* reported below */ }
  if (!up) throw new Error(`The stand-in is not answering at ${STUB}. See the top of this file.`);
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
  const person = (email: string, name: string, initials: string) =>
    db.user.create({ data: { email, name, initials, role: "client", emailVerified: true, invitedById: admin.id } });
  const ayla = await person("ayla@office.example", "Ayla Berg", "AY");
  const jonas = await person("jonas@office.example", "Jonas Weiss", "JO");
  const aylaB = await signIn(ayla);
  const jonasB = await signIn(jonas);
  const stored = await db.instanceSettings.findUnique({ where: { id: "instance" } });
  restoreSettings = async () => {
    await db.instanceSettings.upsert({
      where: { id: "instance" },
      create: { id: "instance", importSources: stored?.importSources ?? [] },
      update: { importSources: stored?.importSources ?? [] },
    });
  };
  const importing = (importSources: string[]) =>
    db.instanceSettings.upsert({ where: { id: "instance" }, create: { id: "instance", importSources }, update: { importSources } });
  await importing([]);
  const entry = (title: string, retiredAt: Date | null = null) =>
    db.libraryModel.create({
      data: {
        title, designer: "Mira Lund", license: "CC BY 4.0", filename: "x.stl", fileSize: 684,
        mimeType: "model/stl", storageKey: `library/${title}`, retiredAt,
      },
    });
  // A real one, because its card shows a picture drawn from the file.
  const form = new FormData();
  form.set("file", new File([boxStl() as BlobPart], "box.stl"));
  form.set("title", `Our own box ${RUN}`);
  form.set("designer", "Mira Lund");
  const own = await (await signIn(admin)).raw(`${APP}/api/library`, { method: "POST", body: form });
  if (own.status !== 201) throw new Error(`Could not add a model: ${own.status} ${await own.text()}`);
  await entry(`Retired box ${RUN}`, new Date());
  await reset();
  console.info("  ready");

  // ------------------------------------------------------------------
  section("one box, several sites");
  const stranger = await new Browser().search("box");
  check("a stranger is sent to sign in", stranger.status >= 300 && stranger.location.includes("/signin"), String(stranger.status));
  check("and nothing was asked for them", (await seen()).length === 0);
  check("the library leads to it", /formaction="\/library\/search"/i.test((await aylaB.page("/library")).html));
  check("the page alone asks nobody", (await aylaB.page("/library/search")).status === 200 && (await seen()).length === 0);

  const found = await aylaB.search("Box");
  const models = cards(found.html);
  check("every site's models are on the page",
        ["Box for a boat", "Cults box", "Factory box"].every((t) => models.has(t)), [...models.keys()].join(" | "));
  check("the library's come first",
        found.html.includes("Our own box") && found.html.indexOf("Our own box") < found.html.indexOf('data-results="thingiverse"'));
  check("a retired one is not among them", !found.html.includes("Retired box"));
  check("designer and licence are shown",
        models.get("Box for a boat")!.includes("StubMaker") && models.get("Box for a boat")!.includes("Creative Commons - Attribution") &&
        models.get("Cults box")!.includes("stub_cults") && models.get("Cults box")!.includes("CC BY-SA"));
  check("and said to be missing where they are",
        /not given/.test(models.get("Nobody's box") ?? ""), models.get("Nobody's box"));
  check("each links to its own page",
        models.get("Box for a boat")!.includes('href="https://www.thingiverse.com/thing:763622"') &&
        models.get("Cults box")!.includes('href="https://cults3d.com/en/3d-model/various/stub-1"') &&
        models.get("Factory box")!.includes('href="https://www.myminifactory.com/object/3d-print-stub-11"'));
  check("nothing offers to request what cannot be imported", ![...models.values()].some((c) => c.includes("/upload?link=")));

  const asked = await seen();
  check("each site was asked once", asked.length === 3, `${asked.length} requests`);
  const sent = JSON.stringify(asked).toLowerCase();
  check("with nothing about who asked",
        !["ayla", "berg", ayla.id.toLowerCase(), "office.example", "cookie", "referer", "x-forwarded"].some((w) => sent.includes(w)), sent);
  check("and saying what this app is", asked.every((r) => r.headers["user-agent"]?.startsWith("PrettyPleasePrint")));
  check("only free models were asked for, where the site can be told", asked.some((r) => r.body.includes("onlyFree: true")));

  await jonasB.search("  box ");
  check("the same words again come from memory, for anybody", (await seen()).length === 3);

  const sparse = cards((await aylaB.search("sparse box")).html);
  check("a model is shown though its site left out a field that only marks it",
        picture(sparse.get("Unrated thing")) !== null && picture(sparse.get("Unmarked object")) !== null, [...sparse.keys()].join(" | "));
  check("but not one marked as in the store, whatever else is left out", !sparse.has("Store object"));
  await reset();
  const eighty = `${RUN.padEnd(79, "a")}\u{1F4E6}`;
  const cut = await aylaB.page(`/library/search?${new URLSearchParams({ q: `${eighty}z` })}`);
  const sentWords = (await seen()).flatMap((r) => /^\/thingiverse\/search\/([^?]+)/.exec(r.url)?.[1] ?? []).map(decodeURIComponent);
  check("cutting the words does not cut a character in half",
        !cut.html.includes("data-failed") && sentWords.join() === eighty, sentWords.join() || "not asked");

  // ------------------------------------------------------------------
  section("asking for one");
  await importing(["thingiverse"]);
  const requestable = cards((await aylaB.search("box")).html);
  const href = /href="(\/upload\?link=[^"]+)"/.exec(requestable.get("Box for a boat") ?? "")?.[1];
  check("a Thingiverse model can be requested once importing is on", href !== undefined);
  check("the others still only open on their site",
        !requestable.get("Cults box")!.includes("/upload?") && !requestable.get("Factory box")!.includes("/upload?"));
  const bad = await aylaB.page(`/upload?${new URLSearchParams({ link: "https://evil.example/thing:1" })}`);
  check("the form takes no other link", bad.status === 200 && !/value="https:\/\/evil\.example/.test(bad.html));

  // ------------------------------------------------------------------
  section("a site that fails");
  const failure = async (q: string, site: string, why: string) => {
    const { status, html } = await jonasB.search(q);
    const notice = new RegExp(`data-failed="${why}"[\\s\\S]*?</div>`).exec(html)?.[0] ?? "";
    check(`"${q}": ${site} is named (${why}), and the rest is there`,
          status === 200 && notice.includes(site) && cards(html).size >= 2,
          `${status} ${/data-failed="[^"]*"/.exec(html)?.[0] ?? "nothing failed"} ${cards(html).size} cards`);
  };
  const before = Date.now();
  await failure("slow box", "Cults3D", "timeout");
  check("a slow one is given up on", Date.now() - before < 15_000, `${Date.now() - before} ms`);
  await failure("broken box", "MyMiniFactory", "refused");
  await failure("locked box", "Cults3D", "credential");
  await failure("guarded box", "Thingiverse", "challenge");
  await failure("html box", "MyMiniFactory", "unreadable");
  await failure("heavy box", "MyMiniFactory", "unreadable");
  await failure("graphql box", "Cults3D", "unreadable");
  await failure("renamed box", "Thingiverse", "unreadable");
  await failure("moved box", "Thingiverse", "unreachable");
  check("a redirect was not followed", !(await seen()).some((r) => r.at === "elsewhere"));
  await reset();
  await failure("broken box", "MyMiniFactory", "refused");
  check("a failure is asked again, and only the one that failed", (await seen()).length === 1, `${(await seen()).length} requests`);
  await failure("busy box", "Cults3D", "limited");
  await reset();
  const rested = await jonasB.search("another box");
  check("a site that says it is too much is left alone for a while",
        rested.html.includes('data-failed="limited"') && !(await seen()).some((r) => r.url.startsWith("/cults3d")));
  await new Promise((r) => setTimeout(r, 2_100));
  check("and then asked again", cards((await jonasB.search("another box")).html).has("Cults box"));
  const none = await jonasB.search("empty box");
  check("nothing found is said, site by site",
        ["Thingiverse", "Cults3D", "MyMiniFactory"].every((site) => none.html.includes(`${site} has nothing that matches “empty box ${RUN}”`)));

  // ------------------------------------------------------------------
  section("what a site can say, and what becomes of it");
  const hostile = await aylaB.search("hostile box");
  const kept = cards(hostile.html);
  check("a title is text", !hostile.html.includes("<img src=x") && hostile.html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  check("a model that costs money, or is not for an office, is left out",
        !["Costs money", "In the store", "Not for the office"].some((t) => hostile.html.includes(t)));
  check("so is one whose link leads somewhere else",
        !["Script link", "Look-alike link", "Userinfo link", "Id is a path", "javascript:", "evil.example"].some((t) => hostile.html.includes(t)));
  check("and the good ones beside them stay",
        ["Good neighbour", "Free creation", "No pictures"].every((t) => kept.has(t)), [...kept.keys()].join(" | "));
  check("a picture on another host is not offered", picture(kept.get("&lt;img src=x onerror=alert(1)&gt;")) === null);

  await reset();
  const src = picture(kept.get("Good neighbour"))!;
  check("a picture is this app's address", src?.startsWith("/api/search/thumbnail?") === true, src);
  const image = await aylaB.raw(APP + src);
  check("and a picture", image.status === 200 && image.headers.get("content-type") === "image/png" &&
        image.headers.get("x-content-type-options") === "nosniff", `${image.status} ${image.headers.get("content-type")}`);
  const fetched = (await seen())[0];
  check("asked for with no credential and nobody's name",
        fetched !== undefined && !fetched.headers.authorization && !fetched.headers.cookie && !SECRETS.some((s) => JSON.stringify(fetched).includes(s)));
  check("a stranger gets none", (await new Browser().raw(APP + src)).status === 401);
  for (const [title, what] of [
    ["SVG picture", "an SVG"], ["Page for a picture", "a page called .png"],
    ["Huge picture", "one that is too large"], ["Moved picture", "one that redirects"],
  ] as const) {
    const r = await aylaB.raw(APP + picture(kept.get(title)));
    check(`${what} is not passed on`, r.status === 404, `status ${r.status}`);
  }
  check("and the redirect was not followed", !(await seen()).some((r) => r.at === "elsewhere"));
  await reset();
  const signed = new URL(APP + src).searchParams;
  const forged = async (url: string, sig: string) =>
    (await aylaB.raw(`${APP}/api/search/thumbnail?${new URLSearchParams({ url, sig })}`)).status;
  const statuses = [
    await forged(signed.get("url")!, ""), await forged(signed.get("url")!, "AAAA"),
    await forged(`${signed.get("url")}?x`, signed.get("sig")!), await forged("http://169.254.169.254/", signed.get("sig")!),
    await forged("http://localhost:3000/api/health", signed.get("sig")!), await forged("", ""),
  ];
  check("an address this app did not write is refused before anything is asked",
        statuses.every((s) => s === 404) && (await seen()).length === 0, statuses.join(" "));

  // ------------------------------------------------------------------
  section("in a browser");
  if (!CHROME) throw new Error("No Chrome found. Set CHROME_PATH.");
  const chrome = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await chrome.newPage();
    const complaints: string[] = [];
    // Counted where they arrive, so it does not matter which side asked.
    const lookups = async () => ((await (await fetch(`${IMPORT_STUB}/_hits`)).json()) as { api: number }).api;
    await fetch(`${IMPORT_STUB}/_reset`, { method: "POST" });
    page.on("console", (m) => { if (m.type() === "error") complaints.push(m.text()); });
    for (const [name, value] of aylaB.jar) await page.setCookie({ name, value, url: APP });
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${APP}/library`, { waitUntil: "networkidle2" });
    await page.type("#library-search", `box ${RUN}`);
    await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), page.click('button[formaction="/library/search"]')]);
    check("the library's box carries the words over", page.url() === `${APP}/library/search?q=box+${RUN}`, page.url());
    await page.waitForSelector("[data-site-model]");
    await page.$$eval("main li img", (all) => all.forEach((i) => i.scrollIntoView()));
    await page.waitForNetworkIdle();
    const drawn = await page.$$eval("main li img", (all) => all.map((i) => (i as HTMLImageElement).naturalWidth));
    check("the pictures are drawn, the library's too, under the policy as it was", drawn.length === 5 && drawn.every((w) => w > 0), drawn.join());
    check("and the browser refused nothing", complaints.length === 0, complaints.join(" | "));
    check("a phone does not scroll sideways",
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    // Not a click at a point: the passkey nudge may lie over it.
    await page.$eval('[data-site-model="763622"] a[href^="/upload"]', (a) => (a as HTMLElement).click());
    const opensWithLink = async (how: string) => {
      await page.waitForFunction(
        () => (document.querySelector("#import-link") as HTMLInputElement | null)?.value.includes("thing:763622"), { timeout: 15_000 });
      await page.waitForNetworkIdle();
      check(`${how} has the link in the box, and nothing was looked up`, (await lookups()) === 0, `${await lookups()} requests`);
    };
    const boxInSight = async (screen: string) => {
      const at = await page.$eval("#import-link", (i) => {
        const { top, bottom } = i.getBoundingClientRect();
        return { top, bottom, header: document.querySelector("header")!.getBoundingClientRect().bottom, screen: window.innerHeight };
      });
      check(`and the box is on the screen, on ${screen}`, at.top >= at.header && at.bottom <= at.screen, JSON.stringify(at));
    };
    await opensWithLink("the form Request opens");
    await boxInSight("a phone");
    const button = await page.waitForSelector("#import-link + button");
    await button!.tap();
    await page.waitForFunction(() => document.body.textContent?.includes("box.stl"), { timeout: 15_000 });
    check("tapping the button lists the model's files",
          (await lookups()) > 0 && (await page.$eval("#title", (i) => (i as HTMLInputElement).value)) === "Box for a boat");
    for (const [screen, width, height] of [["a small one", 320, 568], ["one on its side", 844, 390]] as const) {
      await page.setViewport({ width, height, isMobile: true, hasTouch: true });
      await page.goto("about:blank");
      await page.goto(`${APP}${href}`, { waitUntil: "networkidle2" });
      await boxInSight(screen);
    }
    // What a link on somebody else's page would do.
    await fetch(`${IMPORT_STUB}/_reset`, { method: "POST" });
    await page.goto("about:blank");
    await page.goto(`${APP}${href?.split("#")[0]}`, { waitUntil: "networkidle2" });
    await opensWithLink("the form opened by its address");

    // Its file is not on the disk, so there is nothing to draw.
    await entry(`Undrawn thing ${RUN}`);
    await page.goto(`${APP}/library/search?q=undrawn+thing+${RUN}`, { waitUntil: "networkidle2" });
    const undrawn = await page.$$eval("main [data-library-entry]", (all) => all.map((li) => li.querySelectorAll("img").length));
    check("a picture that cannot be had leaves an empty square, not a broken one", undrawn.join() === "0", undrawn.join());
  } finally {
    await chrome.close();
  }

  // ------------------------------------------------------------------
  section("asking too much");
  await reset();
  const extra = await person("many@office.example", "Many Searches", "MS");
  const manyB = await signIn(extra);
  let answered = 0;
  // Words the sites have been asked already cost nothing, so these are new.
  while (answered < 25 && !(await manyB.search(`empty box ${answered}`)).html.includes("a lot of searches")) answered++;
  check("one person is stopped after twenty in five minutes", answered === 20, `after ${answered}`);
  check("and the sites were not asked again", (await seen()).length <= 60, `${(await seen()).length} requests`);
  const still = await manyB.search("box");
  check("what is in memory, and the library, still answer", cards(still.html).size >= 4 && still.html.includes("Our own box"));

  // ------------------------------------------------------------------
  section("the credentials stay on the server");
  check(`none of ${said.length} pages had one`, !said.some((html) => SECRETS.some((s) => html.includes(s))));
  let log: string | null = null;
  try {
    log = execFileSync("sh", ["-c", "docker logs ppp-app 2>&1"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch { /* reported below */ }
  if (log === null && !process.env.CI) {
    console.info("  skip  the app is not running as the container ppp-app, so its log was not searched");
  } else {
    check("the log has the failures above in it", log?.includes("[search] cults3d answered 401") === true);
    check("and that a model did not say whether it is for adults",
          log?.includes("[search] thingiverse: 1 of 1 models had no is_nsfw") === true);
    check("and neither a credential nor anybody's words",
          log !== null && !SECRETS.some((s) => log.includes(s)) && !log.includes("hostile box") && !log.includes("hostile%20box"));
  }

  await db.libraryModel.deleteMany();
  console.info(
    `\n${passed} checks passed, ${failures.length} failed` +
      (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
  );
  process.exitCode = failures.length ? 1 : 0;
}

/** Puts the settings row back as the run found it; set once the run may change it. */
let restoreSettings: (() => Promise<void>) | null = null;

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    await restoreSettings?.().catch((e) => { console.error("could not restore the settings row", e); process.exitCode = 1; });
    await db.$disconnect();
  });
