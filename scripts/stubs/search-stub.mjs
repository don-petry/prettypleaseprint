/**
 * A stand-in for the three sites the search page asks, for `npm run verify:search`.
 *
 * One listener for all of them, each under its own path, because `SEARCH_BASE`
 * moves them together. What a site does is decided by the words searched for:
 * see BEHAVIOUR. The answers are shaped like the sites' own; the names in them
 * are made up. A second listener stands for everywhere else, and nothing
 * should ever connect to it.
 *
 * `GET /_seen` lists every request, headers included, and `POST /_reset`
 * forgets them.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 4040);
const ELSEWHERE_PORT = Number(process.env.STUB_ELSEWHERE_PORT ?? 4041);
/** How the *app* reaches the two listeners. */
const ORIGIN = process.env.STUB_ORIGIN ?? `http://localhost:${PORT}`;
const ELSEWHERE = process.env.STUB_ELSEWHERE_ORIGIN ?? `http://localhost:${ELSEWHERE_PORT}`;
/** Not secrets: they open this file and nothing else. */
const TOKEN = "stand-in-for-an-app-token";
const CULTS = `Basic ${Buffer.from("stand-in:stand-in-for-a-cults-key").toString("base64")}`;
const MMF_KEY = "stand-in-for-a-myminifactory-key";

/** A real 1x1 PNG. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PICTURES = {
  "/img/ok.png": [200, "image/png", png],
  // Named and labelled a picture, is a web page.
  "/img/page.png": [200, "image/png", Buffer.from("<!doctype html><script>alert(1)</script>")],
  // An SVG can hold script.
  "/img/drawing.svg": [200, "image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
  "/img/huge.png": [200, "image/png", Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)])],
};

const thing = (id, name, more = {}) => ({
  id, name,
  url: `https://api.thingiverse.com/things/${id}`,
  public_url: `https://www.thingiverse.com/thing:${id}`,
  thumbnail: `${ORIGIN}/img/ok.png`,
  preview_image: `${ORIGIN}/img/ok.png`,
  creator: { id: 1, name: "StubMaker", public_url: "https://www.thingiverse.com/StubMaker" },
  license: "Creative Commons - Attribution",
  is_private: 0, is_purchased: 0, is_published: 1, is_nsfw: null,
  ...more,
});
const creation = (id, name, more = {}) => ({
  id: `Q3JlYXRpb24v${id}`, name,
  url: `https://cults3d.com/en/3d-model/various/stub-${id}`,
  illustrationImageUrl: `${ORIGIN}/img/ok.png`,
  creator: { nick: "stub_cults" },
  license: { name: "CC BY-SA" },
  price: { cents: 0 },
  ...more,
});
const object = (id, name, more = {}) => ({
  id, name,
  url: `https://www.myminifactory.com/object/3d-print-stub-${id}`,
  designer: { id: 9, username: "stub_mmf", name: "Stub Factory" },
  images: [
    { id: 1, is_primary: false, thumbnail: { url: `${ORIGIN}/img/page.png` } },
    { id: 2, is_primary: true, thumbnail: { url: `${ORIGIN}/img/ok.png` }, standard: { url: `${ORIGIN}/img/ok.png` } },
  ],
  licenses: [{ type: "share", value: true }],
  ...more,
});

const wrap = {
  thingiverse: (models) => ({ total: models.length, hits: models }),
  cults3d: (models) => ({ data: { creationsSearchBatch: { results: models } } }),
  myminifactory: (models) => ({ total_count: models.length, items: models }),
};
const good = {
  thingiverse: () => [thing(763622, "Box for a boat"), thing(763623, "Nobody's box", { creator: null, license: null })],
  cults3d: () => [creation(1, "Cults box")],
  myminifactory: () => [object(11, "Factory box")],
};

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const page = (res, status, headers = {}) => {
  res.writeHead(status, { "content-type": "text/html", ...headers });
  res.end("<!doctype html><title>Just a moment…</title>");
};

/** The first two words → site → what it does instead of answering well. */
const BEHAVIOUR = {
  "slow box": { cults3d: () => {} }, // never answers
  "broken box": { myminifactory: (res) => json(res, 500, { error: "internal" }) },
  "locked box": { cults3d: (res) => json(res, 401, { error: "Unauthorized" }) },
  "busy box": { cults3d: (res) => json(res, 429, { error: "Too Many Requests" }, { "retry-after": "2" }) },
  "guarded box": { thingiverse: (res) => page(res, 403, { "cf-mitigated": "challenge" }) },
  "html box": { myminifactory: (res) => page(res, 200) },
  "moved box": {
    thingiverse: (res) => {
      res.writeHead(302, { location: `${ELSEWHERE}/search/box` });
      res.end();
    },
  },
  "heavy box": { myminifactory: (res) => json(res, 200, { items: [], padding: "x".repeat(3 * 1024 * 1024) }) },
  "graphql box": { cults3d: (res) => json(res, 200, { data: null, errors: [{ message: "no" }] }) },
  "renamed box": { thingiverse: (res) => json(res, 200, { hits: [{ id: 5, title: "Renamed field" }] }) },
  "empty box": {
    thingiverse: (res) => json(res, 200, wrap.thingiverse([])),
    cults3d: (res) => json(res, 200, wrap.cults3d([])),
    myminifactory: (res) => json(res, 200, wrap.myminifactory([])),
  },
  // Fields left out altogether, not null: `undefined` does not survive JSON.
  "sparse box": {
    thingiverse: (res) => json(res, 200, wrap.thingiverse([thing(21, "Unrated thing", { is_nsfw: undefined })])),
    myminifactory: (res) =>
      json(res, 200, wrap.myminifactory([
        object(21, "Unmarked object", {
          images: [{ id: 1, thumbnail: { url: `${ORIGIN}/img/ok.png` } }],
          licenses: [{ type: "share" }],
        }),
        object(22, "Store object", { licenses: [{ type: "store" }] }),
      ])),
  },
  // Every way one model among good ones can be wrong.
  "hostile box": {
    thingiverse: (res) =>
      json(res, 200, wrap.thingiverse([
        thing(1, "<img src=x onerror=alert(1)>", { license: "‮evil", preview_image: `${ELSEWHERE}/img/ok.png` }),
        thing(2, "Not for the office", { is_nsfw: true }),
        thing("3/../4", "Id is a path"),
        thing(5, "Good neighbour"),
        thing(6, "SVG picture", { preview_image: `${ORIGIN}/img/drawing.svg` }),
        thing(7, "Page for a picture", { preview_image: `${ORIGIN}/img/page.png` }),
        thing(8, "Huge picture", { preview_image: `${ORIGIN}/img/huge.png` }),
        thing(9, "Moved picture", { preview_image: `${ORIGIN}/img/moved.png` }),
      ])),
    cults3d: (res) =>
      json(res, 200, wrap.cults3d([
        creation(1, "Script link", { url: "javascript:alert(1)" }),
        creation(2, "Look-alike link", { url: "https://cults3d.com.evil.example/x" }),
        creation(3, "Costs money", { price: { cents: 499 } }),
        creation(4, "Free creation"),
      ])),
    myminifactory: (res) =>
      json(res, 200, wrap.myminifactory([
        object(1, "In the store", { licenses: [{ type: "store", value: true }] }),
        object(2, "Userinfo link", { url: "https://www.myminifactory.com@evil.example/object/1" }),
        object(3, "No pictures", { images: [] }),
      ])),
  },
};

