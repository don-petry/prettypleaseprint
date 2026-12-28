/**
 * How much material a mesh encloses — or `null`, which is the answer whenever
 * the mesh does not settle it.
 *
 * Pure: no database, no file format. `src/lib/models.ts` reads the file and
 * hands over triangles; the suites hold this to shapes whose volume is known.
 *
 * Adding up the signed volume of every triangle gives a number for any mesh at
 * all, right or wrong, so the work here is knowing when not to give one:
 *
 *   1. **Closed, and wound one way.** Every edge must be used by exactly two
 *      triangles, once in each direction. A hole leaves an edge used once; a
 *      flipped triangle uses one twice in the same direction; an edge used
 *      four times has no single inside. All three are "unknown".
 *   2. **Each shell on its own.** Triangles joined by edges make a shell. A
 *      shell that is closed and consistent but inside out has the right volume
 *      with the wrong sign, so its size is taken. Two shells cannot be added
 *      up with their signs, because one inside-out part among several would
 *      quietly be subtracted.
 *   3. **Shells that stay clear of each other.** Where the boxes around two
 *      shells overlap, one may be a cavity in the other (subtract it), run
 *      through it (count the overlap once) or merely sit beside it. The mesh
 *      does not say which without a great deal more work, so: unknown.
 *
 * What it does not catch is a single shell that passes through itself. The
 * overlap is then counted twice.
 */

/** Triangles as they come: `read` fills nine numbers, three corners of x, y, z. */
export type Soup = { triangles: number; read: (triangle: number, out: Float64Array) => void };

/**
 * Past this a mesh is not checked, and its volume is unknown.
 *
 * The check needs a table of edges and one of vertices, about 55 bytes a
 * triangle: 110 MB here, for as long as the check runs, beside the file that
 * is already in memory. A binary STL of this size is itself 100 MB. At
 * `MAX_TRIANGLES` it would be 440 MB, twice over with two uploads in flight,
 * for the sake of an optional figure.
 */
export const MAX_VOLUME_TRIANGLES = 2_000_000;

/** Shells are compared in pairs, so their number is bounded too. */
export const MAX_SHELLS = 2_000;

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

/**
 * Split a mesh into shells, or `null` if any of it is open, inconsistently
 * wound, not a number, or too large to check.
 *
 * Corners are the same vertex when their coordinates are equal as 32-bit
 * floats, which is what an STL stores. There is no tolerance: corners that
 * nearly meet leave a gap, and guessing which gaps were meant is a repair
 * tool's job.
 */
