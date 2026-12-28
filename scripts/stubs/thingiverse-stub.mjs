/**
 * A stand-in for Thingiverse, for `npm run verify:import`.
 *
 * The reasons are the ones at the top of `printables-stub.mjs`, and it is built
 * the same way: plain Node, one behaviour per model id, and a second listener
 * serving a perfectly good model that nothing should ever fetch.
 *
 * What it adds is the token. Thingiverse's API wants one on every request and
 * then redirects a download to a host that must not be given it. So the API
 * here answers `401` without the right token, and every request made to
 * anything but the API is searched for it — headers and address both. A client
 * that let `fetch` follow the redirect for it would be caught: the file host
 * is on the same origin here, where `fetch` keeps an Authorization header.
 *
 * `GET /_hits` reports the counts and `POST /_reset` zeroes them.
 */
import { createServer } from "node:http";

const MAIN_PORT = Number(process.env.STUB_PORT ?? 4030);
const ELSEWHERE_PORT = Number(process.env.STUB_ELSEWHERE_PORT ?? 4031);
/** How the *app* reaches the two listeners — these go into redirects. */
const MAIN_ORIGIN = process.env.STUB_ORIGIN ?? `http://localhost:${MAIN_PORT}`;
const ELSEWHERE_ORIGIN = process.env.STUB_ELSEWHERE_ORIGIN ?? `http://localhost:${ELSEWHERE_PORT}`;
/** Not a secret: it opens this file and nothing else. */
const TOKEN = process.env.STUB_TOKEN ?? "stand-in-for-an-app-token";

/** A real binary STL: an axis-aligned box, 12 triangles. */
function binaryStl(x, y, z) {
  const p = [
    [0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0],
    [0, 0, z], [x, 0, z], [x, y, z], [0, y, z],
  ];
  const faces = [
    [0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6], [0, 4, 5], [0, 5, 1],
    [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0],
  ];
  const out = Buffer.alloc(84 + faces.length * 50);
  out.write("thingiverse-stub box", 0, "ascii");
  out.writeUInt32LE(faces.length, 80);
  let at = 84;
  for (const face of faces) {
    at += 12; // the normal, left zero
    for (const i of face) for (const c of p[i]) { out.writeFloatLE(c, at); at += 4; }
    at += 2; // attribute byte count
  }
  return out;
}

const box = binaryStl(40, 20, 10);
const html = Buffer.from("<!doctype html><title>Just a moment…</title><p>Not a model.</p>");

/** What the file host serves, by path. */
const BLOBS = {
  "/cdn/box.stl": box,
  "/cdn/page.stl": html,
  "/cdn/padded.stl": Buffer.concat([box, Buffer.alloc(4096)]),
};

// The API gives ids as numbers. It also gives a `download_url`; this one points
// somewhere it should not, so that using it would show.
const file = (id, name, size) => ({
  id, name, size,
  public_url: `https://www.thingiverse.com/download:${id}`,
  download_url: `${ELSEWHERE_ORIGIN}/files/${id}/download`,
});
const thing = (id, name, files, more = {}) => ({
  id, name, files,
  creator: { id: 1, name: "StubMaker", public_url: "https://www.thingiverse.com/StubMaker" },
  license: "Creative Commons - Attribution",
  public_url: `https://www.thingiverse.com/thing:${id}`,
  ...more,
});

/** One behaviour per thing. The comment says what the importer should do. */
const THINGS = {
  // The good one: two printable files, one that is not, one over the cap.
  763622: thing(763622, "Box for a boat", [
    file(101, "box.stl", box.length),
    file(102, "plate.3mf", 2_000),
    file(103, "drawing.step", 52_000),
    file(104, "whole-harbour.stl", 300 * 1024 * 1024),
  ]),
  // Named .stl, is a web page. Fetched, inspected, refused.
  5001: thing(5001, "Not what it says", [file(201, "page.stl", html.length)]),
  // Redirects off the file host. Refused before connecting.
  5002: thing(5002, "Points elsewhere", [file(301, "box.stl", box.length)]),
  // Redirects to the file host, which redirects again. One hop is the limit.
  5003: thing(5003, "Redirects twice", [file(401, "box.stl", box.length)]),
  // Listed at one size, delivered larger, with a header that admits it…
  5004: thing(5004, "Larger than listed", [file(501, "padded.stl", box.length)]),
  // …and without one.
  5005: thing(5005, "Larger than listed, quietly", [file(601, "padded.stl", box.length)]),
  // The redirect goes to the right host with the token in its address.
  5006: thing(5006, "Hands the token back", [file(701, "box.stl", box.length)]),
  // The redirect does not say where to.
  5007: thing(5007, "Redirects nowhere", [file(801, "box.stl", box.length)]),
  // The download answers without redirecting.
  5008: thing(5008, "Does not redirect", [file(901, "box.stl", box.length)]),
  // The redirect goes to the right host with somebody's credentials in it.
  5009: thing(5009, "Signs in as somebody", [file(1001, "box.stl", box.length)]),
  // The file host wants a browser to prove itself.
  5010: thing(5010, "Challenged at the file", [file(1101, "box.stl", box.length)]),
  // No creator, no licence, which the API may leave out.
  5011: thing(5011, "Nobody's", [file(1201, "box.stl", box.length)], { creator: null, license: null }),
  // More files than one answer holds: the printable one is on the second page.
  5012: thing(5012, "Two pages", [file(1301, "render.png", 9_000), file(1302, "second.stl", box.length)], { perPage: 1 }),
};

