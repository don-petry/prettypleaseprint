/**
 * Checks the upload validator against generated fixtures, including files
 * built specifically to get past it.
 *
 *   npm run verify:models
 *
 * No server and no database — this exercises `src/lib/models.ts` directly, and
 * the rule in `src/lib/build-volume.ts` that holds a measured size to the
 * printer's, the resin estimates in `src/lib/resin.ts` and the pictures from
 * `src/lib/picture.ts`, so it runs in seconds and can sit in a pre-commit hook.
 */
import { unzlibSync, zipSync, zlibSync } from "fflate";
import {
  facesOf,
  inspectModel,
  formatBytes,
  safeFilename,
  MAX_BYTES,
  type Rejection,
} from "../src/lib/models";
import { checkFit, parseBuildVolume, sizeColumns, storedSize, toBuildVolume } from "../src/lib/build-volume";
import { MAX_SHELLS, MAX_VOLUME_TRIANGLES } from "../src/lib/mesh-volume";
import { drawPicture, PICTURE_HEIGHT, PICTURE_WIDTH } from "../src/lib/picture";
import {
  COST_FIELDS, TIMING_FIELDS, estimateCost, estimateTime, parseResinCost, parseResinTiming, resinEstimate, resinText,
  writeResinCost, writeResinTiming,
} from "../src/lib/resin";

let passed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `\n          ${detail}`}`);
  ok ? passed++ : failures.push(name);
}
const section = (t: string) => console.info(`\n── ${t} ${"─".repeat(Math.max(0, 52 - t.length))}`);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The 12 triangles of an axis-aligned box from the origin to (x, y, z). */
function boxTriangles(x: number, y: number, z: number): number[][] {
  const p = [
    [0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0],
    [0, 0, z], [x, 0, z], [x, y, z], [0, y, z],
  ];
  const faces = [
    [0, 1, 2], [0, 2, 3], // bottom
    [4, 6, 5], [4, 7, 6], // top
    [0, 4, 5], [0, 5, 1], // front
    [1, 5, 6], [1, 6, 2], // right
    [2, 6, 7], [2, 7, 3], // back
    [3, 7, 4], [3, 4, 0], // left
  ];
  return faces.map((f) => f.flatMap((i) => p[i]!));
}

function binaryStl(x: number, y: number, z: number, header = "generated"): Uint8Array {
  const tris = boxTriangles(x, y, z);
  const buf = new Uint8Array(84 + tris.length * 50);
  const view = new DataView(buf.buffer);
  new TextEncoder().encodeInto(header, buf.subarray(0, 80));
  view.setUint32(80, tris.length, true);
  let off = 84;
  for (const t of tris) {
    // normal left at 0,0,0 — slicers recompute it anyway
    for (let i = 0; i < 9; i++) view.setFloat32(off + 12 + i * 4, t[i]!, true);
    off += 50;
  }
  return buf;
}

function asciiStl(x: number, y: number, z: number): Uint8Array {
  const tris = boxTriangles(x, y, z);
  let s = "solid generated\n";
  for (const t of tris) {
    s += "  facet normal 0 0 0\n    outer loop\n";
    for (let v = 0; v < 3; v++) {
      s += `      vertex ${t[v * 3]} ${t[v * 3 + 1]} ${t[v * 3 + 2]}\n`;
    }
    s += "    endloop\n  endfacet\n";
  }
  return new TextEncoder().encode(s + "endsolid generated\n");
}

function threeMf(x: number, y: number, z: number, unit = "millimeter"): Uint8Array {
  const p = [
    [0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0],
    [0, 0, z], [x, 0, z], [x, y, z], [0, y, z],
  ];
  const model =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="${unit}" xml:lang="en-US">\n<resources><object id="1" type="model"><mesh>\n<vertices>\n` +
    p.map((v) => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join("\n") +
    `\n</vertices>\n<triangles>\n` +
    boxTriangles(1, 1, 1).map((_, i) => `<triangle v1="0" v2="1" v3="2" i="${i}"/>`).join("\n") +
    `\n</triangles>\n</mesh></object></resources>\n</model>`;
  return zipSync({
    "[Content_Types].xml": new TextEncoder().encode(`<?xml version="1.0"?><Types/>`),
    "3D/3dmodel.model": new TextEncoder().encode(model),
  });
}

/**
 * A 3MF in the shape the *production extension* emits: the root part carries no
 * geometry of its own, only a component that references a mesh in a separate
 * `3D/Objects/*.model` part. Bambu Studio, OrcaSlicer multi-object plates and
 * several CAD exporters write this — and it was being refused because the
 * validator read only the root part. Regression guard for that bug.
 */
