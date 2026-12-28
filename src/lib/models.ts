/**
 * Validation and measurement of uploaded model files.
 *
 * The handoff asks for extension and magic-byte validation, a size cap, and a
 * parse pass that fills in the displayed meta. Everything here runs on the
 * server against the bytes that actually arrived — a filename is a claim, not
 * evidence.
 *
 * The numbers themselves live in `upload-limits.ts`, because the upload form
 * needs the same ones and cannot import this module without dragging `fflate`
 * into the browser bundle.
 */
import { unzipSync } from "fflate";

import {
  ACCEPTED_EXTENSIONS,
  MAX_INFLATED_BYTES,
  MAX_TRIANGLES,
  MAX_UPLOAD_BYTES,
  formatBytes,
} from "@/lib/upload-limits";
import {
  MAX_SHELLS,
  MAX_VOLUME_TRIANGLES,
  edgeColumns,
  enclosedVolume,
  findShells,
  unknownVolume,
  type EdgeFlaws,
  type MeshEdges,
  type MeshUnchecked,
  type Placed,
  type Soup,
  type Volume,
  type VolumeUnknown,
} from "@/lib/mesh-volume";

/** Re-exported so existing callers keep one import to reach for. */
export { ACCEPTED_EXTENSIONS, formatBytes };
export const MAX_BYTES = MAX_UPLOAD_BYTES;

export type ModelFormat = "stl" | "3mf";

export type Rejection =
  | "empty"
  | "too_large"
  | "bad_extension"
  | "not_a_model"
  | "corrupt"
  | "no_geometry";

export const REJECTION_COPY: Record<Rejection, string> = {
  empty: "That file is empty.",
  too_large: `That file is over ${formatBytes(MAX_UPLOAD_BYTES)}.`,
  bad_extension: "Only .stl and .3mf files can be printed here.",
  not_a_model:
    "That does not look like an STL or 3MF inside, whatever it is named.",
  corrupt: "That file is damaged — it could not be read all the way through.",
  no_geometry: "There is no geometry in that file.",
};

export type Measured = {
  format: ModelFormat;
  triangles: number;
  /** Bounding box in millimetres. */
  size: { x: number; y: number; z: number };
  /** "78 × 40 × 22 mm" */
  dims: string;
  /**
   * What the mesh encloses: a figure, a range, or why neither is known. Never
   * a guess — see src/lib/mesh-volume.ts.
   */
  volume: Volume;
  /**
   * Its triangles, for a picture; null when there are too many. Holds on to
   * the file for as long as it is held itself.
   */
  faces: () => Soup[] | null;
  /** How many edges a slicer may trip over, or why they were not counted. */
  edges: MeshEdges;
};

export type Inspection =
  | ({ ok: true } & Measured)
  | { ok: false; reason: Rejection };

// ---------------------------------------------------------------------------
// Sniffing
// ---------------------------------------------------------------------------

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // "PK\x03\x04"

const startsWith = (b: Uint8Array, sig: number[]) =>
  sig.every((byte, i) => b[i] === byte);

/** How long a binary STL of this many triangles is. */
export const binaryStlLength = (triangles: number) => 84 + triangles * 50;

/**
 * A binary STL has no magic number, so it is identified structurally: an
 * 80-byte header, a uint32 triangle count, then exactly 50 bytes per
 * triangle. If the arithmetic lands on the file length, it is a binary STL
 * and nothing else plausibly is.
 *
 * This check has to come first, because binary STLs written by some tools
 * begin with the ASCII word "solid" in their header and would otherwise be
 * mistaken for the text format.
 */
function isBinaryStl(bytes: Uint8Array): boolean {
  if (bytes.length < 84) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (count > MAX_TRIANGLES) return false;
  return bytes.length === binaryStlLength(count);
}

function isAsciiStl(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 2048))
    .trimStart()
    .toLowerCase();
  // Both markers required: "solid" alone is too weak a signal.
  return head.startsWith("solid") && head.includes("facet normal");
}

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot).toLowerCase();
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** What is only looked at once a file has been accepted. */
type Checked = Pick<Measured, "volume" | "edges">;

