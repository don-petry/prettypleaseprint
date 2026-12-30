/**
 * A stand-in for the restreamer that has the printer's camera (go2rtc), for
 * `verify:camera`. Plain node, no dependencies.
 *
 * On its own port, the two things the app asks go2rtc for:
 *
 *   GET /api/stream.mp4?src=printer&video=h264   video without an end
 *   GET /api/frame.jpeg?src=printer              one picture
 *
 * On the other, for the suite alone:
 *
 *   POST /_reset   as new, and hangs up on everybody
 *   POST /_set     any of `fresh()` below
 *   GET  /_seen    what was asked, how many connections are open now, and the most at once
 *
 * What is counted is the connections themselves, not requests: whether the app
 * leaves one open is the point. The pictures are drawings, made with ffmpeg.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 4060);
const CONTROL_PORT = Number(process.env.STUB_CONTROL_PORT ?? 4061);
const ELSEWHERE = process.env.STUB_ELSEWHERE_ORIGIN ?? `http://localhost:${CONTROL_PORT}`;
const file = (name) => readFileSync(new URL(`./media/${name}`, import.meta.url));
const [LIVE, STILL, DARK] = ["live.mp4", "still.jpg", "dark.jpg"].map(file);
const TICKS_A_FRAME = 1024;
const FRAME_MS = 100;

/** The boxes of `live.mp4`: what comes first, then a part for each frame. */
const boxes = [];
for (let at = 0; at < LIVE.length; at += LIVE.readUInt32BE(at)) boxes.push(LIVE.subarray(at, at + LIVE.readUInt32BE(at)));
const typeOf = (box) => box.toString("latin1", 4, 8);
const START = Buffer.concat(boxes.slice(0, 2));
const FRAMES = boxes.flatMap((box, i) => (typeOf(box) === "moof" ? [Buffer.concat([box, boxes[i + 1]])] : []));

/** The nth frame since it began. The drawing goes round, and its clock does not. */
function frame(n) {
  const bytes = Buffer.from(FRAMES[n % FRAMES.length]);
  bytes.writeBigUInt64BE(BigInt(n * TICKS_A_FRAME), bytes.indexOf("tfdt") + 8);
  return bytes;
}

const fresh = () => ({
  /** ok, error, hang, stall (begins and stops), silent (says what it is and has no frame), cut (ends after a second), redirect, sound, junk, endless (a video that never gets to its description) */
  live: "ok",
  /** ok, dark, error, hang, redirect, junk, half */
  still: "ok",
});
let s = fresh();
let asked = [];
let elsewhere = 0;
let most = 0;
const open = new Set();

const camera = createServer((request, response) => {
  asked.push({ url: request.url, authorization: request.headers.authorization ?? null, headers: Object.keys(request.headers) });
  const live = request.url.startsWith("/api/stream.mp4?");
  const how = live ? s.live : s.still;
  if (how === "hang") return;
  if (how === "error") return response.writeHead(500).end("streams: exec: exit status 1\n");
  if (how === "redirect") return response.writeHead(302, { location: `${ELSEWHERE}/_elsewhere` }).end();
  if (!live) {
    const picture = how === "junk" ? Buffer.from("<html>not a picture</html>") : how === "dark" ? DARK : STILL;
    response.writeHead(200, { "content-type": "image/jpeg" });
    return response.end(how === "half" ? picture.subarray(0, picture.length / 2) : picture);
  }
  response.writeHead(200, { "content-type": "video/mp4" });
  if (how === "junk") return response.end("<html>not a video</html>".repeat(9));
  if (how === "sound") {
    // The track again, as a second one, and `moov` that much longer.
    const [ftyp, moov] = boxes;
    const at = moov.indexOf("trak") - 4;
    const more = Buffer.concat([moov, moov.subarray(at, at + moov.readUInt32BE(at))]);
    more.writeUInt32BE(more.length, 0);
    return response.write(Buffer.concat([ftyp, more]));
  }
  // In two parts, the second after a moment: a beginning seldom comes whole.
  response.write(START.subarray(0, how === "endless" ? START.readUInt32BE(0) : 40));
  let n = 0;
  const timer = setInterval(() => {
    if (how === "endless") return response.write(n++ ? Buffer.alloc(1024 * 1024, 0x20) : Buffer.from("ffffffff66726565", "hex"));
    if (n === 0) response.write(START.subarray(40));
    if (how === "silent") return n++;
    if (how === "stall" && n > 2) return;
    if (how === "cut" && n > 10) return response.end();
    response.write(frame(n++));
  }, FRAME_MS);
  response.on("close", () => clearInterval(timer));
});
camera.on("connection", (socket) => {
  open.add(socket);
  most = Math.max(most, open.size);
  socket.on("close", () => open.delete(socket));
  socket.on("error", () => {});
});
camera.listen(PORT);

createServer(async (request, response) => {
  if (request.url === "/_elsewhere") elsewhere++;
  let body = "";
  for await (const part of request) body += part;
  if (request.url === "/_reset") {
    s = fresh();
    asked = [];
    elsewhere = 0;
    for (const socket of open) socket.destroy();
    open.clear();
    most = 0;
  }
  if (request.url === "/_set") Object.assign(s, JSON.parse(body));
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ asked, open: open.size, most, elsewhere }));
}).listen(CONTROL_PORT, () => console.info(`camera stand-in on ${PORT}, control ${CONTROL_PORT}`));