function threeMfProduction(x: number, y: number, z: number): Uint8Array {
  const p = [
    [0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0],
    [0, 0, z], [x, 0, z], [x, y, z], [0, y, z],
  ];
  const objectPart =
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter">\n<resources>` +
    `<object id="2" type="model"><mesh><vertices>` +
    p.map((v) => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join("") +
    `</vertices><triangles>` +
    boxTriangles(1, 1, 1).map(() => `<triangle v1="0" v2="1" v3="2"/>`).join("") +
    `</triangles></mesh></object></resources>\n</model>`;
  const root =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="millimeter" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">\n` +
    `<resources><object id="1" type="model"><components>` +
    `<component objectid="2" p:path="/3D/Objects/object_1.model"/>` +
    `</components></object></resources><build><item objectid="1"/></build>\n</model>`;
  return zipSync({
    "[Content_Types].xml": new TextEncoder().encode(`<?xml version="1.0"?><Types/>`),
    "3D/3dmodel.model": new TextEncoder().encode(root),
    "3D/Objects/object_1.model": new TextEncoder().encode(objectPart),
  });
}

/**
 * A 3MF in the shape Cura writes: the mesh is stored in a scaled-down local
 * space and the real size lives in the `<build>` `<item>` transform. Reading
 * the raw vertices reports a box a thousandth of the true size — the bug that
 * showed real models as "0 × 0 × 0 mm". The item here scales by 1000, so a
 * mesh spanning `dim/1000` locally must come back as `dim` millimetres.
 */
function threeMfScaled(x: number, y: number, z: number): Uint8Array {
  const s = 1000;
  const p = [
    [0, 0, 0], [x / s, 0, 0], [x / s, y / s, 0], [0, y / s, 0],
    [0, 0, z / s], [x / s, 0, z / s], [x / s, y / s, z / s], [0, y / s, z / s],
  ];
  const model =
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter">\n<resources>` +
    `<object id="1" type="model"><mesh><vertices>` +
    p.map((v) => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join("") +
    `</vertices><triangles>` +
    boxTriangles(1, 1, 1).map(() => `<triangle v1="0" v2="1" v3="2"/>`).join("") +
    `</triangles></mesh></object></resources>` +
    `<build><item objectid="1" transform="${s} 0 0 0 ${s} 0 0 0 ${s} 0 0 0"/></build>\n</model>`;
  return zipSync({
    "[Content_Types].xml": new TextEncoder().encode(`<?xml version="1.0"?><Types/>`),
    "3D/3dmodel.model": new TextEncoder().encode(model),
  });
}

const ok = (r: ReturnType<typeof inspectModel>) => (r.ok ? r : null);
const why = (r: ReturnType<typeof inspectModel>): Rejection | "accepted" =>
  r.ok ? "accepted" : r.reason;

// ---------------------------------------------------------------------------

section("legitimate files are measured correctly");

const bin = inspectModel("hook.stl", binaryStl(78, 40, 22));
check("binary STL accepted", bin.ok, why(bin));
check("binary STL dimensions match the mesh", ok(bin)?.dims === "78 × 40 × 22 mm", ok(bin)?.dims);
check("binary STL triangle count is right", ok(bin)?.triangles === 12, String(ok(bin)?.triangles));

const asc = inspectModel("hook.stl", asciiStl(120, 18, 12));
check("ASCII STL accepted", asc.ok, why(asc));
check("ASCII STL dimensions match the mesh", ok(asc)?.dims === "120 × 18 × 12 mm", ok(asc)?.dims);

const mf = inspectModel("sign.3mf", threeMf(160, 60, 8));
check("3MF accepted", mf.ok, why(mf));
check("3MF dimensions match the mesh", ok(mf)?.dims === "160 × 60 × 8 mm", ok(mf)?.dims);

const inches = inspectModel("sign.3mf", threeMf(1, 2, 4, "inch"));
check("3MF unit attribute is honoured (inch -> mm)",
      ok(inches)?.dims === "25 × 51 × 102 mm", ok(inches)?.dims);

const microns = inspectModel("tiny.3mf", threeMf(10000, 20000, 5000, "micron"));
check("3MF micron unit is honoured", ok(microns)?.dims === "10 × 20 × 5 mm", ok(microns)?.dims);

// The bug this guards: a production-extension 3MF (geometry in a separate
// component part) was refused because only the root part was read.
const prod = inspectModel("plate.3mf", threeMfProduction(30, 20, 10));
check("3MF production extension accepted (geometry in a component part)", prod.ok, why(prod));
check("its dimensions come from the referenced part",
      ok(prod)?.dims === "30 × 20 × 10 mm", ok(prod)?.dims);

// The bug this guards: a Cura-style 3MF measured 0 × 0 × 0 because the size
// lived in the build item's transform, which was not applied.
const scaled = inspectModel("cura.3mf", threeMfScaled(30, 20, 10));
check("3MF build-item transform is applied (not 0 × 0 × 0)",
      ok(scaled)?.dims === "30 × 20 × 10 mm", ok(scaled)?.dims);

// A binary STL whose 80-byte header begins with the word "solid" — the classic
// way a naive sniffer misreads the format.
const trap = inspectModel("trap.stl", binaryStl(30, 30, 30, "solid but actually binary"));
check("a binary STL with a 'solid' header is not mistaken for ASCII",
      ok(trap)?.dims === "30 × 30 × 30 mm", ok(trap)?.dims);

section("hostile and malformed files are refused");

const cases: Array<[string, string, Uint8Array, Rejection]> = [
  ["an empty file", "x.stl", new Uint8Array(0), "empty"],
  ["a PDF renamed to .stl", "invoice.stl",
    new TextEncoder().encode("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n1 0 obj"), "not_a_model"],
  ["an ELF binary renamed to .stl", "payload.stl",
    new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, ...new Array(200).fill(0)]), "not_a_model"],
  ["an HTML file renamed to .stl", "page.stl",
    new TextEncoder().encode("<!DOCTYPE html><script>alert(1)</script>"), "not_a_model"],
  ["a .exe", "tool.exe", binaryStl(10, 10, 10), "bad_extension"],
  ["no extension at all", "model", binaryStl(10, 10, 10), "bad_extension"],
  ["a zip that is not a 3MF", "archive.3mf",
    zipSync({ "readme.txt": new TextEncoder().encode("nothing here") }), "not_a_model"],
  ["a 3MF whose model part has no vertices", "hollow.3mf",
    zipSync({ "3D/3dmodel.model": new TextEncoder().encode('<?xml version="1.0"?><model/>') }),
    "not_a_model"],
];

for (const [label, name, bytes, expected] of cases) {
  const r = inspectModel(name, bytes);
  check(`${label} is refused`, !r.ok && r.reason === expected, `got "${why(r)}", expected "${expected}"`);
}

// An STL that lies about its triangle count: the structural size check is what
// catches this, since 84 + count*50 will not equal the real length.
const liar = binaryStl(20, 20, 20);
new DataView(liar.buffer).setUint32(80, 5_000_000, true);
const liarResult = inspectModel("liar.stl", liar);
check("an STL lying about its triangle count is refused",
      !liarResult.ok && liarResult.reason === "not_a_model", why(liarResult));

// Extension and content must agree even when both are printable formats.
const mismatch = inspectModel("mislabelled.3mf", binaryStl(20, 20, 20));
check("an STL renamed to .3mf is refused", !mismatch.ok, why(mismatch));
const mismatch2 = inspectModel("mislabelled.stl", threeMf(20, 20, 20));
check("a 3MF renamed to .stl is refused", !mismatch2.ok, why(mismatch2));

// Path traversal via the archive member name must not reach the filesystem —
// nothing is ever written from the archive, but the member must not be picked
// up as the model part either.
const traversal = zipSync({
  "../../../../etc/3dmodel.model": new TextEncoder().encode('<?xml version="1.0"?><model/>'),
});
const traversalResult = inspectModel("evil.3mf", traversal);
check("a 3MF with a traversal path in its member name is refused",
      !traversalResult.ok, why(traversalResult));