/**
 * What a parse pass yields. `check` is a function because what it finds is
 * optional and costs memory: it runs only once the file has been accepted, and
 * if it fails nothing is known of either and the upload is unaffected. So are
 * the faces, every triangle where it stands in millimetres, which is what a
 * picture is drawn from.
 */
type Mesh = { box: Box; triangles: number; check: () => Checked; faces: () => Soup[] | null };

/** Neither looked at. A mesh that is not all there is not one to count edges in. */
const unchecked = (why: VolumeUnknown): Checked => ({
  volume: unknownVolume(why),
  edges: edgeColumns(why === "too_large" ? why : "unreadable"),
});

/** One mesh, standing where its coordinates say, in millimetres. */
function checkSoup(soup: Soup): Checked {
  const { shells, edges } = findShells(soup);
  return {
    volume: typeof shells === "string" ? unknownVolume(shells) : enclosedVolume([{ soup, shells }]),
    edges: edgeColumns(edges),
  };
}

type Box = { min: [number, number, number]; max: [number, number, number] };

const emptyBox = (): Box => ({
  min: [Infinity, Infinity, Infinity],
  max: [-Infinity, -Infinity, -Infinity],
});

function expand(box: Box, x: number, y: number, z: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
  const p = [x, y, z] as const;
  for (let i = 0; i < 3; i++) {
    if (p[i]! < box.min[i]!) box.min[i] = p[i]!;
    if (p[i]! > box.max[i]!) box.max[i] = p[i]!;
  }
}

function measureBinaryStl(bytes: Uint8Array): Mesh {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triangles = view.getUint32(80, true);
  const box = emptyBox();
  let offset = 84;
  for (let t = 0; t < triangles; t++) {
    // Skip the 12-byte normal; only the three vertices bound the mesh.
    for (let v = 0; v < 3; v++) {
      const base = offset + 12 + v * 12;
      expand(
        box,
        view.getFloat32(base, true),
        view.getFloat32(base + 4, true),
        view.getFloat32(base + 8, true),
      );
    }
    offset += 50;
  }
  // Read out of the file's own bytes each time, so the volume needs no copy.
  const soup = binaryStlSoup(triangles, () => ({ view, start: 0 }));
  return { box, triangles, check: () => checkSoup(soup), faces: () => [soup] };
}

/**
 * A binary STL's triangles. `holding` gives a view that holds the file from
 * `from` to `to`, and where in the file it starts: the whole of it for an
 * upload, or a part at a time for a file that is on the disk already.
 */
export function binaryStlSoup(
  triangles: number,
  holding: (from: number, to: number) => { view: DataView; start: number },
): Soup {
  return {
    triangles,
    read: (t, out) => {
      const from = binaryStlLength(t);
      const { view, start } = holding(from, from + 50);
      for (let i = 0; i < 9; i++) out[i] = view.getFloat32(from - start + 12 + i * 4, true);
    },
  };
}

const countOf = (text: string, re: RegExp): number => {
  let n = 0;
  while (re.exec(text) !== null) n++;
  return n;
};

function measureAsciiStl(bytes: Uint8Array): Mesh {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const box = emptyBox();
  let vertices = 0;
  const re = /vertex\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    expand(box, parseFloat(m[1]!), parseFloat(m[2]!), parseFloat(m[3]!));
    vertices++;
  }
  const triangles = Math.floor(vertices / 3);

  const soup = (): Soup | VolumeUnknown => {
    if (triangles > MAX_VOLUME_TRIANGLES) return "too_large";
    // Three vertices to every loop, and every one of them a number. A vertex
    // the pattern above passed over ("nan") would shift all that follow it
    // into the wrong triangles.
    if (vertices !== countOf(text, /\bvertex\b/g) || vertices !== 3 * countOf(text, /\bendloop\b/g)) {
      return "unreadable";
    }
    const corners = new Float32Array(vertices * 3);
    let at = 0;
    let v: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((v = re.exec(text)) !== null) {
      for (let i = 1; i <= 3; i++) corners[at++] = parseFloat(v[i]!);
    }
    return {
      triangles,
      read: (t, out) => {
        for (let i = 0; i < 9; i++) out[i] = corners[t * 9 + i]!;
      },
    };
  };
  const check = () => {
    const mesh = soup();
    return typeof mesh === "string" ? unchecked(mesh) : checkSoup(mesh);
  };
  const faces = () => {
    const mesh = soup();
    return typeof mesh === "string" ? null : [mesh];
  };
  return { box, triangles, check, faces };
}

