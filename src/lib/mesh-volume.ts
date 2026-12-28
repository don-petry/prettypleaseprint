/**
 * How much material a mesh encloses: a figure, a range, or the reason there is
 * neither.
 *
 * Pure: no database, no file format. `src/lib/models.ts` reads the file and
 * hands over triangles; the suites hold this to shapes whose volume is known.
 *
 * Adding up the signed volume of every triangle gives a number for any mesh at
 * all, right or wrong, so the work here is knowing when not to give one:
 *
 *   1. **Closed, and wound one way.** Along every edge the triangles must run
 *      as often one way as the other. A hole leaves an edge used once; a
 *      flipped triangle uses one twice in the same direction. Both are "open".
 *   2. **Each shell on its own.** Triangles joined by edges that two of them
 *      share make a shell. A shell that is closed and consistent but inside
 *      out has the right volume with the wrong sign, so its size is taken. Two
 *      shells cannot be added up with their signs, because one inside-out part
 *      among several would quietly be subtracted. For the same reason an edge
 *      used four times or more joins nothing: which triangles go together
 *      there is not said, and joining a part to an inside-out neighbour would
 *      subtract it. It is accepted when every shell is closed along it without
 *      the others.
 *   3. **What is inside twice is in doubt.** Where two shells share space, one
 *      may be a cavity in the other or run through it, and programs that slice
 *      do not agree on what two solids in one place mean. So that space is
 *      measured, and counted once for the most the model can be and not at all
 *      for the least. The same goes for one shell that passes through itself.
 *      Close together, the two ends are one figure; further apart, a range; too
 *      far apart, nothing useful.
 *
 * How much is inside twice is sampled, by looking down through the mesh in a
 * grid of columns. The same columns measure the whole model as well, whose
 * volume is known exactly by then, and are only believed when they agree with
 * it. When they do not (small parts far apart on a large plate slip between
 * them) the boxes around the shells give a cruder least, one that is certain.
 * That is also when a shell that passes through itself is not caught.
 */

/**
 * Why there is neither a figure nor a range. Stored on the ticket, so a name
 * here is there to stay.
 *
 *   open        a hole, or triangles that do not agree which side is out
 *   overlap     parts that overlap, or share faces, so much that the least and
 *               the most are of no use to anybody
 *   too_large   more triangles or parts than are checked
 *   unreadable  something in the file that is not a plain closed mesh, or a
 *               coordinate that is not a number
 */
export const VOLUME_UNKNOWN = ["open", "overlap", "too_large", "unreadable"] as const;
export type VolumeUnknown = (typeof VOLUME_UNKNOWN)[number];

/**
 * The answer, as the columns a ticket keeps it in. In cubic millimetres, and
 * exactly one of three: `volumeMm3`; both ends of a range; or the reason.
 */
export type Volume = {
  volumeMm3: number | null;
  volumeMinMm3: number | null;
  volumeMaxMm3: number | null;
  volumeUnknown: VolumeUnknown | null;
};

const NOTHING = { volumeMm3: null, volumeMinMm3: null, volumeMaxMm3: null, volumeUnknown: null };
export const unknownVolume = (volumeUnknown: VolumeUnknown): Volume => ({ ...NOTHING, volumeUnknown });

/**
 * Edges that do not join two triangles the way a closed surface does, which is
 * what a slicer may trip over. The owner is told; nothing is refused for it.
 *
 *   open      one triangle uses it: the rim of a hole
 *   shared    more than two do: a wall inside, or parts that touch along it
 *   flipped   two do and they face opposite ways, so in and out swap there
 */
export type EdgeFlaws = { open: number; shared: number; flipped: number };

/** Why they were not counted. Stored, as `VOLUME_UNKNOWN` is. */
export const MESH_UNCHECKED = ["too_large", "unreadable"] as const satisfies readonly VolumeUnknown[];
export type MeshUnchecked = (typeof MESH_UNCHECKED)[number];

/** The same as the columns a ticket or a library entry keeps: all three counts, or the reason. */
export type MeshEdges = {
  meshOpenEdges: number | null;
  meshSharedEdges: number | null;
  meshFlippedEdges: number | null;
  meshUnchecked: MeshUnchecked | null;
};