section("resource limits hold");

const oversize = new Uint8Array(MAX_BYTES + 1);
oversize.set([0x50, 0x4b, 0x03, 0x04]);
const big = inspectModel("huge.stl", oversize);
check("a file over 50 MB is refused before parsing",
      !big.ok && big.reason === "too_large", why(big));

// A zip bomb: a small archive that inflates enormously. The guard has to fire
// on the declared uncompressed size, before the bytes are actually inflated.
const bombPayload = new Uint8Array(400 * 1024 * 1024);
const bomb = zipSync({ "3D/3dmodel.model": zlibSync(bombPayload, { level: 9 }) });
const t0 = Date.now();
const bombResult = inspectModel("bomb.3mf", bomb);
const elapsed = Date.now() - t0;
check("a zip bomb is refused", !bombResult.ok, why(bombResult));
check("and refused quickly, without inflating it", elapsed < 4000, `took ${elapsed}ms`);

section("does it fit the printer?");

const plate = { width: 218, depth: 118, height: 220 };
const over = (x: number, y: number, z: number, v = plate) =>
  checkFit({ x, y, z }, v)?.over.map((d) => d.dimension).join() ?? "fits";
const turned = (x: number, y: number, z: number) => checkFit({ x, y, z }, plate)?.fitsTurned;

check("a model inside the volume fits", over(100, 100, 100) === "fits");
check("exactly the volume fits", over(218, 118, 220) === "fits");
check("a tenth of a millimetre over does not", over(218, 118.1, 220) === "depth");
check("each dimension is named, and only those that are too large",
      over(219, 100, 100) === "width" && over(100, 129, 100) === "depth" && over(100, 100, 221) === "height" &&
      over(300, 300, 300) === "width,depth,height");
const deep = checkFit({ x: 100, y: 129.4, z: 50 }, plate);
check("with its measured size and the printer's", deep?.over[0]?.size === 129.4 && deep.over[0].limit === 118,
      JSON.stringify(deep));
check("a deep model that fits across the plate is said to", turned(100, 129, 50) === true);
check("turned to exactly the volume fits too", turned(118, 218, 220) === true);
check("turning does not help one too large both ways", turned(129, 129, 50) === false);
check("nor one that is too tall, whatever its base", turned(100, 129, 221) === false && turned(50, 50, 221) === false);
check("the volume is held to the precision sizes are measured in, so an exact fit is one",
      over(100, 118.4, 100, { ...plate, depth: 118.37 }) === "fits" &&
      over(100, 118.5, 100, { ...plate, depth: 118.37 }) === "depth");
const exact = ok(inspectModel("exact.stl", binaryStl(218, 118.37, 220)));
check("…measured from a real file", !!exact && checkFit(exact.size, { ...plate, depth: 118.37 }) === null,
      JSON.stringify(exact?.size));
check("with no volume, or no size, there is nothing to say",
      checkFit({ x: 999, y: 999, z: 999 }, null) === null && checkFit(null, plate) === null);

const roundTrip = storedSize(sizeColumns({ x: 129.4, y: 22, z: 8.9 }));
check("a size goes through the ticket's columns unrounded",
      JSON.stringify(roundTrip) === JSON.stringify({ x: 129.4, y: 22, z: 8.9 }), JSON.stringify(roundTrip));
check("a ticket without all three has no size", storedSize({ sizeX: 10, sizeY: null, sizeZ: 10 }) === null);
check("a box that is not finite is stored as unmeasured",
      storedSize(sizeColumns({ x: Infinity, y: 1, z: 1 })) === null && storedSize(sizeColumns({ x: 1, y: NaN, z: 1 })) === null);

check("a volume is written width x depth x height",
      JSON.stringify(parseBuildVolume("218.5x118 × 220")) === JSON.stringify({ width: 218.5, depth: 118, height: 220 }));
for (const bad of ["", "220", "220x220", "220x220x220x220", "220x220x", "220x220x0", "-1x220x220", "220x220xtall", "220x220x99999"]) {
  check(`${JSON.stringify(bad)} is not a volume`, parseBuildVolume(bad) === null);
}
check("nothing stored is no volume", toBuildVolume([]) === null && toBuildVolume(null) === null);

section("how much a model encloses");

type Tri = number[]; // nine numbers
const shift = (tris: Tri[], x: number, y = 0, z = 0): Tri[] => tris.map((t) => t.map((v, i) => v + [x, y, z][i % 3]!));
/** Every triangle the other way round: the same shape, inside out. */
const flip = (tris: Tri[]): Tri[] => tris.map((t) => [...t.slice(0, 3), ...t.slice(6, 9), ...t.slice(3, 6)]);
const cube = (side: number) => boxTriangles(side, side, side);

function stlOf(tris: Tri[]): Uint8Array {
  const buf = new Uint8Array(84 + tris.length * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, tris.length, true);
  tris.forEach((t, n) => t.forEach((v, i) => view.setFloat32(84 + n * 50 + 12 + i * 4, v, true)));
  return buf;
}
function asciiOf(tris: Tri[]): Uint8Array {
  return new TextEncoder().encode("solid s\n" + tris.map((t) =>
    `facet normal 0 0 0\nouter loop\n${[0, 3, 6].map((i) => `vertex ${t[i]} ${t[i + 1]} ${t[i + 2]}`).join("\n")}\nendloop\nendfacet\n`,
  ).join("") + "endsolid s\n");
}
/** All that is said about an accepted file's volume: a figure, a range or a reason, and never two of them. */
function measured(name: string, bytes: Uint8Array) {
  const volume = ok(inspectModel(name, bytes))?.volume;
  if (!volume) return undefined;
  const { volumeMm3, volumeMinMm3: min, volumeMaxMm3: max, volumeUnknown } = volume;
  const said = [volumeMm3 !== null, min !== null && max !== null, volumeUnknown !== null].filter(Boolean).length;
  if (said !== 1 || (min === null) !== (max === null)) throw new Error(`not one answer: ${JSON.stringify(volume)}`);
  return volume;
}
/** The figure of an accepted file: null when there is not one, undefined for a refusal. */
const volumeOf = (name: string, bytes: Uint8Array) => measured(name, bytes)?.volumeMm3;
const solid = (tris: Tri[]) => volumeOf("shape.stl", stlOf(tris));
const reasonFor = (tris: Tri[]) => measured("shape.stl", stlOf(tris))?.volumeUnknown;
/** Whether the answer is a range, and one with `truth` in it. */
const between = (tris: Tri[], ...truths: number[]) => {
  const { volumeMinMm3: min, volumeMaxMm3: max } = measured("shape.stl", stlOf(tris))!;
  return min !== null && max !== null && min < max && truths.every((truth) => min <= truth && truth <= max);
};
const near = (a: number | null | undefined, b: number, within = 1e-5) => typeof a === "number" && Math.abs(a - b) <= b * within;

