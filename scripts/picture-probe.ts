/**
 * `verify:library`'s child process, which calls the pictures' queue directly:
 * from outside, one drawing at a time and twenty look the same.
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/picture-probe.ts
 *
 * No server and no database, in a directory of its own.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  if (!ok) failed = true;
}

/** `count` upright triangles, one behind the other. */
function fins(count: number): Uint8Array {
  const buf = new Uint8Array(84 + count * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, count, true);
  for (let i = 0; i < count; i++) {
    [0, i, 0, count, i, 0, 0, i, count].forEach((v, n) => view.setFloat32(84 + i * 50 + 12 + n * 4, v, true));
  }
  return buf;
}
const ascii = new TextEncoder().encode(
  "solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 9 0 0\nvertex 0 9 0\nendloop\nendfacet\nendsolid s\n",
);

async function main() {
  const root = await mkdtemp(join(tmpdir(), "ppp-pictures-"));
  process.env.MODELS_ROOT = root; // read when storage.ts loads, so before it does
  const { drawAdded, pictureOf } = await import("../src/lib/library-picture");
  const { MAX_CONCURRENT_UPLOADS, MAX_QUEUED_UPLOADS } = await import("../src/lib/upload-limits");
  const { acquireSlot, releaseSlot } = await import("../src/lib/upload-slots");
  try {
    // Slow ones first. Side by side, the quick ones behind them would be done
    // before them; in a queue nothing overtakes.
    const keys = Array.from({ length: 12 }, (_, i) => `${i}.stl`);
    for (const [i, key] of keys.entries()) await writeFile(join(root, key), fins(i < 3 ? 900 : 3));
    const order: number[] = [];
    const ask = (key: string, i: number) => pictureOf(key).finally(() => order.push(i));
    const slow = keys.slice(0, 3).map(ask);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const all = await Promise.all([...slow, ...keys.slice(3).map((key, i) => ask(key, i + 3))]);
    check("a page of models is drawn one after another", order.slice(0, 3).every((i) => i < 3), order.join(" "));
    check("and every one is drawn and kept",
          all.every((p) => p instanceof Uint8Array) && keys.every((key) => existsSync(join(root, `${key}.png`))));

    await writeFile(join(root, "text.stl"), ascii);
    const shared = await Promise.all([pictureOf("text.stl"), pictureOf("text.stl")]);
    check("two people asking for one share it", shared[0] === shared[1] && shared[0] instanceof Uint8Array);

    await writeFile(join(root, "junk.stl"), "hello there");
    check("a file that is not a model has none", (await pictureOf("junk.stl")) === "none");
    await writeFile(join(root, "junk.stl"), fins(3));
    check("and is not read again to find that out", (await pictureOf("junk.stl")) === "none");
    check("one that is not there is an error, and holds nobody up",
          (await pictureOf("gone.stl").then(() => false, () => true)) && (await pictureOf("0.stl")) instanceof Uint8Array);

    await writeFile(join(root, "wait.stl"), ascii);
    for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i++) await acquireSlot();
    const queued = Array.from({ length: MAX_QUEUED_UPLOADS }, () => acquireSlot());
    check("one that must be held whole counts as an upload does", (await pictureOf("wait.stl")) === "busy");
    for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i++) releaseSlot();
    for (const slot of queued) await slot.then(releaseSlot);
    check("and is drawn once there is room", (await pictureOf("wait.stl")) instanceof Uint8Array);

    const quiet = console.error;
    console.error = () => {};
    await drawAdded("new.stl", () => { throw new RangeError("out of memory"); });
    await drawAdded("new.stl", () => [{ triangles: 1, read: () => { throw new Error("damaged"); } }]);
    console.error = quiet;
    check("whatever goes wrong while drawing, adding goes on", true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