/** 3MF declares its unit on the <model> element; everything becomes mm. */
const UNIT_TO_MM: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

// --- 3MF geometry, honouring the transform tree ------------------------------
//
// A 3MF's real size is not the raw union of its vertices. Objects carry their
// coordinates in a local space and are placed by a transform on the `<build>`
// `<item>` (and, in the production extension, by a transform on each
// `<component>`). Cura is the case that makes this non-optional: it stores the
// mesh in a scaled-down space and puts the true size in the item matrix, so
// reading the raw vertices reports a box of a fraction of a millimetre — a
// model that measured "0 × 0 × 0 mm". Applying the transforms is what turns
// that back into the real dimensions.
//
// Matrices are row-major 4×4 in the row-vector convention (a point is p·M, so
// translation lives in the last row) — the same convention the 3MF `transform`
// attribute uses.

type Mat = number[]; // length 16
const IDENTITY_MAT: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** A 3MF `transform="m00 m01 m02 m10 … m30 m31 m32"` (12 values) → 4×4. */
function parseTransform(s: string | undefined): Mat {
  if (!s) return IDENTITY_MAT;
  const n = s.trim().split(/\s+/).map(Number);
  if (n.length !== 12 || n.some((v) => !Number.isFinite(v))) return IDENTITY_MAT;
  const [a, b, c, d, e, f, g, h, i, j, k, l] = n as number[];
  return [a!, b!, c!, 0, d!, e!, f!, 0, g!, h!, i!, 0, j!, k!, l!, 1];
}

/** Whether `parseTransform` read what was written, rather than falling back. */
const isTransform = (s: string | undefined): boolean =>
  s === undefined || (s.trim().split(/\s+/).length === 12 && s.trim().split(/\s+/).every((v) => Number.isFinite(Number(v))));

/** Child-then-parent for row vectors: the point p·A·B, i.e. standard A·B. */
function matMul(a: Mat, b: Mat): Mat {
  const out = new Array(16).fill(0) as Mat;
  for (let r = 0; r < 4; r++) {
    for (let col = 0; col < 4; col++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[r * 4 + k]! * b[k * 4 + col]!;
      out[r * 4 + col] = sum;
    }
  }
  return out;
}

type Obj3mf = {
  /** Flat x,y,z triples in the part's local space. */
  verts: number[];
  /** Three vertex numbers a triangle. */
  tris: Int32Array;
  components: { objectid: string; path: string | null; tf: Mat }[];
};

type Part3mf = {
  /** Multiply a local coordinate by this to reach millimetres. */
  unitScale: number;
  objects: Map<string, Obj3mf>;
  buildItems: { objectid: string; tf: Mat }[];
  /**
   * False when something here was skipped, defaulted or is not a plain mesh.
   * Good enough for a box and for accepting the file; not for a volume.
   */
  exact: boolean;
};

/**
 * Geometry from the 3MF extensions that a mesh's triangles do not account
 * for: struts, shapes cut out of or merged with others, carved surfaces.
 */
const BEYOND_THE_MESH = /<(?:[\w-]+:)?(?:beamlattice|booleanshape|levelset|displacementmesh)\b/i;

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag)?.[1];

/** Zip member names have no leading slash; a 3MF `p:path` usually does. */
const normalizePart = (p: string): string => p.replace(/^\/+/, "").toLowerCase();