const cube20 = solid(cube(20));
check("a 20 mm cube is 8 mL", cube20 === 8000, `${cube20}`);
check("the same cube inside out is still 8 mL", solid(flip(cube(20))) === 8000);
check("a box is width × depth × height", near(solid(boxTriangles(78, 40, 22)), 78 * 40 * 22));
check("an ASCII STL measures the same", volumeOf("a.stl", asciiOf(cube(20))) === 8000);
const pyramid = [[0, 0, 0, 0, 30, 0, 30, 0, 0], [0, 0, 0, 30, 0, 0, 0, 0, 30], [0, 0, 0, 0, 0, 30, 0, 30, 0], [30, 0, 0, 0, 30, 0, 0, 0, 30]];
check("a tetrahedron is a sixth of its cube", near(solid(pyramid), 4500));
check("where it stands does not matter", near(solid(shift(cube(20), 5000, -3000, 100)), 8000));
check("a sliver that has collapsed to a line is passed over", solid([...cube(20), [0, 0, 0, 0, 0, 0, 20, 0, 0]]) === 8000);

check("a cube with one triangle missing is not known", solid(cube(20).slice(1)) === null);
check("nor one with a whole side open", solid(cube(20).slice(2)) === null);
check("nor a flat sheet", solid(cube(20).slice(0, 2)) === null);
check("one triangle wound the wrong way is not known, whichever it is",
      cube(20).every((_, i) => solid(cube(20).map((t, n) => (n === i ? flip([t])[0]! : t))) === null));
check("nor half of them", solid(cube(20).map((t, n) => (n < 6 ? flip([t])[0]! : t))) === null);
check("nor a cube given twice over", reasonFor([...cube(20), ...cube(20)]) === "overlap");
check("nor corners that nearly meet", solid(cube(20).map((t, n) => (n === 0 ? t.map((v) => v + 0.001) : t))) === null);
const nan = cube(20).map((t) => [...t]);
nan[5]![4] = NaN;
check("nor a coordinate that is not a number", reasonFor(nan) === "unreadable");
check("the same in ASCII, where it would shift the rest", volumeOf("a.stl", asciiOf(nan)) === null);
check("and the reason is that it is open", reasonFor(cube(20).slice(1)) === "open" && reasonFor(cube(20).slice(0, 2)) === "open");
check("an open model is still accepted, and still measured",
      ok(inspectModel("open.stl", stlOf(cube(20).slice(1))))?.dims === "20 × 20 × 20 mm");

const beside = [...cube(30), ...shift(cube(20), 40)];
check("parts side by side add up", solid(beside) === 35000, `${solid(beside)}`);
check("an inside-out part among them is added, not taken away", solid([...cube(30), ...shift(flip(cube(20)), 40)]) === 35000);
check("one open part leaves the whole not known", solid([...cube(30), ...shift(cube(20), 40).slice(1)]) === null);
check("two cubes meeting at one corner are two parts", solid([...cube(30), ...shift(flip(cube(20)), 30, 30, 30)]) === 35000);
check("with a triangle missing from one of them, it is open",
      reasonFor([...cube(20), ...shift(cube(20), 20, 20).slice(1)]) === "open");

// An edge used four times, twice each way.
check("two cubes meeting along an edge add up", solid([...cube(20), ...shift(cube(20), 20, 20)]) === 16000,
      `${solid([...cube(20), ...shift(cube(20), 20, 20)])}`);
check("in whatever order their triangles come",
      solid(cube(20).flatMap((t, i) => [t, shift(cube(20), 20, 20)[i]!])) === 16000);
check("and with one of them inside out, where joining them would leave nothing",
      solid([...cube(20), ...shift(flip(cube(20)), 20, 20)]) === 16000);
check("three uses are still a hole or a wall too many", reasonFor([...cube(20), cube(20)[0]!]) === "open");
check("stacked face to face with the faces left in, which triangles go together is not said",
      reasonFor([...cube(20), ...shift(cube(20), 0, 0, 20)]) === "overlap");

// Parts whose boxes overlap. What is true depends on what the file meant, so
// every meaning it could have has to be inside what is said.
const speck = (inside: Tri[]) => [...cube(30), ...inside];
check("a speck inside a part does not cost it its figure, whichever way it is wound",
      near(solid(speck(shift(cube(1), 10, 10, 10))), 27000, 1e-3) && near(solid(speck(shift(flip(cube(1)), 10, 10, 10))), 27000, 1e-3));
// 3375 of 27000.
const cavity = shift(cube(15), 7, 7, 7);
check("a cavity is a range from hollow to solid, whichever way it is wound",
      between([...cube(30), ...cavity], 23700, 26950) && between([...cube(30), ...flip(cavity)], 23700, 26950));
check("never the solid figure alone", solid([...cube(30), ...flip(cavity)]) === null);
check("whichever comes first in the file", between([...cavity, ...cube(30)], 23700, 26950));
// 27000 and 8000 sharing 2000: joined 33000, hollow where they meet 31000.
const crossing = [...cube(30), ...shift(cube(20), 25)];
check("two parts that cross are a range from one answer to the other",
      between(crossing, 32900, 31100) && !between(crossing, 33100) && !between(crossing, 30900), JSON.stringify(measured("x.stl", stlOf(crossing))));
const twin = shift(cube(20), 5000, 0, 0);
check("crossing parts too small to look into on a wide plate still get the bounds of their boxes",
      between([...crossing, ...shift(crossing, 9000, 9000)], 66000, 62000) && solid([...cube(20), ...twin]) === 16000);