export const edgeColumns = (edges: EdgeFlaws | MeshUnchecked): MeshEdges =>
  typeof edges === "string"
    ? { meshOpenEdges: null, meshSharedEdges: null, meshFlippedEdges: null, meshUnchecked: edges }
    : { meshOpenEdges: edges.open, meshSharedEdges: edges.shared, meshFlippedEdges: edges.flipped, meshUnchecked: null };

/**
 * When the least and the most differ by no more than this part of the most,
 * the middle is given as the figure. The truth is then at most 2.6% away,
 * well inside what anybody's allowance for supports and waste is worth.
 */
export const ONE_FIGURE = 0.05;

/** A range whose least is under this part of its most says next to nothing. */
export const WIDEST_RANGE = 0.5;

/** Triangles as they come: `read` fills nine numbers, three corners of x, y, z. */
export type Soup = { triangles: number; read: (triangle: number, out: Float64Array) => void };

/**
 * Past this a mesh is not checked: its volume is unknown and its edges are not
 * counted.
 *
 * The check needs a table of edges and one of vertices, about 55 bytes a
 * triangle: 110 MB here, for as long as the check runs, beside the file that
 * is already in memory. A binary STL of this size is itself 100 MB. At
 * `MAX_TRIANGLES` it would be 440 MB, twice over with two uploads in flight,
 * for the sake of an optional figure. A smaller mesh is given roomier tables,
 * so that all its edges can be counted when hardly any are shared, but never
 * more than one of this size.
 */
export const MAX_VOLUME_TRIANGLES = 2_000_000;

/** The boxes of shells are compared in pairs, so their number is bounded too. */
export const MAX_SHELLS = 2_000;

/**
 * How often edges that more than two triangles share may be used, all told.
 * They are kept on a list beside the tables. A real file has a few dozen.
 */
const MAX_SHARED_USES = 100_000;

/** Columns the mesh is looked down through, along each side of its box. */
const GRID = 256;

/**
 * What the columns may cost: how often a surface may cross one, which is 16
 * bytes each and so 32 MB, and how many may be tried. A real mesh of a million
 * triangles crosses them some 300 000 times. Past either the boxes have to do.
 */
const MAX_CROSSINGS = 2_000_000;
const MAX_TRIED = 60_000_000;

/** How far the columns may be out on the whole model and still be believed. */
const COLUMNS_AGREE = 0.01;

/** Row-major 4×4 in the row-vector convention, as in models.ts. */
type Matrix = readonly number[];
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export type Shells = {
  /** Which shell each triangle belongs to; -1 for one with no area to speak of. */
  of: Int32Array;
  /** Signed, in the mesh's own units. */
  volumes: Float64Array;
};

const tableSize = (atLeast: number) => 2 ** Math.ceil(Math.log2(Math.max(16, atLeast)));

/** Spread bits; the final mix of MurmurHash3. */
function mix(h: number): number {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return h ^ (h >>> 16);
}

/** An edge's state once more than two triangles use it. */
const SHARED = -2;
/** Once two do, both the same way. */
const FLIPPED = -4;
/** And on the second time through, one that two share, before either has come. */
const SEEN = -3;

/**
 * Split a mesh into shells, or say why it cannot be; and count its flawed
 * edges, which goes on to the end when the shells are already out of the
 * question.
 *
 * Corners are the same vertex when their coordinates are equal as 32-bit
 * floats, which is what an STL stores. There is no tolerance: corners that
 * nearly meet leave a gap, and guessing which gaps were meant is a repair
 * tool's job.
 */