function parsePart(xml: string, withTriangles: boolean): Part3mf {
  const unit = /<model[^>]*\bunit\s*=\s*"([^"]+)"/i.exec(xml)?.[1]?.toLowerCase();
  const unitScale = UNIT_TO_MM[unit ?? "millimeter"] ?? 1;
  let exact = Object.hasOwn(UNIT_TO_MM, unit ?? "millimeter") && !BEYOND_THE_MESH.test(xml);

  const objects = new Map<string, Obj3mf>();
  // Objects do not nest, so a non-greedy body match is safe. Self-closing
  // objects carry no geometry and are simply skipped.
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/gi;
  let om: RegExpExecArray | null;
  while ((om = objRe.exec(xml)) !== null) {
    const id = attr(om[1]!, "id");
    if (id === undefined) continue;
    const body = om[2]!;
    // "support", "surface" and "other" are not printed as the solid they
    // enclose. `solidsupport` is.
    const type = attr(om[1]!, "type")?.toLowerCase() ?? "model";
    if (type !== "model" && type !== "solidsupport") exact = false;

    const verts: number[] = [];
    const vertexTag = /<vertex\b[^>]*\/?>/g;
    let vt: RegExpExecArray | null;
    while ((vt = vertexTag.exec(body)) !== null) {
      const s = vt[0];
      // Attribute order is not fixed by the spec, so match each separately.
      const x = /\bx\s*=\s*"(-?[\d.eE+-]+)"/.exec(s)?.[1];
      const y = /\by\s*=\s*"(-?[\d.eE+-]+)"/.exec(s)?.[1];
      const z = /\bz\s*=\s*"(-?[\d.eE+-]+)"/.exec(s)?.[1];
      if (x === undefined || y === undefined || z === undefined) {
        // Triangles count vertices, so one left out renumbers the rest.
        exact = false;
        continue;
      }
      verts.push(parseFloat(x), parseFloat(y), parseFloat(z));
    }

    // Counted first, so that they go straight into an array of the right size.
    const wanted = withTriangles ? countOf(body, /<triangle\b/g) : 0;
    const tris = new Int32Array(wanted * 3);
    if (wanted > 0) {
      const triangleTag = /<triangle\b[^>]*\/?>/g;
      let at = 0;
      let tt: RegExpExecArray | null;
      while ((tt = triangleTag.exec(body)) !== null) {
        for (const name of [/\bv1\s*=\s*"(\d+)"/, /\bv2\s*=\s*"(\d+)"/, /\bv3\s*=\s*"(\d+)"/]) {
          const index = Number(name.exec(tt[0])?.[1] ?? NaN);
          if (!(index * 3 < verts.length)) exact = false;
          else tris[at] = index;
          at++;
        }
      }
    }

    const components: Obj3mf["components"] = [];
    const compTag = /<component\b[^>]*\/?>/g;
    let ct: RegExpExecArray | null;
    while ((ct = compTag.exec(body)) !== null) {
      const objectid = attr(ct[0], "objectid");
      if (objectid === undefined) continue;
      // The path attribute is namespaced (`p:path`); match it prefix-agnostically.
      const path = /\b[\w]*:?path\s*=\s*"([^"]+)"/i.exec(ct[0])?.[1] ?? null;
      const transform = attr(ct[0], "transform");
      if (!isTransform(transform)) exact = false;
      components.push({ objectid, path, tf: parseTransform(transform) });
    }

    if (objects.has(id)) exact = false;
    objects.set(id, { verts, tris, components });
  }

  const buildItems: Part3mf["buildItems"] = [];
  const buildBlock = /<build\b[^>]*>([\s\S]*?)<\/build>/i.exec(xml)?.[1] ?? "";
  const itemTag = /<item\b[^>]*\/?>/g;
  let it: RegExpExecArray | null;
  while ((it = itemTag.exec(buildBlock)) !== null) {
    const objectid = attr(it[0], "objectid");
    if (objectid === undefined) continue;
    const transform = attr(it[0], "transform");
    // `printable="0"` is how PrusaSlicer leaves an object off the plate.
    if (!isTransform(transform) || attr(it[0], "printable") === "0") exact = false;
    buildItems.push({ objectid, tf: parseTransform(transform) });
  }

  return { unitScale, objects, buildItems, exact };
}