// A prism on an outline that turns twice before it closes, so that 20 × 10 of
// it is inside twice. The outline's own area counts that part twice, 1300.
const curl = [[0, 0], [40, 0], [40, 30], [10, 30], [10, 10], [30, 10], [30, 20], [0, 20]] as const;
const curled = curl.flatMap(([x, y], i): Tri[] => {
  const [u, v] = curl[(i + 1) % curl.length]!;
  const sides = [[x, y, 0, u, v, 0, u, v, 10], [x, y, 0, u, v, 10, x, y, 10]];
  return i === 0 || i === curl.length - 1 ? sides : [...sides, [0, 0, 0, u, v, 0, x, y, 0], [0, 0, 10, x, y, 10, u, v, 10]];
});
check("one shell that passes through itself is not counted twice there",
      between(curled, 10950, 9050) && !between(curled, 11050), JSON.stringify(measured("x.stl", stlOf(curled))));
check("a wall too thin to tell from none is too wide a range to be worth saying",
      reasonFor([...cube(30), ...flip(shift(cube(29), 0.5, 0.5, 0.5))]) === "overlap");

const tooMany = new Uint8Array(84 + (MAX_VOLUME_TRIANGLES + 1) * 50);
new DataView(tooMany.buffer).setUint32(80, MAX_VOLUME_TRIANGLES + 1, true);
check("a mesh past the stated size is accepted without one", measured("huge.stl", tooMany)?.volumeUnknown === "too_large");
const crowd = Array.from({ length: MAX_SHELLS + 1 }, (_, i) => shift(pyramid, 40 * i)).flat();
check("so is one of more parts than are compared", reasonFor(crowd) === "too_large");

/** A 3MF of whole meshes, placed by whatever `build` says. */
type Part = { id: number; tris: Tri[]; attrs?: string; extra?: string };
function meshXml({ id, tris, attrs = 'type="model"', extra = "" }: Part): string {
  const seen = new Map<string, number>();
  const index = (v: number[]) => {
    const key = v.join(" ");
    if (!seen.has(key)) seen.set(key, seen.size);
    return seen.get(key)!;
  };
  const faces = tris.map((t) => [0, 3, 6].map((i) => index(t.slice(i, i + 3))));
  return `<object id="${id}" ${attrs}><mesh><vertices>` +
    [...seen.keys()].map((k) => { const [x, y, z] = k.split(" "); return `<vertex x="${x}" y="${y}" z="${z}"/>`; }).join("") +
    `</vertices><triangles>${faces.map((f) => `<triangle v1="${f[0]}" v2="${f[1]}" v3="${f[2]}"/>`).join("")}</triangles>${extra}</mesh></object>`;
}
function threeMfOf(objects: string, build: string, unit = "millimeter", others: Record<string, string> = {}): Uint8Array {
  const text = (s: string) => new TextEncoder().encode(s);
  return zipSync({
    "3D/3dmodel.model": text(`<model unit="${unit}"><resources>${objects}</resources>${build && `<build>${build}</build>`}</model>`),
    ...Object.fromEntries(Object.entries(others).map(([name, xml]) => [name, text(xml)])),
  });
}
const placedAs = (transform: string, tris = cube(20)) =>
  volumeOf("p.3mf", threeMfOf(meshXml({ id: 1, tris }), `<item objectid="1" transform="${transform}"/>`));
const one = `<item objectid="1"/>`;
const cube1 = meshXml({ id: 1, tris: cube(20) });

check("a 3MF cube is 8 mL", volumeOf("c.3mf", threeMfOf(cube1, one)) === 8000);
check("and one with no build section", volumeOf("c.3mf", threeMfOf(cube1, "")) === 8000);
check("an open one is not known", volumeOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20).slice(1) }), one)) === null);
for (const [unit, mm] of [["micron", 0.001], ["centimeter", 10], ["inch", 25.4], ["meter", 1000]] as const) {
  check(`its unit is cubed (${unit})`, near(volumeOf("c.3mf", threeMfOf(cube1, one, unit)), 8000 * mm ** 3));
}
check("a unit the format does not have is not known", measured("c.3mf", threeMfOf(cube1, one, "cubit"))?.volumeUnknown === "unreadable");
check("scaled to twice the size, it is eight times the volume", near(placedAs("2 0 0 0 2 0 0 0 2 5 5 0"), 64000));
check("scaled along one axis, it follows", near(placedAs("1 0 0 0 1 0 0 0 0.5 0 0 0"), 4000));
check("turned and moved, it is unchanged", near(placedAs("0.6 0.8 0 -0.8 0.6 0 0 0 1 100 50 0"), 8000));
check("mirrored, it is unchanged", near(placedAs("-1 0 0 0 1 0 0 0 1 20 0 0"), 8000));
check("flattened to nothing, it is not known", placedAs("1 0 0 0 1 0 0 0 0 0 0 0") === null);
check("a transform that cannot be read is not known", placedAs("2 0 0 0 2 0 0 0 2") === null);
check("one object placed twice counts twice",
      volumeOf("c.3mf", threeMfOf(cube1, `${one}<item objectid="1" transform="1 0 0 0 1 0 0 0 1 50 0 0"/>`)) === 16000);
check("placed twice in one spot, it is not known", measured("c.3mf", threeMfOf(cube1, one + one))?.volumeUnknown === "overlap");
check("several objects add up, an inside-out one among them",
      volumeOf("c.3mf", threeMfOf(cube1 + meshXml({ id: 2, tris: flip(cube(30)) }), `${one}<item objectid="2" transform="1 0 0 0 1 0 0 0 1 50 0 0"/>`)) === 35000);
check("turned parts are kept apart by where they end up",
      near(volumeOf("c.3mf", threeMfOf(cube1, `${one}<item objectid="1" transform="0 1 0 -1 0 0 0 0 1 -1 0 0"/>`)), 16000));
check("an object nobody places is not counted",
      volumeOf("c.3mf", threeMfOf(cube1 + meshXml({ id: 2, tris: cube(30) }), one)) === 8000);
const viaPart = (path: string) => threeMfOf(
  `<object id="1" type="model"><components><component objectid="7" p:path="${path}" transform="2 0 0 0 2 0 0 0 2 0 0 0"/></components></object>`,
  `<item objectid="1" transform="1 0 0 0 1 0 0 0 0.5 0 0 0"/>`, "millimeter",
  { "3D/Objects/a.model": `<model unit="millimeter"><resources>${meshXml({ id: 7, tris: cube(20) })}</resources><build/></model>` });