export function findShells(soup: Soup): Shells | null {
  const n = soup.triangles;
  if (n < 4 || n > MAX_VOLUME_TRIANGLES) return null;

  // In a closed mesh every vertex has at least three triangles around it, so
  // there are never more vertices than triangles, nor more edges than 1.5×.
  // Running past either means it is not closed, and keeps the tables small.
  const vertexSlots = tableSize(n * 2);
  const vertexTable = new Int32Array(vertexSlots); // vertex + 1; 0 is empty
  const coords = new Float32Array(n * 3);
  const bits = new Uint32Array(coords.buffer);
  const edgeSlots = tableSize(n * 2);
  const edgeLow = new Int32Array(edgeSlots);
  const edgeHigh = new Int32Array(edgeSlots);
  // 0 empty; (triangle + 1) × 2 + direction while waiting for its other side;
  // -1 once it has it.
  const edgeState = new Int32Array(edgeSlots);
  const parent = new Int32Array(n);

  // A file can be built so that everything lands in one place in a table and
  // each step walks all of it. A real mesh needs a few steps per triangle.
  let steps = 200 * n + 10_000;

  const one = new Float32Array(3);
  const oneBits = new Uint32Array(one.buffer);
  let vertices = 0;
  /** The number of the vertex in `one`, or -1 when there are too many. */
  const vertex = (): number => {
    const a = oneBits[0]!, b = oneBits[1]!, c = oneBits[2]!;
    let slot = mix(a ^ mix(b ^ mix(c ^ 0x9e3779b9))) & (vertexSlots - 1);
    for (;;) {
      if (--steps < 0) return -1;
      const found = vertexTable[slot]!;
      if (found === 0) {
        if (vertices === n) return -1;
        bits.set(oneBits, vertices * 3);
        vertexTable[slot] = ++vertices;
        return vertices - 1;
      }
      const at = (found - 1) * 3;
      if (bits[at] === a && bits[at + 1] === b && bits[at + 2] === c) return found - 1;
      slot = (slot + 1) & (vertexSlots - 1);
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
  /** Record one side of an edge. False: this mesh has no single inside. */
  const side = (from: number, to: number, triangle: number): boolean => {
    const low = from < to ? from : to;
    const high = from < to ? to : from;
    const direction = from < to ? 0 : 1;
    let slot = mix(low ^ mix(high ^ 0x9e3779b9)) & (edgeSlots - 1);
    for (;;) {
      if (--steps < 0) return false;
      const state = edgeState[slot]!;
      if (state === 0) {
        if (++edges > n * 1.5) return false;
        edgeLow[slot] = low;
        edgeHigh[slot] = high;
        edgeState[slot] = (triangle + 1) * 2 + direction;
        waiting++;
        return true;
      }
      if (edgeLow[slot] === low && edgeHigh[slot] === high) {
        if (state === -1 || (state & 1) === direction) return false;
        const a = find((state >> 1) - 1);
        const b = find(triangle);
        if (a !== b) parent[a] = b;
        edgeState[slot] = -1;
        waiting--;
        return true;
      }
      slot = (slot + 1) & (edgeSlots - 1);
    }
  };

  const p = new Float64Array(9);
  const corner = [0, 0, 0];
  for (let t = 0; t < n; t++) {
    soup.read(t, p);
    for (let c = 0; c < 3; c++) {
      for (let axis = 0; axis < 3; axis++) {
        // `+ 0` makes -0 and 0 the same bits.
        one[axis] = p[c * 3 + axis]! + 0;
        if (!Number.isFinite(one[axis])) return null;
      }
      const id = vertex();
      if (id < 0) return null;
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
    if (!side(a, b, t) || !side(b, c, t) || !side(c, a, t)) return null;
  }
  if (edges === 0 || waiting !== 0) return null;

  const of = new Int32Array(n).fill(-1);
  let count = 0;
  for (let t = 0; t < n; t++) if (parent[t] === t) of[t] = count++;
  if (count > MAX_SHELLS) return null;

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
  return { of, volumes };
}

/** A mesh where it stands: `matrix` first, then `scale` to millimetres. */
export type Placed = { soup: Soup; shells: Shells; matrix?: Matrix; scale?: number };

/** Boxes that only touch, or do so but for rounding, are clear of each other. */
const TOUCHING_MM = 0.001;

/** The volume of everything placed, in mm³, or `null` when it is not settled. */
export function enclosedVolume(placed: readonly Placed[]): number | null {
  const boxes: number[][] = [];
  let total = 0;

  for (const { soup, shells, matrix: m = IDENTITY, scale = 1 } of placed) {
    const first = boxes.length;
    if (first + shells.volumes.length > MAX_SHELLS) return null;
    for (let i = 0; i < shells.volumes.length; i++) {
      boxes.push([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    }
    const p = new Float64Array(9);
    for (let t = 0; t < soup.triangles; t++) {
      if (shells.of[t] === -1) continue;
      const box = boxes[first + shells.of[t]!]!;
      soup.read(t, p);
      for (let c = 0; c < 9; c += 3) {
        const x = p[c]!, y = p[c + 1]!, z = p[c + 2]!;
        for (let axis = 0; axis < 3; axis++) {
          const v = (x * m[axis]! + y * m[4 + axis]! + z * m[8 + axis]! + m[12 + axis]!) * scale;
          if (v < box[axis]!) box[axis] = v;
          if (v > box[3 + axis]!) box[3 + axis] = v;
        }
      }
    }
    // A transform scales every volume by its determinant, whatever it turns.
    const grows = Math.abs(
      m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) -
      m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) +
      m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!),
    ) * scale ** 3;
    for (let i = 0; i < shells.volumes.length; i++) {
      const volume = Math.abs(shells.volumes[i]!) * grows;
      // More than its own box holds: the shell winds round itself.
      const [x0, y0, z0, x1, y1, z1] = boxes[first + i] as [number, number, number, number, number, number];
      if (!(volume <= (x1 - x0) * (y1 - y0) * (z1 - z0) * 1.0001 + 1e-9)) return null;
      total += volume;
    }
  }

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, b = boxes[j]!;
      let overlap = true;
      for (let axis = 0; axis < 3 && overlap; axis++) {
        overlap = Math.min(a[3 + axis]!, b[3 + axis]!) - Math.max(a[axis]!, b[axis]!) > TOUCHING_MM;
      }
      if (overlap) return null;
    }
  }

  // Six figures is more than the file knows; nothing enclosed is not a volume.
  const rounded = Number(total.toPrecision(6));
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}
