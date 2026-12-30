export type ByteRange = { start: number; end: number };

/**
 * What a `Range` header asks for, of `size` bytes: both ends counted in, null
 * for all of it, or "none" when there is nothing at that place.
 *
 * Safari plays no video from a server that cannot do this. Several ranges at
 * once, another unit and anything that does not parse are answered with the
 * whole, as the standard allows.
 */
export function byteRange(header: string | null, size: number): ByteRange | "none" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const last = Math.min(Number(m[2]), size);
    return last === 0 ? "none" : { start: size - last, end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== "" && Number(m[2]) < start) return null;
  return start >= size ? "none" : { start, end };
}