check("a component in another part has both transforms applied", near(volumeOf("c.3mf", viaPart("/3D/Objects/a.model")), 32000));
check("one that points nowhere is not known", !volumeOf("c.3mf", viaPart("/3D/Objects/b.model")));
check("a triangle naming a vertex that is not there is not known",
      volumeOf("c.3mf", threeMfOf(cube1.replace('v1="0"', 'v1="99"'), one)) === null);
check("nor is a mesh with a vertex left out",
      volumeOf("c.3mf", threeMfOf(cube1.replace('<vertex x="0"', '<vertex x="oops"'), one)) === null);
check("nor a surface, a lattice, or an object kept off the plate",
      volumeOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20), attrs: 'type="surface"' }), one)) === null &&
      volumeOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20), extra: "<b:beamlattice/>" }), one)) === null &&
      volumeOf("c.3mf", threeMfOf(cube1, `<item objectid="1" printable="0"/>`)) === null);

section("edges that do not join two triangles");

/** What is said about an accepted file's edges: "open/shared/flipped", or why they were not counted. */
const edgesOf = (name: string, bytes: Uint8Array) => {
  const { meshOpenEdges: open, meshSharedEdges: shared, meshFlippedEdges: flipped, meshUnchecked: unchecked } = ok(inspectModel(name, bytes))!.edges;
  if ([open, shared, flipped].some((n) => (n === null) !== (unchecked !== null))) return "not one answer";
  return unchecked ?? `${open}/${shared}/${flipped}`;
};
const flaws = (tris: Tri[]) => edgesOf("shape.stl", stlOf(tris));
const says = (name: string, said: string | undefined, wanted: string) => check(name, said === wanted, `${said}, not ${wanted}`);

says("a clean model has none", flaws(cube(20)), "0/0/0");
says("nor has one that is inside out", flaws(flip(cube(20))), "0/0/0");
says("nor parts that cross, or one inside the other", flaws([...crossing, ...shift(cavity, 100)]), "0/0/0");
says("a triangle missing leaves three open edges", flaws(cube(20).slice(1)), "3/0/0");
says("a whole side missing leaves its four", flaws(cube(20).slice(2)), "4/0/0");
says("holes far apart are all counted", flaws([0, 40, 80].flatMap((x) => shift(cube(20), x).slice(2))), "12/0/0");
says("one triangle alone is open all round", flaws(cube(20).slice(0, 1)), "3/0/0");
says("and so is every one that touches nothing", flaws(Array.from({ length: 500 }, (_, i) => shift(cube(20).slice(0, 1), 30 * i)).flat()), "1500/0/0");
says("two cubes meeting along an edge share it", flaws([...cube(20), ...shift(cube(20), 20, 20)]), "0/1/0");
says("a fin on a cube has two open edges and shares the third", flaws([...cube(20), [0, 0, 0, 20, 0, 0, 10, -9, 0]]), "2/1/0");
says("a cube given twice over shares all its edges", flaws([...cube(20), ...cube(20)]), "0/18/0");
says("corners that nearly meet leave both sides open", flaws(cube(20).map((t, n) => (n === 0 ? t.map((v) => v + 0.001) : t))), "6/0/0");
says("a triangle wound the wrong way faces against its three neighbours", flaws(cube(20).map((t, n) => (n === 3 ? flip([t])[0]! : t))), "0/0/3");
says("a sliver that has collapsed to a line is passed over", flaws([...cube(20), [0, 0, 0, 0, 0, 0, 20, 0, 0]]), "0/0/0");
says("an ASCII STL counts the same", edgesOf("a.stl", asciiOf(cube(20).slice(1))), "3/0/0");
says("so does a 3MF", edgesOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20).slice(1) }), one)), "3/0/0");
says("where every part counts, and each time it is placed",
     edgesOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20).slice(1) }) + meshXml({ id: 2, tris: cube(20).slice(2) }),
                                `${one}<item objectid="2"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 50 0 0"/>`)), "10/0/0");
says("a coordinate that is not a number leaves them uncounted", flaws(nan), "unreadable");
says("and so does a 3MF that holds more than its triangles",
     edgesOf("c.3mf", threeMfOf(meshXml({ id: 1, tris: cube(20), extra: "<b:beamlattice/>" }), one)), "unreadable");
says("a mesh past the stated size is not checked, and says so", edgesOf("huge.stl", tooMany), "too_large");
says("one of more parts than are compared is", flaws(crowd), "0/0/0");
check("a flawed model is accepted like any other", why(inspectModel("open.stl", stlOf(cube(20).slice(1)))) === "accepted");
// A wavy sheet of as many triangles as are checked: the most the tables hold.
const wide = 1000;
const sheet = new Uint8Array(84 + MAX_VOLUME_TRIANGLES * 50);
const sheetView = new DataView(sheet.buffer);
sheetView.setUint32(80, MAX_VOLUME_TRIANGLES, true);
for (let t = 0; t < MAX_VOLUME_TRIANGLES; t++) {
  const x = (t >> 1) % wide, y = Math.floor((t >> 1) / wide);
  const at = t % 2 ? [[x, y], [x + 1, y + 1], [x, y + 1]] : [[x, y], [x + 1, y], [x + 1, y + 1]];
  at.forEach(([u, v], c) => [u!, v!, (u! * v!) % 7].forEach((n, i) => sheetView.setFloat32(84 + t * 50 + 12 + c * 12 + i * 4, n, true)));
}
says("one of exactly that size is", edgesOf("sheet.stl", sheet), `${4 * wide}/0/0`);

section("roughly how long resin takes, and what it costs");

const timing = { layerMm: 0.05, layerSeconds: 9, bottomLayers: 5, bottomSeconds: 40, finishMinutes: 30 };
const price = { price: 35, currency: "EUR", extraPercent: 20 };
// 400 layers: 5 × 40 s + 395 × 9 s = 3755 s, and 30 min.
const tall = estimateTime(20, timing);
check("20 mm at 0.05 mm is 400 layers, the first five slower, then the finish",
      tall?.layers === 400 && tall.minutes === 93 && tall.finishMinutes === 30, JSON.stringify(tall));
check("part of a layer is printed as a whole one", estimateTime(20.01, timing)?.layers === 401);
check("a height that divides evenly has no layer too many",
      estimateTime(4.35, timing)?.layers === 87 && estimateTime(0.3, { ...timing, layerMm: 0.1 })?.layers === 3);