let seen = [];

function site(req, res, name, words) {
  const odd = BEHAVIOUR[words.split(" ", 2).join(" ")]?.[name];
  return odd ? odd(res) : json(res, 200, wrap[name](good[name]()));
}

const main = createServer((req, res) => {
  const url = new URL(req.url ?? "/", ORIGIN);
  if (url.pathname === "/_seen") return json(res, 200, seen);
  if (url.pathname === "/_reset") {
    seen = [];
    return json(res, 200, { ok: true });
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    seen.push({ at: "sites", method: req.method, url: req.url, headers: req.headers, body });
    if (url.pathname === "/img/moved.png") {
      res.writeHead(302, { location: `${ELSEWHERE}/img/ok.png` });
      return res.end();
    }
    if (url.pathname in PICTURES) {
      const [status, type, bytes] = PICTURES[url.pathname];
      res.writeHead(status, { "content-type": type });
      return res.end(bytes);
    }
    const term = /^\/thingiverse\/search\/([^/]+)$/.exec(url.pathname);
    if (term) {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: "Unauthorized" });
      return site(req, res, "thingiverse", decodeURIComponent(term[1]));
    }
    if (url.pathname === "/cults3d/graphql") {
      if (req.headers.authorization !== CULTS) return json(res, 401, { error: "Unauthorized" });
      return site(req, res, "cults3d", JSON.parse(body).variables.q);
    }
    if (url.pathname === "/myminifactory/api/v2/search") {
      if (url.searchParams.get("key") !== MMF_KEY) return json(res, 401, { error: "Unauthorized" });
      return site(req, res, "myminifactory", url.searchParams.get("q"));
    }
    json(res, 404, { error: "the stub has nothing there" });
  });
});

const elsewhere = createServer((req, res) => {
  seen.push({ at: "elsewhere", method: req.method, url: req.url, headers: req.headers, body: "" });
  res.writeHead(200, { "content-type": "image/png" });
  res.end(png);
});

main.listen(PORT, "0.0.0.0", () => console.info(`search stub on :${PORT} (as ${ORIGIN})`));
elsewhere.listen(ELSEWHERE_PORT, "0.0.0.0", () => console.info(`  elsewhere on :${ELSEWHERE_PORT} (as ${ELSEWHERE})`));

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
