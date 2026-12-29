/** A model and what a slicer makes of it, for the suites that print. */

/** A binary STL of a box. */
export function stl(x: number, y: number, z: number): Uint8Array {
  const p = [[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]];
  const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,5,4],[0,1,5],[1,6,5],[1,2,6],[2,7,6],[2,3,7],[3,4,7],[3,0,4]];
  const buf = new Uint8Array(84 + faces.length * 50);
  const view = new DataView(buf.buffer);
  view.setUint32(80, faces.length, true);
  faces.forEach((f, n) => f.flatMap((i) => p[i]!).forEach((v, i) => view.setFloat32(84 + n * 50 + 12 + i * 4, v, true)));
  return buf;
}

export const HEADER = 0x2fb95;
export type Goo = { x?: number; y?: number; layers?: number; layerBytes?: number; seed?: number; version?: string };
/** A `.goo` file by the published layout, with nothing sensible in its images. */
export function goo({ x = 320, y = 200, layers = 4, layerBytes = 500, seed = 0, version = "V3.0" }: Goo = {}): Buffer {
  const head = Buffer.alloc(HEADER);
  head.write(version, 0, "latin1");
  Buffer.from([7, 0, 0, 0, 0x44, 0x4c, 0x50, 0]).copy(head, 4);
  head.write("Stand-in slicer", 0x0c); head.write("Stand-in machine", 0x7c); head.write("Gray resin", 0x9c);
  for (let i = 0; i < 290 * 290; i++) head.writeUInt16BE((i % 290 < 145) === (i < 290 * 145) ? 0x5d9b : 0x18c3, 0x69e4 + i * 2);
  head.writeUInt16BE(0x0d0a, 0x69e2); head.writeUInt16BE(0x0d0a, 0x2faec);
  head.writeUInt32BE(layers, 0x2faee); head.writeUInt16BE(x, 0x2faf2); head.writeUInt16BE(y, 0x2faf4);
  head.writeFloatBE(0.05, 0x2fb04); head.writeFloatBE(2.5, 0x2fb08); head.writeFloatBE(30, 0x2fb29); head.writeUInt32BE(2, 0x2fb2d);
  head.writeUInt32BE(5025, 0x2fb76); head.writeFloatBE(12.4, 0x2fb7a); head.writeUInt32BE(HEADER, 0x2fb8e);
  const layer = Buffer.alloc(70 + layerBytes + 2, seed);
  layer.writeUInt16BE(0x0d0a, 64); layer.writeUInt32BE(layerBytes, 66); layer[70] = 0x55; layer.writeUInt16BE(0x0d0a, 70 + layerBytes);
  return Buffer.concat([head, ...Array<Buffer>(layers).fill(layer), Buffer.from([0, 0, 0, 7, 0, 0, 0, 0x44, 0x4c, 0x50, 0])]);
}