function measure3mf(bytes: Uint8Array): Mesh | null {
  let files: Record<string, Uint8Array>;
  try {
    let inflated = 0;
    files = unzipSync(bytes, {
      filter: (file) => {
        // EVERY model part, not only `3dmodel.model`. The 3MF production
        // extension (Bambu, OrcaSlicer multi-object plates, several CAD
        // exporters) puts each object's geometry in its own
        // `3D/Objects/*.model` and leaves the root part merely referencing
        // them — so reading the root alone finds no geometry and the whole
        // file was being refused. Some exporters also name the root part
        // something other than `3dmodel.model`. Reading any `*.model` covers
        // both. Nothing is ever written from these names (storage keys are
        // generated), so an odd or traversal-shaped member name is harmless.
        if (!/\.model$/i.test(file.name)) return false;
        inflated += file.originalSize ?? 0;
        if (inflated > MAX_INFLATED_BYTES) {
          throw new Error("archive inflates to an implausible size");
        }
        return true;
      },
    });
  } catch {
    return null;
  }

  const parts = new Map<string, Part3mf>();
  let triangles = 0;
  for (const name of Object.keys(files)) {
    if (!/\.model$/i.test(name)) continue;
    const xml = new TextDecoder("utf-8", { fatal: false }).decode(files[name]!);
    triangles += countOf(xml, /<triangle\b/g);
    parts.set(name.toLowerCase(), parsePart(xml, triangles <= MAX_VOLUME_TRIANGLES));
  }
  if (parts.size === 0) return null;

  const box = emptyBox();
  let placed = 0;

  // Every mesh the walk places, for the volume; or, once it is known that there
  // will not be one, why. Bounded: components can place one mesh many times.
  let meshes: { obj: Obj3mf; matrix: Mat; scale: number }[] | VolumeUnknown = [];
  let meshTriangles = 0;
  const units = new Set([...parts.values()].map((part) => part.unitScale));
  if (triangles > MAX_VOLUME_TRIANGLES) meshes = "too_large";
  else if (units.size > 1 || [...parts.values()].some((part) => !part.exact)) meshes = "unreadable";

  // And for the picture, which can do with less: it shows what is there, so an
  // open or a skipped mesh is no reason to have none.
  let seen: { obj: Obj3mf; matrix: Mat; scale: number }[] | null = triangles > MAX_VOLUME_TRIANGLES ? null : [];
  let seenTriangles = 0;
  const show = (obj: Obj3mf, matrix: Mat, scale: number) => {
    if (!seen || obj.tris.length === 0) return;
    seenTriangles += obj.tris.length / 3;
    if (seenTriangles > MAX_TRIANGLES || seen.length >= MAX_SHELLS) seen = null;
    else seen.push({ obj, matrix, scale });
  };

  // Walk from each build item down through components, composing transforms and
  // expanding the box with every mesh vertex in its final placed position. A
  // visited set (keyed by part+object at a given depth) plus a depth cap guards
  // against a malformed file whose components reference each other in a cycle.
  const walk = (partKey: string, objectId: string, m: Mat, depth: number) => {
    const part = depth > 50 ? undefined : parts.get(partKey);
    const obj = part?.objects.get(objectId);
    if (!part || !obj) {
      meshes = "unreadable"; // something is meant to be here that was not measured
      return;
    }

    const s = part.unitScale;
    for (let i = 0; i + 2 < obj.verts.length; i += 3) {
      const x = obj.verts[i]!, y = obj.verts[i + 1]!, z = obj.verts[i + 2]!;
      expand(
        box,
        (x * m[0]! + y * m[4]! + z * m[8]! + m[12]!) * s,
        (x * m[1]! + y * m[5]! + z * m[9]! + m[13]!) * s,
        (x * m[2]! + y * m[6]! + z * m[10]! + m[14]!) * s,
      );
      placed++;
    }
    if (typeof meshes !== "string" && obj.verts.length + obj.tris.length > 0) {
      meshTriangles += obj.tris.length / 3;
      if (obj.tris.length === 0) meshes = "open";
      else if (meshTriangles > MAX_VOLUME_TRIANGLES || meshes.length >= MAX_SHELLS) meshes = "too_large";
      else meshes.push({ obj, matrix: m, scale: s });
    }
    show(obj, m, s);
    for (const c of obj.components) {
      const childKey = c.path ? normalizePart(c.path) : partKey;
      walk(childKey, c.objectid, matMul(c.tf, m), depth + 1);
    }
  };

  // The root part is the one that carries the build. Fall back to any part with
  // items, then — for a file that omits <build> entirely — to placing every
  // object at identity so such a file is still measured rather than refused.
  const roots = [...parts].filter(([, p]) => p.buildItems.length > 0);
  if (roots.length > 0) {
    for (const [key, part] of roots) {
      for (const item of part.buildItems) walk(key, item.objectid, item.tf, 0);
    }
  } else {
    for (const [key, part] of parts) {
      for (const id of part.objects.keys()) walk(key, id, IDENTITY_MAT, 0);
    }
  }

  // Last resort: if the transform walk placed nothing (an object graph we could
  // not resolve — an unusual production layout, say), fall back to the raw
  // union of every vertex so a printable file is still accepted, only with a
  // looser box. Acceptance must never regress on account of the maths above.
  if (placed === 0) {
    meshes = "unreadable";
    for (const part of parts.values()) {
      for (const obj of part.objects.values()) {
        for (let i = 0; i + 2 < obj.verts.length; i += 3) {
          expand(box, obj.verts[i]! * part.unitScale, obj.verts[i + 1]! * part.unitScale, obj.verts[i + 2]! * part.unitScale);
          placed++;
        }
        show(obj, IDENTITY_MAT, part.unitScale);
      }
    }
  }

  const check = () => {
    if (typeof meshes === "string") return unchecked(meshes);
    const checked = new Map<Obj3mf, { soup: Soup; found: ReturnType<typeof findShells> }>();
    // The first mesh with something wrong settles the volume. The edges are
    // counted in all of them, as often as each is placed.
    const all: Placed[] = [];
    let unknown: VolumeUnknown | null = null;
    let edges: EdgeFlaws | MeshUnchecked = { open: 0, shared: 0, flipped: 0 };
    for (const { obj, matrix, scale } of meshes) {
      let mesh = checked.get(obj);
      if (!mesh) {
        const { verts, tris } = obj;
        const soup: Soup = {
          triangles: tris.length / 3,
          read: (t, out) => {
            for (let c = 0; c < 3; c++) {
              const at = tris[t * 3 + c]! * 3;
              out[c * 3] = verts[at]!;
              out[c * 3 + 1] = verts[at + 1]!;
              out[c * 3 + 2] = verts[at + 2]!;
            }
          },
        };
        checked.set(obj, (mesh = { soup, found: findShells(soup) }));
      }
      const { soup, found } = mesh;
      if (typeof found.shells === "string") unknown ??= found.shells;
      else if (!unknown) all.push({ soup, shells: found.shells, matrix, scale });
      if (typeof found.edges === "string") edges = found.edges;
      else if (typeof edges !== "string") {
        edges = {
          open: edges.open + found.edges.open,
          shared: edges.shared + found.edges.shared,
          flipped: edges.flipped + found.edges.flipped,
        };
      }
    }
    return { volume: unknown ? unknownVolume(unknown) : enclosedVolume(all), edges: edgeColumns(edges) };
  };
  const faces = () =>
    seen &&
    seen.map(({ obj: { verts, tris }, matrix: m, scale }): Soup => ({
      triangles: tris.length / 3,
      read: (t, out) => {
        for (let c = 0; c < 3; c++) {
          const at = tris[t * 3 + c]! * 3;
          const x = verts[at]!, y = verts[at + 1]!, z = verts[at + 2]!;
          for (let axis = 0; axis < 3; axis++) {
            out[c * 3 + axis] = (x * m[axis]! + y * m[4 + axis]! + z * m[8 + axis]! + m[12 + axis]!) * scale;
          }
        }
      },
    }));
  return placed > 0 ? { box, triangles, check, faces } : null;
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

/*
 * There is deliberately no print-time estimate here, for filament.
 *
 * A figure derived from the bounding box is a guess dressed as a measurement:
 * it cannot know infill, layer height, wall count or the printer's speeds,
 * and it is worst on exactly the models people care about — hollow parts and
 * lattices. The handoff's definition of done says nothing should claim to
 * know what the printer is doing, and a number someone might plan their
 * afternoon around is the kind of claim it is warning about.
 *
 * So the app shows only what it actually measured: dimensions and file size.
 *
 * To add a real one, shell out to `prusa-slicer --export-gcode` after upload
 * (in a background job — slicing takes seconds) and read
 * `; estimated printing time` out of the G-code. That number is worth
 * showing; this one was not.
 *
 * Resin is the exception, and is not worked out here: a masked resin printer
 * cures a layer at a time whatever is in it, so height and the owner's own
 * settings are enough. See src/lib/resin.ts.
 */

const round = (n: number) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Read a file whose extension, size and content all agree, or say why not. */
function readMesh(filename: string, bytes: Uint8Array): { ok: true; format: ModelFormat; mesh: Mesh } | { ok: false; reason: Rejection } {
  if (bytes.length === 0) return { ok: false, reason: "empty" };
  if (bytes.length > MAX_BYTES) return { ok: false, reason: "too_large" };

  const ext = extensionOf(filename);
  if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, reason: "bad_extension" };
  }

  let format: ModelFormat;
  let measured: Mesh | null;

  try {
    if (isBinaryStl(bytes)) {
      format = "stl";
      measured = measureBinaryStl(bytes);
    } else if (isAsciiStl(bytes)) {
      format = "stl";
      measured = measureAsciiStl(bytes);
    } else if (startsWith(bytes, ZIP_MAGIC)) {
      format = "3mf";
      measured = measure3mf(bytes);
      if (!measured) return { ok: false, reason: "not_a_model" };
    } else {
      return { ok: false, reason: "not_a_model" };
    }
  } catch {
    return { ok: false, reason: "corrupt" };
  }

  // The name has to agree with the bytes: a .3mf that is really an STL is a
  // sign something is wrong, even if both are printable.
  if ((ext === ".stl") !== (format === "stl")) {
    return { ok: false, reason: "not_a_model" };
  }

  if (!measured || measured.triangles === 0) {
    return { ok: false, reason: "no_geometry" };
  }
  if (!Number.isFinite(measured.box.min[0])) {
    return { ok: false, reason: "no_geometry" };
  }

  return { ok: true, format, mesh: measured };
}