check("a print thinner than its bottom layers is all bottom layers",
      estimateTime(0.1, { ...timing, finishMinutes: 0, bottomSeconds: 60 })?.minutes === 2);
check("no height, or none to speak of, is no estimate", estimateTime(null, timing) === null && estimateTime(0, timing) === null);
check("no settings is no estimate", estimateTime(20, null) === null && estimateCost(8000, 1, null) === null);

const cost1 = estimateCost(8000, 1, price);
check("8 mL at 35 a litre, with a fifth more, is 0.336", cost1?.amount === 0.336 && cost1.resinMl === 9.6 && cost1.currency === "EUR",
      JSON.stringify(cost1));
check("three copies cost three times as much", estimateCost(8000, 3, price)?.amount === 1.008);
check("a volume of nothing is no cost, not a cost of nothing", estimateCost(0, 1, price) === null);
check("a very small print does not cost zero either", (estimateCost(0.01, 1, price)?.amount ?? 0) > 0);

const known = { volumeMm3: 8000, volumeMinMm3: null, volumeMaxMm3: null, volumeUnknown: null };
const ticket = { resin: true, status: "Requested", quantity: 4, sizeZ: 20, ...known };
const both = { timing, cost: price };
const four = resinEstimate(ticket, both);
check("four copies cost four times as much and take as long as one", four?.time?.minutes === 93 && four.cost?.amount === 1.344,
      JSON.stringify(four));
check("a material not marked as resin has no estimate", resinEstimate({ ...ticket, resin: false }, both) === null);
check("with nothing more to say about a cost that is known", four?.costRange === null && four.costUnknown === null);
const ranged = resinEstimate({ ...ticket, volumeMm3: null, volumeMinMm3: 8000, volumeMaxMm3: 10000 }, both);
check("a volume that is a range is a cost that is one, and not a figure",
      ranged?.cost === null && ranged.costUnknown === null &&
      ranged.costRange?.min.amount === 1.344 && ranged.costRange.max.amount === 1.68 && ranged.costRange.max.resinMl === 48,
      JSON.stringify(ranged));
const openModel = { ...ticket, volumeMm3: null, volumeUnknown: "open" };
check("an open model has a time, no cost, and the reason",
      JSON.stringify(resinEstimate(openModel, both)) === JSON.stringify({ time: tall, cost: null, costRange: null, costUnknown: "open" }));
check("the reason is said even with no time to show beside it",
      resinEstimate(openModel, { timing: null, cost: price })?.costUnknown === "open");
check("but not where nobody asked for a cost",
      resinEstimate(openModel, { timing, cost: null })?.costUnknown === null);
check("a ticket never measured says that, and so does a reason this version does not know",
      resinEstimate({ ...ticket, volumeMm3: null }, both)?.costUnknown === "not_measured" &&
      resinEstimate({ ...ticket, volumeMm3: null, volumeUnknown: "from_the_future" }, both)?.costUnknown === "not_measured");
check("with one setting there is one figure, with none there is nothing",
      resinEstimate(ticket, { timing: null, cost: price })?.time === null && resinEstimate(ticket, { timing: null, cost: null }) === null);
check("nor is there anything to estimate once it is printed or declined",
      ["Delivery", "Done", "Declined"].every((status) => resinEstimate({ ...ticket, status }, both) === null));

check("both settings survive being written and read",
      JSON.stringify(parseResinTiming(writeResinTiming(timing))) === JSON.stringify(timing) &&
      JSON.stringify(parseResinCost(writeResinCost(price))) === JSON.stringify(price));
check("in any order, with commas or without, the currency in either case",
      JSON.stringify(parseResinCost("currency=eur, extraPercent=20, price=35")) === JSON.stringify({ price: 35, currency: "EUR", extraPercent: 20 }));
for (const bad of ["", "35", "price=35 currency=EUR", "price=0 currency=EUR extraPercent=0", "price=35 currency=QQQ extraPercent=0",
                   "price=35 currency=EUR extraPercent=-1", "price=35 price=1 currency=EUR extraPercent=0", "price=3,5 currency=EUR extraPercent=0",
                   "price=35 currency=EUR extraPercent=0 tax=1", "price=1e9 currency=EUR extraPercent=0"]) {
  check(`${JSON.stringify(bad)} is not a price`, parseResinCost(bad) === null);
}
for (const bad of ["layerMm=0", "layerMm=2", "layerSeconds=0", "bottomLayers=2.5", "bottomSeconds=9999", "finishMinutes=soon"]) {
  const [name] = bad.split("=");
  check(`timing with ${bad} is refused`,
        parseResinTiming(writeResinTiming(timing).replace(new RegExp(`${name}=\\S+`), bad)) === null);
}
check("an empty form is not set, and one half filled in is refused",
      resinText(TIMING_FIELDS, ["", " ", "", "", ""]) === null &&
      parseResinTiming(resinText(TIMING_FIELDS, ["0.05", "9", "", "40", "30"])!) === null &&
      parseResinCost(resinText(COST_FIELDS, ["35", "EUR"])!) === null);

section("a picture of it");

const draw = async (name: string, bytes: Uint8Array, limitMs?: number) => {
  const faces = facesOf(name, bytes);
  return faces && drawPicture(faces, limitMs);
};
/** Which pixels of one of our pictures have something on them, and its box. */
function look(png: Uint8Array | null) {
  if (!png) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunk = (name: string) => {
    for (let at = 8; at < png.length; at += 12 + view.getUint32(at)) {
      if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === name) return png.subarray(at + 8, at + 8 + view.getUint32(at));
    }
    throw new Error(`no ${name} in the picture`);
  };
  const header = chunk("IHDR");
  const size = new DataView(header.buffer, header.byteOffset);
  const width = size.getUint32(0), height = size.getUint32(4);
  const rows = unzlibSync(chunk("IDAT"));
  const drawn = (x: number, y: number) => rows[y * (width + 1) + 1 + x] !== 0;
  let left = width, right = -1, top = height, bottom = -1;
  const across = Array.from({ length: height }, (_, y) => {
    let n = 0;
    for (let x = 0; x < width; x++) {
      if (!drawn(x, y)) continue;
      n++;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    return n;
  });
  return { width, height, drawn, across, left, right, top, bottom, w: right - left + 1, h: bottom - top + 1 };
}
const box = (x: number, y: number, z: number, at = [0, 0, 0]) => shift(boxTriangles(x, y, z), at[0]!, at[1], at[2]);
const picture = async (tris: Tri[]) => look(await draw("p.stl", stlOf(tris)));