export function findShells(soup: Soup): { shells: Shells | VolumeUnknown; edges: EdgeFlaws | MeshUnchecked } {
  const n = soup.triangles;
  if (n > MAX_VOLUME_TRIANGLES) return { shells: "too_large", edges: "too_large" };

  // In a closed mesh every vertex has at least three triangles around it, so
  // there are never more vertices than triangles, nor more edges than 1.5×.
  // Running past either means it is not closed. Triangles that touch nothing
  // have three of each. There is room for that up to a third of the largest
  // mesh; nearer to it, one that far gone fills the tables and is not counted.
  const slots = tableSize(Math.min(n * 4, MAX_VOLUME_TRIANGLES * 2));
  const maxVertices = Math.min(n * 3, MAX_VOLUME_TRIANGLES);
  const maxEdges = Math.min(n * 3, Math.floor(slots * 0.94));
  const vertexTable = new Int32Array(slots); // vertex + 1; 0 is empty
  const coords = new Float32Array(maxVertices * 3);
  const bits = new Uint32Array(coords.buffer);
  const edgeLow = new Int32Array(slots);
  const edgeHigh = new Int32Array(slots);
  // 0 empty; (triangle + 1) × 2 + direction while waiting for its other side;
  // -1 once it has it; FLIPPED when both run the same way; SHARED when there
  // are more.
  const edgeState = new Int32Array(slots);
  const parent = new Int32Array(n);

  // A file can be built so that everything lands in one place in a table and
  // each step walks all of it. A real mesh needs a few steps per triangle.
  let steps = 400 * n + 10_000;

  const one = new Float32Array(3);
  const oneBits = new Uint32Array(one.buffer);
  /** Why there will be no shells, from the first thing found to be wrong. */
  let unknown: VolumeUnknown | null = n < 4 ? "open" : null;
  let vertices = 0;
  /** The number of the vertex in `one`, or -1 when there are too many. */
  const vertex = (): number => {
    const a = oneBits[0]!, b = oneBits[1]!, c = oneBits[2]!;
    let slot = mix(a ^ mix(b ^ mix(c ^ 0x9e3779b9))) & (slots - 1);
    for (;;) {
      if (--steps < 0) return -1;
      const found = vertexTable[slot]!;
      if (found === 0) {
        if (vertices === n) unknown ??= "open";
        if (vertices === maxVertices) return -1;
        bits.set(oneBits, vertices * 3);
        vertexTable[slot] = ++vertices;
        return vertices - 1;
      }
      const at = (found - 1) * 3;
      if (bits[at] === a && bits[at + 1] === b && bits[at + 2] === c) return found - 1;
      slot = (slot + 1) & (slots - 1);
    }
  };

  const find = (t: number): number => {
    while (parent[t] !== t) {
      parent[t] = parent[parent[t]!]!;
      t = parent[t]!;
    }
    return t;
  };

  let edges = 0;
  let waiting = 0;
  let shared = 0;
  let flipped = 0;
  /** Every use of a shared edge, on the second time through: which, by what, which way. */
  const uses: { edge: number; triangle: number; way: 1 | -1 }[] = [];
  let again = false;
  /** Record one side of an edge, or say why there is no going on. */
  const side = (from: number, to: number, triangle: number): MeshUnchecked | null => {
    const low = from < to ? from : to;
    const high = from < to ? to : from;
    const direction = from < to ? 0 : 1;
    let slot = mix(low ^ mix(high ^ 0x9e3779b9)) & (slots - 1);
    for (;;) {
      if (--steps < 0) return "too_large";
      const state = edgeState[slot]!;
      if (state === 0) {
        if (edges === maxEdges) return "too_large";
        if (++edges > n * 1.5) unknown ??= "open";
        edgeLow[slot] = low;
        edgeHigh[slot] = high;
        edgeState[slot] = (triangle + 1) * 2 + direction;
        waiting++;
        return null;
      }
      if (edgeLow[slot] === low && edgeHigh[slot] === high) {
        if (state === SHARED || state === FLIPPED) {
          if (!again && state === FLIPPED) {
            flipped--;
            shared++;
            edgeState[slot] = SHARED;
          }
          if (again) {
            if (uses.length === MAX_SHARED_USES) return "too_large";
            uses.push({ edge: slot, triangle, way: direction ? -1 : 1 });
          }
        } else if (state === SEEN) {
          edgeState[slot] = (triangle + 1) * 2 + direction;
        } else if (state === -1 || (state & 1) === direction) {
          if (state === -1) {
            shared++;
            edgeState[slot] = SHARED;
          } else {
            waiting--;
            flipped++;
            edgeState[slot] = FLIPPED;
          }
        } else {
          const a = find((state >> 1) - 1);
          const b = find(triangle);
          if (a !== b) parent[a] = b;
          edgeState[slot] = -1;
          if (!again) waiting--;
        }
        return null;
      }
      slot = (slot + 1) & (slots - 1);
    }
  };

  const p = new Float64Array(9);
  const corner = [0, 0, 0];
  const walk = (): MeshUnchecked | null => {
    for (let t = 0; t < n; t++) {
      soup.read(t, p);
      for (let c = 0; c < 3; c++) {
        for (let axis = 0; axis < 3; axis++) {
          // `+ 0` makes -0 and 0 the same bits.
          one[axis] = p[c * 3 + axis]! + 0;
          if (!Number.isFinite(one[axis])) return "unreadable";
        }
        const id = vertex();
        if (id < 0) return "too_large";
        corner[c] = id;
      }
      const [a, b, c] = corner as [number, number, number];
      // Two corners in one place: the triangle has collapsed to a line, and its
      // neighbours meet each other along it. Exporters write these.
      if (a === b || b === c || c === a) {
        parent[t] = -1;
        continue;
      }
      parent[t] = t;
      const stop = side(a, b, t) ?? side(b, c, t) ?? side(c, a, t);
      if (stop) return stop;
    }
    return null;
  };

  const stop = walk();
  if (stop) return { shells: unknown ?? stop, edges: stop };
  const flaws: EdgeFlaws = { open: waiting, shared, flipped };
  if (edges === 0 || waiting !== 0) unknown ??= "open";
  if (unknown) return { shells: unknown, edges: flaws };

  if (shared + flipped > 0) {
    // Which edges are shared is only known now, and the first two triangles at
    // each have been joined. So once more, joining nothing along those.
    for (let slot = 0; slot < slots; slot++) if (edgeState[slot] === -1) edgeState[slot] = SEEN;
    again = true;
    const stopped = walk();
    if (stopped) return { shells: stopped, edges: flaws };

    const whole = new Map<number, number>();
    const byShell = new Map<string, number>();
    for (const { edge, triangle, way } of uses) {
      const key = `${edge} ${find(triangle)}`;
      whole.set(edge, (whole.get(edge) ?? 0) + way);
      byShell.set(key, (byShell.get(key) ?? 0) + way);
    }
    for (const net of whole.values()) if (net !== 0) return { shells: "open", edges: flaws };
    // Closed, but only by taking shells together: walls or whole parts back to
    // back. One of them may be inside out, and nothing here could tell.
    for (const net of byShell.values()) if (net !== 0) return { shells: "overlap", edges: flaws };
  }

  const of = new Int32Array(n).fill(-1);
  let count = 0;
  for (let t = 0; t < n; t++) if (parent[t] === t) of[t] = count++;
  if (count > MAX_SHELLS) return { shells: "too_large", edges: flaws };

  // Measured from a corner of the mesh rather than from the origin: a small
  // part a long way out would otherwise be the difference of large numbers.
  const volumes = new Float64Array(count);
  soup.read(0, p);
  const ox = p[0]!, oy = p[1]!, oz = p[2]!;
  for (let t = 0; t < n; t++) {
    if (parent[t] === -1) continue;
    const shell = of[find(t)]!;
    of[t] = shell;
    soup.read(t, p);
    const ax = p[0]! - ox, ay = p[1]! - oy, az = p[2]! - oz;
    const bx = p[3]! - ox, by = p[4]! - oy, bz = p[5]! - oz;
    const cx = p[6]! - ox, cy = p[7]! - oy, cz = p[8]! - oz;
    volumes[shell]! += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return { shells: { of, volumes }, edges: flaws };
}

/** A mesh where it stands: `matrix` first, then `scale` to millimetres. */
export type Placed = { soup: Soup; shells: Shells; matrix?: Matrix; scale?: number };

/** Boxes that only touch, or do so but for rounding, are clear of each other. */
const TOUCHING_MM = 0.001;

/** A corner of `out`, placed: `at` is 0, 3 or 6. */
function place(out: Float64Array, at: number, m: Matrix, scale: number): void {
  const x = out[at]!, y = out[at + 1]!, z = out[at + 2]!;
  for (let axis = 0; axis < 3; axis++) {
    out[at + axis] = (x * m[axis]! + y * m[4 + axis]! + z * m[8 + axis]! + m[12 + axis]!) * scale;
  }
}

/**
 * How far the sum of the shells is from the most and the least the mesh can
 * be, or `null` when the columns do not measure it well enough to say.
 *
 * Down each column the surface is crossed in and out of every shell. Between
 * two crossings `layers` is how many times over the column is inside: 1 is
 * material whatever is meant, more is in doubt. `counted` is what the sum of
 * the shells made of the same stretch.
 */
function lookDown(
  placed: readonly Placed[], box: readonly number[], ways: Int8Array, sum: number,
): { most: number; least: number } | null {
  const [x0, y0, , x1, y1] = box as [number, number, number, number, number, number];
  const dx = (x1 - x0) / GRID, dy = (y1 - y0) / GRID;
  if (!(dx > 0 && dy > 0)) return null;

  // The crossings of a column are a list: `last`, then `before` that, and so on.
  const last = new Int32Array(GRID * GRID).fill(-1);
  const before = new Int32Array(MAX_CROSSINGS);
  const height = new Float64Array(MAX_CROSSINGS);
  const what = new Int32Array(MAX_CROSSINGS); // (shell + 1), negative on the way out
  let crossings = 0;
  let tried = 0;

  const p = new Float64Array(9);
  const weight = [0, 0, 0];
  let first = 0;
  for (const { soup, shells, matrix = IDENTITY, scale = 1 } of placed) {
    for (let t = 0; t < soup.triangles; t++) {
      if (shells.of[t] === -1) continue;
      soup.read(t, p);
      for (let c = 0; c < 9; c += 3) place(p, c, matrix, scale);
      const column = (v: number, from: number, step: number) => Math.min(GRID - 1, Math.max(0, Math.floor((v - from) / step)));
      const i0 = column(Math.min(p[0]!, p[3]!, p[6]!), x0, dx), i1 = column(Math.max(p[0]!, p[3]!, p[6]!), x0, dx);
      const j0 = column(Math.min(p[1]!, p[4]!, p[7]!), y0, dy), j1 = column(Math.max(p[1]!, p[4]!, p[7]!), y0, dy);
      if ((tried += (i1 - i0 + 1) * (j1 - j0 + 1)) > MAX_TRIED) return null;
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          // Somewhere in its cell rather than the middle: a model is often a
          // regular thing itself, and could line up with a regular grid.
          const cell = j * GRID + i;
          const x = x0 + (i + (mix(cell * 2 + 1) >>> 0) / 2 ** 32) * dx;
          const y = y0 + (j + (mix(cell * 2 + 2) >>> 0) / 2 ** 32) * dy;
          let left = 0;
          for (let e = 0; e < 3; e++) {
            // Each edge is worked out from the same end by both triangles at
            // it, so that a column never slips between them or meets both.
            let a = e * 3, b = ((e + 1) % 3) * 3;
            const turned = p[a]! > p[b]! || (p[a] === p[b] && p[a + 1]! > p[b + 1]!);
            if (turned) [a, b] = [b, a];
            const side = (p[b]! - p[a]!) * (y - p[a + 1]!) - (p[b + 1]! - p[a + 1]!) * (x - p[a]!);
            if (side >= 0 !== turned) left++;
            weight[(e + 2) % 3] = turned ? -side : side;
          }
          if (left !== 0 && left !== 3) continue;
          const area = weight[0]! + weight[1]! + weight[2]!;
          if (area === 0) continue; // seen edge on
          if (crossings === MAX_CROSSINGS) return null;
          height[crossings] = (weight[0]! * p[2]! + weight[1]! * p[5]! + weight[2]! * p[8]!) / area;
          // From below, the way in is a triangle that faces down.
          what[crossings] = (first + shells.of[t]! + 1) * (left === 0 ? 1 : -1);
          before[crossings] = last[cell]!;
          last[cell] = crossings++;
        }
      }
    }
    first += shells.volumes.length;
  }

  const inside = new Int32Array(first);
  let whole = 0, most = 0, least = 0;
  for (let cell = 0; cell < last.length; cell++) {
    const down: number[] = [];
    for (let c = last[cell]!; c !== -1; c = before[c]!) down.push(c);
    down.sort((a, b) => height[a]! - height[b]!);
    let layers = 0, counted = 0;
    for (let c = 0; c < down.length; c++) {
      if (c > 0) {
        const length = height[down[c]!]! - height[down[c - 1]!]!;
        whole += counted * length;
        if (layers !== counted || layers > 1) {
          most += ((layers > 0 ? 1 : 0) - counted) * length;
          least += ((layers === 1 ? 1 : 0) - counted) * length;
        }
      }
      const shell = Math.abs(what[down[c]!]!) - 1;
      const way = what[down[c]!]! > 0 ? 1 : -1;
      layers -= Math.abs(inside[shell]!);
      inside[shell]! += way;
      layers += Math.abs(inside[shell]!);
      counted += way * ways[shell]!;
    }
    for (const c of down) inside[Math.abs(what[c]!) - 1] = 0;
  }
  const area = dx * dy;
  return Math.abs(whole * area - sum) <= sum * COLUMNS_AGREE ? { most: most * area, least: least * area } : null;
}