/**
 * A model's triangles, for a picture of it. Null when it is not a model, or is
 * too large for that. It reads the whole file again, so it wants the same care
 * as an upload; whoever has just inspected one has them in `faces`.
 */
export function facesOf(filename: string, bytes: Uint8Array): Soup[] | null {
  const read = readMesh(filename, bytes);
  return read.ok ? read.mesh.faces() : null;
}

/**
 * Inspect an uploaded file. Extension, size and content must all agree before
 * anything is stored.
 */
export function inspectModel(filename: string, bytes: Uint8Array): Inspection {
  const read = readMesh(filename, bytes);
  if (!read.ok) return read;
  const { format, mesh: measured } = read;

  const size = {
    x: round(measured.box.max[0]! - measured.box.min[0]!),
    y: round(measured.box.max[1]! - measured.box.min[1]!),
    z: round(measured.box.max[2]! - measured.box.min[2]!),
  };

  let checked: Checked;
  try {
    checked = measured.check();
  } catch (error) {
    // Out of memory for the tables, most likely. The file is still good.
    console.error("[models] the mesh could not be checked", error);
    checked = unchecked("too_large");
  }

  return {
    ok: true,
    faces: measured.faces,
    ...checked,
    format,
    triangles: measured.triangles,
    size,
    dims: `${Math.round(size.x)} × ${Math.round(size.y)} × ${Math.round(size.z)} mm`,
  };
}

/**
 * A filename safe to store and echo back. The original never builds a storage
 * path — see `storageKeyFor` in storage.ts — but it is shown in the UI, so
 * strip anything path-like or controlish first.
 */
export function safeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "model";
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    // Control characters, plus the set that is path-significant or
    // reserved on Windows. Spaces, unicode and digits are kept, so a
    // person's filename still looks like their filename.
    .replace(/[\u0000-\u001f\u007f<>:"|?*\\/]/g, "")
    .trim();
  return (cleaned || "model").slice(0, 120);
}