const plain = await draw("p.stl", stlOf(cube(20)));
check("a cube is a PNG of the stated size", plain !== null && plain[1] === 0x50 &&
      look(plain)!.width === PICTURE_WIDTH && look(plain)!.height === PICTURE_HEIGHT);
const cubeSeen = look(plain)!;
check("it fills the frame, in the middle of it, and touches no edge",
      cubeSeen.top > 0 && cubeSeen.left > 0 && cubeSeen.h > PICTURE_HEIGHT * 0.8 &&
      Math.abs(cubeSeen.top - (PICTURE_HEIGHT - 1 - cubeSeen.bottom)) <= 2 &&
      Math.abs(cubeSeen.left - (PICTURE_WIDTH - 1 - cubeSeen.right)) <= 2,
      JSON.stringify([cubeSeen.top, cubeSeen.bottom, cubeSeen.left, cubeSeen.right]));

const post = (await picture(box(10, 10, 60)))!;
check("what is tall in Z stands up", post.h > post.w * 2, `${post.w} x ${post.h}`);
const beam = (await picture(box(60, 10, 10)))!;
check("what is long in X lies across", beam.w > beam.h * 1.5, `${beam.w} x ${beam.h}`);
const topHeavy = (await picture([...box(10, 10, 40, [15, 15, 0]), ...box(40, 40, 10, [0, 0, 40])]))!;
check("Z is up, not down", topHeavy.across[topHeavy.top + Math.round(topHeavy.h * 0.3)]! >
      topHeavy.across[topHeavy.bottom - Math.round(topHeavy.h * 0.1)]! * 2);
// A post at one end of a long base, front left: a mirrored picture has it right.
const lopsided = (await picture([...box(60, 20, 5), ...box(8, 8, 40)]))!;
const peak = Array.from({ length: lopsided.width }, (_, x) => x).filter((x) => lopsided.drawn(x, lopsided.top + 20));
check("it is not mirrored", Math.max(...peak) < lopsided.width / 2, `${peak[0]}..${peak.at(-1)}`);
const wall = box(60, 4, 60);
check("what is behind something is hidden by it, in whichever order they come",
      Buffer.compare(Buffer.from((await draw("p.stl", stlOf([...wall, ...box(10, 10, 10, [25, 5, 5])])))!),
                     Buffer.from((await draw("p.stl", stlOf([...box(10, 10, 10, [25, 5, 5]), ...wall])))!)) === 0);

const same = async (name: string, bytes: Uint8Array) => {
  const drawn = await draw(name, bytes);
  return drawn !== null && Buffer.compare(Buffer.from(drawn), Buffer.from(plain!)) === 0;
};
check("an ASCII STL gives the same picture", await same("p.stl", asciiOf(cube(20))));
check("so does a 3MF", await same("p.3mf", threeMfOf(cube1, one)));
check("in inches", await same("p.3mf", threeMfOf(cube1, one, "inch")));
check("placed by a transform", await same("p.3mf", threeMfOf(cube1, '<item objectid="1" transform="2 0 0 0 2 0 0 0 2 7 8 9"/>')));
check("with its mesh in another part of the file", await same("p.3mf", viaPart("/3D/Objects/part.model")));
const lying = look(await draw("p.3mf", threeMfOf(meshXml({ id: 1, tris: box(10, 10, 60) }), '<item objectid="1" transform="0 0 1 0 1 0 -1 0 0 0 0 0"/>')))!;
check("a 3MF laid down by its transform is drawn lying down", lying.w > lying.h * 1.5, `${lying.w} x ${lying.h}`);
check("open or inside out, a model still has one",
      (await picture(cube(20).slice(3))) !== null && await same("p.stl", stlOf(flip(cube(20)))));

const gaps = cube(20).map((t) => [...t]);
gaps[5]![4] = NaN;
check("a corner that is not a number costs its triangle, not the picture", (await picture(gaps)) !== null);
check("nothing with an area is no picture", (await picture([[0, 0, 0, 0, 0, 0, 20, 0, 0]])) === null);
check("nor is a size too large to be a number",
      (await draw("p.3mf", threeMfOf(cube1, '<item objectid="1" transform="1e308 0 0 0 1e308 0 0 0 1e308 0 0 0"/>'))) === null);
check("what is not a model has no faces", facesOf("p.stl", new TextEncoder().encode("hello there")) === null);
check("a 3MF of nothing but references to itself has none",
      facesOf("p.3mf", threeMfOf('<object id="1"><components><component objectid="1"/></components></object>', one)) === null);

// Every one of them covers the whole picture, so each is as slow as can be.
const sheets = stlOf(Array.from({ length: 200_000 }, (_, i) => [0, i * 1e-4, 0, 200, i * 1e-4, 0, 0, i * 1e-4, 200]));
let turns = 0;
const ticking = setInterval(() => turns++, 5);
const began = performance.now();
const endless = await draw("p.stl", sheets, 400);
clearInterval(ticking);
const took = performance.now() - began;
check("a model made to be slow is given up on", endless === null && took < 2000, `${Math.round(took)} ms`);
check("and the server answers others meanwhile", turns >= 5, `${turns} turns`);

section("presentation helpers");

check("byte formatting", formatBytes(2_517_000) === "2.4 MB", formatBytes(2_517_000));
// Reading a file produces no print time — the module must not grow one back by
// accident, since for filament a guessed duration is exactly what the
// handoff's definition of done rules out. Resin's comes from the owner's
// settings, in src/lib/resin.ts.
check("reading a model infers no print time",
      !Object.keys(inspectModel("x.stl", binaryStl(10, 10, 10)) as object).includes("estimate"));
check("filename traversal is stripped",
      safeFilename("../../etc/passwd.stl") === "passwd.stl");
check("unicode filenames survive",
      safeFilename("rapport été (v2).stl") === "rapport été (v2).stl");

console.info(
  `\n${passed} checks passed, ${failures.length} failed` +
    (failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""),
);
process.exitCode = failures.length ? 1 : 0;