/** file id → where the API redirects its download. */
const LOCATIONS = {
  101: `${MAIN_ORIGIN}/cdn/box.stl`,
  201: `${MAIN_ORIGIN}/cdn/page.stl`,
  301: `${ELSEWHERE_ORIGIN}/cdn/box.stl`,
  401: `${MAIN_ORIGIN}/cdn/redirect`,
  501: `${MAIN_ORIGIN}/cdn/padded.stl`,
  601: `${MAIN_ORIGIN}/cdn/chunked.stl`,
  701: `${MAIN_ORIGIN}/cdn/box.stl?access_token=${TOKEN}`,
  801: null,
  1001: `${MAIN_ORIGIN.replace("://", "://user:pw@")}/cdn/box.stl`,
  1101: `${MAIN_ORIGIN}/cdn/challenge`,
  1201: `${MAIN_ORIGIN}/cdn/box.stl`,
  1302: `${MAIN_ORIGIN}/cdn/box.stl`,
};

const fresh = () => ({ api: 0, files: 0, elsewhere: 0, tokenLeaks: 0, lastUserAgent: null });
let hits = fresh();

/** The token anywhere in a request that should not have it. */
const carriesToken = (req) => (req.url ?? "").includes(TOKEN) || JSON.stringify(req.rawHeaders).includes(TOKEN);

const json = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
};
const page = (res, status, headers = {}) => {
  res.writeHead(status, { "content-type": "text/html", ...headers });
  res.end(html);
};

function api(req, res, url) {
  hits.api++;
  hits.lastUserAgent = req.headers["user-agent"] ?? null;
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: "Unauthorized" });

  const download = /^\/files\/(\d+)\/download$/.exec(url.pathname);
  if (download) {
    const id = download[1];
    if (id === "901") {
      res.writeHead(200, { "content-type": "application/sla", "content-length": box.length });
      return res.end(box);
    }
    if (!(id in LOCATIONS)) return json(res, 404, { error: "Not Found" });
    res.writeHead(302, LOCATIONS[id] === null ? {} : { location: LOCATIONS[id] });
    return res.end();
  }

  const [, id, files] = /^\/things\/(\d+)(\/files)?$/.exec(url.pathname) ?? [];
  // The API falling over; turning the token down; keeping a thing private;
  // having had enough; asking for a browser; answering with a web page.
  if (id === "6001") return json(res, 500, { error: "internal" });
  if (id === "6002") return json(res, 401, { error: `Unauthorized: ${TOKEN}` });
  if (id === "6003") return json(res, 403, { error: "Forbidden" });
  if (id === "6004") return json(res, 429, { error: "Too Many Requests" });
  if (id === "6005") return page(res, 403, { "cf-mitigated": "challenge" });
  if (id === "6006") return page(res, 200);
  // The API changing shape under the app: `name` became `title`.
  if (id === "6007") return json(res, 200, { id: 6007, title: "Renamed fields" });
  // Answering about a thing that was not asked for.
  if (id === "6008") return json(res, 200, THINGS[763622]);
  // The API itself redirecting, which only a download may do.
  if (id === "6009") {
    res.writeHead(302, { location: `${ELSEWHERE_ORIGIN}/things/763622` });
    return res.end();
  }

  const found = THINGS[id];
  if (!found) return json(res, 404, { error: "Not Found" });
  const { files: all, perPage = 100, ...detail } = found;
  if (!files) return json(res, 200, detail);
  const at = Number(url.searchParams.get("page") ?? 1);
  // The next page's address points elsewhere: only that there is one counts.
  const more = at * perPage < all.length;
  return json(res, 200, all.slice((at - 1) * perPage, at * perPage),
    more ? { link: `<${ELSEWHERE_ORIGIN}/things/${id}/files?page=${at + 1}>; rel="next"` } : {});
}

const main = createServer((req, res) => {
  const url = new URL(req.url ?? "/", MAIN_ORIGIN);
  if (url.pathname === "/_hits") return json(res, 200, hits);
  if (url.pathname === "/_reset" && req.method === "POST") {
    hits = fresh();
    return json(res, 200, { ok: true });
  }
  if (!url.pathname.startsWith("/cdn/")) return api(req, res, url);

  hits.files++;
  if (carriesToken(req)) hits.tokenLeaks++;
  if (url.pathname === "/cdn/redirect") {
    res.writeHead(302, { location: `${ELSEWHERE_ORIGIN}/cdn/box.stl` });
    return res.end();
  }
  if (url.pathname === "/cdn/challenge") return page(res, 403, { "cf-mitigated": "challenge" });
  if (url.pathname === "/cdn/chunked.stl") {
    // No Content-Length: Node chunks it, and the size is only knowable by reading.
    res.writeHead(200, { "content-type": "application/sla" });
    res.write(box);
    return res.end(Buffer.alloc(4096));
  }
  const blob = BLOBS[url.pathname];
  if (!blob) return json(res, 404, { error: "the stub has nothing there" });
  res.writeHead(200, { "content-type": "application/sla", "content-length": blob.length });
  res.end(blob);
});

const elsewhere = createServer((req, res) => {
  hits.elsewhere++;
  if (carriesToken(req)) hits.tokenLeaks++;
  res.writeHead(200, { "content-type": "application/sla", "content-length": box.length });
  res.end(box);
});

main.listen(MAIN_PORT, "0.0.0.0", () => console.info(`thingiverse stub on :${MAIN_PORT} (as ${MAIN_ORIGIN})`));
elsewhere.listen(ELSEWHERE_PORT, "0.0.0.0", () => console.info(`  elsewhere on :${ELSEWHERE_PORT} (as ${ELSEWHERE_ORIGIN})`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    main.close();
    elsewhere.close();
    process.exit(0);
  });
}
