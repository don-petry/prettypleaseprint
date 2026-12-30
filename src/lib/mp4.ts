/**
 * As much of an MP4 as it takes to say what is in it. Pure, and it decodes
 * nothing: a video is a row of boxes, each with its length and four letters, and
 * `moov` is the one that describes the tracks.
 *
 * Two things are read here. A replay that was sent (src/lib/replays.ts), which
 * has to be a whole file. And the first bytes of the live view
 * (src/lib/camera.ts), which has no end, and whose codec the browser wants to
 * be told before it is given any of it.
 */

export type Picture = { codec: string; width: number; height: number };
export type Mp4 = Picture & { seconds: number };

export const MP4_PROBLEM = {
  not_mp4: "That is not an MP4 video.",
  cut_short: "The video is cut short, or has something else in it.",
  no_picture: "The video needs one picture track, in H.264.",
  sound: "The video has sound, or something else beside the picture. Leave everything but the picture out.",
  no_length: "The video does not say how long it is.",
} as const;
export type Mp4Problem = keyof typeof MP4_PROBLEM;

/** The description of a long video is a few megabytes. Nothing holds more of it. */
export const MAX_MOOV_BYTES = 32 * 1024 * 1024;

type Box = { type: string; at: number; head: number; size: number };

/** The box at `at`, or null where the bytes given do not have one. `size` 0 is "to the end". */
function boxAt(bytes: Uint8Array, at: number): Box | null {
  if (at + 8 > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
  let size = view.getUint32(at);
  let head = 8;
  if (size === 1) {
    if (at + 16 > bytes.length) return null;
    size = Number(view.getBigUint64(at + 8));
    head = 16;
  }
  return !/^[ -~\u00a9]{4}$/.test(type) || (size !== 0 && size < head) ? null : { type, at, head, size };
}

/** The boxes inside `bytes`, by their contents, or null if they do not fill it exactly. */
function inside(bytes: Uint8Array): Array<{ type: string; body: Uint8Array }> | null {
  const found = [];
  for (let at = 0; at < bytes.length;) {
    const box = boxAt(bytes, at);
    if (!box || box.size === 0 || at + box.size > bytes.length) return null;
    found.push({ type: box.type, body: bytes.subarray(at + box.head, at + box.size) });
    at += box.size;
  }
  return found;
}

const find = (bytes: Uint8Array | undefined, ...path: string[]): Uint8Array | undefined =>
  path.reduce<Uint8Array | undefined>((from, type) => from && inside(from)?.find((b) => b.type === type)?.body, bytes);

const u16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

/** The one picture track that `moov` describes, or why it will not do. */
export function readTracks(moov: Uint8Array): Picture | Mp4Problem {
  const tracks = inside(moov)?.filter((b) => b.type === "trak");
  if (!tracks) return "cut_short";
  if (tracks.length === 0) return "no_picture";
  if (tracks.length > 1) return "sound";
  const media = find(tracks[0]!.body, "mdia");
  const handler = find(media, "hdlr");
  if (!handler || String.fromCharCode(...handler.subarray(8, 12)) !== "vide") return "no_picture";
  // After a version and a count comes the first of the ways it was encoded.
  const entry = find(media, "minf", "stbl", "stsd")?.subarray(8);
  const avc1 = entry && inside(entry)?.find((b) => b.type === "avc1")?.body;
  const avcC = avc1 && avc1.length > 78 ? find(avc1.subarray(78), "avcC") : undefined;
  if (!avc1 || !avcC || avcC.length < 4) return "no_picture";
  const [width, height] = [u16(avc1, 24), u16(avc1, 26)];
  if (width === 0 || height === 0) return "no_picture";
  return { codec: `avc1.${hex(avcC[1]!)}${hex(avcC[2]!)}${hex(avcC[3]!)}`, width, height };
}

/** How long it plays, by its own word. Zero for one that is still being made. */
function length(moov: Uint8Array): number {
  const mvhd = find(moov, "mvhd");
  if (!mvhd || mvhd.length < 32) return 0;
  const view = new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.length);
  const [scale, ticks] = mvhd[0] === 1 ? [view.getUint32(20), Number(view.getBigUint64(24))] : [view.getUint32(12), view.getUint32(16)];
  return scale > 0 ? ticks / scale : 0;
}

type Source = { read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }> };

/**
 * A stored file, from its first box to its last. They have to follow one another
 * to exactly its end, so neither half a video nor one with something behind it
 * passes. Only the description is read into memory.
 */
export async function readMp4(file: Source, size: number): Promise<Mp4 | Mp4Problem> {
  let moov: Uint8Array | null = null;
  let media = false;
  for (let at = 0; at < size;) {
    const head = new Uint8Array(16);
    const { bytesRead } = await file.read(head, 0, 16, at);
    const box = boxAt(head.subarray(0, bytesRead), 0);
    if (at === 0 && box?.type !== "ftyp") return "not_mp4";
    if (!box) return "cut_short";
    const length = box.size || size - at;
    if (at + length > size) return "cut_short";
    if (box.type === "mdat") media = true;
    if (box.type === "moov") {
      if (moov || length > MAX_MOOV_BYTES) return "cut_short";
      moov = new Uint8Array(length - box.head);
      const { bytesRead } = await file.read(moov, 0, moov.length, at + box.head);
      if (bytesRead !== moov.length) return "cut_short";
    }
    at += length;
  }
  if (!moov || !media) return "cut_short";
  const track = readTracks(moov);
  if (typeof track === "string") return track;
  const seconds = length(moov);
  return seconds > 0 ? { ...track, seconds } : "no_length";
}

/**
 * The start of a live video, as far as it has come: what is in it once `moov`
 * is whole, null while it is not, or why it will never do.
 */
export function readLiveStart(bytes: Uint8Array): Picture | Mp4Problem | null {
  for (let at = 0; ;) {
    const box = boxAt(bytes, at);
    if (!box) return bytes.length >= at + 16 ? "not_mp4" : null;
    if (at === 0 && box.type !== "ftyp") return "not_mp4";
    if (box.type === "moov") {
      return at + box.size > bytes.length ? null : readTracks(bytes.subarray(at + box.head, at + box.size));
    }
    if (box.size === 0) return "not_mp4";
    at += box.size;
  }
}