/** The volume of everything placed. */
export function enclosedVolume(placed: readonly Placed[]): Volume {
  const boxes: number[][] = [];
  const all = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  const signed: number[] = [];
  /** False when a shell holds more than its own box does: it winds round itself. */
  let fits = true;

  for (const { soup, shells, matrix: m = IDENTITY, scale = 1 } of placed) {
    const first = boxes.length;
    if (first + shells.volumes.length > MAX_SHELLS) return unknownVolume("too_large");
    for (let i = 0; i < shells.volumes.length; i++) {
      boxes.push([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    }
    const p = new Float64Array(9);
    for (let t = 0; t < soup.triangles; t++) {
      if (shells.of[t] === -1) continue;
      const box = boxes[first + shells.of[t]!]!;
      soup.read(t, p);
      for (let c = 0; c < 9; c += 3) {
        place(p, c, m, scale);
        for (let axis = 0; axis < 3; axis++) {
          const v = p[c + axis]!;
          if (v < box[axis]!) box[axis] = v;
          if (v > box[3 + axis]!) box[3 + axis] = v;
        }
      }
    }
    // A transform scales every volume by its determinant, whatever it turns.
    // One that mirrors turns every shell inside out besides.
    const grows = (
      m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) -
      m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) +
      m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!)
    ) * scale ** 3;
    for (let i = 0; i < shells.volumes.length; i++) {
      const box = boxes[first + i]!;
      const volume = shells.volumes[i]! * grows;
      if (!(Math.abs(volume) <= (box[3]! - box[0]!) * (box[4]! - box[1]!) * (box[5]! - box[2]!) * 1.0001 + 1e-9)) fits = false;
      signed.push(volume);
      for (let axis = 0; axis < 3; axis++) {
        all[axis] = Math.min(all[axis]!, box[axis]!);
        all[3 + axis] = Math.max(all[3 + axis]!, box[3 + axis]!);
      }
    }
  }

  const sum = signed.reduce((total, volume) => total + Math.abs(volume), 0);
  const looked = lookDown(placed, all, Int8Array.from(signed, (volume) => (volume < 0 ? -1 : 1)), sum);
  if (!looked && !fits) return unknownVolume("overlap");
  const most = sum + (looked?.most ?? 0);
  const least = sum + (looked?.least ?? -2 * sharedByBoxes(boxes, signed.map(Math.abs)));

  // Six figures is more than the file knows; nothing enclosed is not a volume.
  const figure = (mm3: number) => Number(mm3.toPrecision(6));
  if (!Number.isFinite(most)) return unknownVolume("unreadable");
  if (!(figure(most) > 0)) return unknownVolume("open");
  if (least >= most * (1 - ONE_FIGURE)) return { ...NOTHING, volumeMm3: figure((least + most) / 2) };
  if (least < most * WIDEST_RANGE) return unknownVolume("overlap");
  return { ...NOTHING, volumeMinMm3: figure(least), volumeMaxMm3: figure(most) };
}

/**
 * The most that can be inside more than one shell, going by their boxes. From
 * the largest down, each shell against those before it: no more of it is
 * shared than their boxes reach into its own, nor than there is of it. The sum
 * counts that space at most twice too often, which is a cavity counted solid.
 */
function sharedByBoxes(boxes: readonly number[][], sizes: readonly number[]): number {
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[b]! - sizes[a]!);
  let total = 0;
  for (let i = 0; i < order.length; i++) {
    const a = boxes[order[i]!]!;
    const size = sizes[order[i]!]!;
    let shared = 0;
    for (let j = 0; j < i && shared < size; j++) {
      const b = boxes[order[j]!]!;
      let common = 1;
      for (let axis = 0; axis < 3 && common > 0; axis++) {
        const length = Math.min(a[3 + axis]!, b[3 + axis]!) - Math.max(a[axis]!, b[axis]!);
        common = length > TOUCHING_MM ? common * length : 0;
      }
      shared += common;
    }
    total += Math.min(shared, size);
  }
  return total;
}
