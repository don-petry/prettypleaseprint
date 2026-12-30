/**
 * A stand-in resin printer that speaks SDCP V3, for `npm run verify:printer`.
 *
 * Plain Node with no dependencies, like the other stand-ins, WebSocket
 * included. It behaves the way real printers have been recorded to where that
 * differs from the published text: the state is an array, it goes on reporting
 * the last print for a moment after a start, it is "receiving" while a file
 * comes in and then checks it, and its list of files has names and nothing else.
 *
 * And it can be told to misbehave, on a second port that a printer has not got:
 *
 *   POST /_reset   as new
 *   POST /_set     change any of `fresh()` below
 *   POST /_touch   print something from its own screen, or `name` in `layers`,
 *                  begun `beganAgo` seconds ago; {"done": true} finishes it
 *   POST /_age     as if every print it knows had begun `seconds` earlier
 *   POST /_end     ends what it prints: complete at its last layer, or as told by
 *                  `printStatus`, `taskStatus` and `layer`
 *   GET  /_seen    every command, file and piece, and how many were connected
 *
 * It never deletes a file, so what it was sent is what the suite can count.
 */
import { createHash, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 3030);
const UDP_PORT = Number(process.env.STUB_UDP_PORT ?? 3000);
const CONTROL_PORT = Number(process.env.STUB_CONTROL_PORT ?? 4050);
const BOARD = "00000000000stand";
const ID = "0123456789abcdef0123456789abcdef";

const fresh = () => ({
  /** Hears nothing and says nothing. */
  offline: false,
  machine: [0], printStatus: 0, error: 0, taskId: "", filename: "", layer: 0, layers: 0, film: 1200,
  history: [], tasks: {},
  board: BOARD, protocol: "V3.0.0", resolution: "320x200",
  capabilities: ["FILE_TRANSFER", "PRINT_CONTROL", "VIDEO_STREAM"], fileTypes: ["CTB", "GOO"],
  devices: { LCDStatus: 1, ZMotorStatus: 1, RelaseFilmState: 1, TankStatus: 1, TempSensorStatusOfUVLED: 1 },
  freeBytes: 8_000_000_000,
  /** "wrong-md5": finds the file damaged. "drop": keeps nothing, says nothing. */
  onFile: "keep",
  pieceDelayMs: 0,
  /** Refuses the piece with this number. */
  refusePiece: -1,
  /** The Ack to a start. */
  startAck: 0,
  /** "lost": starts, and the answer never comes. "ignored": neither. */
  onStart: "print",
  /** Leaves a request for this out of its answers, or answers without the list. */
  mute: [], noHistory: false,
  /** Says nothing to whoever asks over UDP who is there. */
  hidden: false,
  /** Its clock, in seconds ahead of ours. Null: it does not say what time it has. */
  clock: 0,
  /** Its messages have the time in milliseconds, and its prints in seconds. */
  clockInMs: false,
  /** Print from its own screen when the file has arrived, or at a start. */
  touchAfterFile: false,
  /** How long it has printed and will in all, in milliseconds. A printer that does not count says 0. */
  ticks: 0, totalTicks: 0,
});
let s = fresh();
let files = new Map();
let seen = {};
const open = new Set();
const forget = () => { files = new Map(); seen = { commands: [], starts: [], files: [], pieces: 0, largestPiece: 0, mostOpen: 0, connections: 0 }; };
forget();

/** What time it is by the printer's own clock, on its messages and its prints. */
const now = () => Math.floor(Date.now() / 1000) + (s.clock ?? 0);
const stamp = () => (s.clock === null ? undefined : s.clockInMs ? now() * 1000 : now());

const status = () => ({
  Status: {
    CurrentStatus: s.machine, ReleaseFilm: s.film, TempOfUVLED: 21.5, TimeLapseStatus: 0,
    PrintInfo: {
      Status: s.printStatus, CurrentLayer: s.layer, TotalLayer: s.layers, CurrentTicks: s.ticks, TotalTicks: s.totalTicks,
      ErrorNumber: s.error, Filename: s.filename, TaskId: s.taskId,
    },
  },
  MainboardID: s.board, TimeStamp: stamp(), Topic: `sdcp/status/${s.board}`,
});
const attributes = () => ({
  Attributes: {
    Name: "Stand-in", MachineName: "Stand-in resin printer", BrandName: "Nobody", ProtocolVersion: s.protocol,
    FirmwareVersion: "V0.0.0", Resolution: s.resolution, MainboardID: s.board, Capabilities: s.capabilities,
    SupportFileType: s.fileTypes, DevicesStatus: s.devices, RemainingMemory: s.freeBytes,
  },
  MainboardID: s.board, TimeStamp: stamp(), Topic: `sdcp/attributes/${s.board}`,
});
const tellAll = (message) => { for (const c of open) send(c, message); };

/** The name of a file in its own storage, or nothing: a start gives the whole path. */
const local = (path) => (path.startsWith("/local/") ? path.slice(7) : "");

/** A new print: a new task, in the list from its first moment, as recorded. */
function begin(name, layers = files.get(name)?.layers ?? 0, beganAgo = 0) {
  const id = randomUUID();
  s.history = [id, ...s.history];
  s.tasks[id] = { name, md5: files.get(name)?.md5 ?? "", status: 0, layer: 0, began: now() - beganAgo };
  Object.assign(s, { machine: [1], printStatus: 1, filename: name, taskId: id, layer: 0, layers });
  tellAll(status());
}
/** Real ones keep reporting the last print as it ended until the next one. */
function finish({ printStatus = 9, taskStatus = 1, layer = s.layers } = {}) {
  Object.assign(s, { machine: [0], printStatus, layer, film: s.film + 40 });
  if (s.tasks[s.taskId]) Object.assign(s.tasks[s.taskId], { status: taskStatus, layer });
  tellAll(status());
}

// ---------------------------------------------------------------------------
// The WebSocket, by hand
// ---------------------------------------------------------------------------

function send(socket, message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = body.length < 126
    ? Buffer.from([0x81, body.length])
    : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  if (!socket.destroyed) socket.write(Buffer.concat([head, body]));
}

function listen(socket, onText) {
  let held = Buffer.alloc(0);
  socket.on("data", (data) => {
    held = Buffer.concat([held, data]);
    for (;;) {
      if (held.length < 2) return;
      const opcode = held[0] & 15;
      let length = held[1] & 127, at = 2;
      if (length === 126) { if (held.length < 4) return; length = held.readUInt16BE(2); at = 4; }
      else if (length === 127) return void socket.destroy();
      if (held.length < at + 4 + length) return;
      const mask = held.subarray(at, at + 4);
      const body = Buffer.from(held.subarray(at + 4, at + 4 + length)).map((b, i) => b ^ mask[i & 3]);
      held = held.subarray(at + 4 + length);
      if (opcode === 8) return void socket.end(Buffer.from([0x88, 0]));
      if (opcode === 1) onText(body.toString("utf8"));
    }
  });
}

function onCommand(socket, text) {
  if (s.offline) return;
  const { Data: request } = JSON.parse(text);
  const { Cmd: cmd, Data: data, RequestID } = request;
  seen.commands.push(cmd);
  // Asked how it is, it answers whoever asks. For the rest it has to be named.
  if (cmd !== 0 && request.MainboardID !== s.board) return;
  if (s.mute.includes(cmd)) return;
  const answer = (inner) => send(socket, {
    Id: ID, Data: { Cmd: cmd, Data: inner, RequestID, MainboardID: s.board, TimeStamp: stamp() },
    Topic: `sdcp/response/${s.board}`,
  });
  switch (cmd) {
    case 0: answer({ Ack: 0 }); return send(socket, status());
    case 1: answer({ Ack: 0 }); return send(socket, attributes());
    case 258: return answer({ Ack: 0, FileList: [{ name: "/local/some folder", type: 0 }, ...[...files.keys()].map((n) => ({ name: `/local/${n}`, type: 1 }))] });
    case 320: return answer(s.noHistory ? { Ack: 0 } : { Ack: 0, HistoryData: s.history });
    case 321: return answer({ Ack: 0, HistoryDetailList: data.Id.map((id) => ({ TaskId: id, TaskName: `/media/disk/${s.tasks[id]?.name}`, MD5: s.tasks[id]?.md5, TaskStatus: s.tasks[id]?.status ?? 0, AlreadyPrintLayer: s.tasks[id]?.layer ?? 0, BeginTime: s.tasks[id]?.began })) });
    case 255:
      s.machine = [0];
      answer({ Ack: 0 });
      return tellAll(status());
    case 128: {
      seen.starts.push(data);
      if (s.onStart === "ignored") return socket.destroy();
      const ack = s.startAck || (s.machine[0] !== 0 ? 1 : files.has(local(data.Filename)) ? 0 : 2);
      if (ack === 0) setTimeout(() => begin(local(data.Filename)), 600);
      if (s.onStart === "lost") return socket.destroy();
      return answer({ Ack: ack });
    }
    default: return answer({ Ack: 0 });
  }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** The one shape of multipart the app sends. */
function parts(type, body) {
  const boundary = Buffer.from(`--${/boundary=(.+)$/.exec(type)[1]}`);
  const found = {};
  let at = body.indexOf(boundary) + boundary.length;
  for (;;) {
    const next = body.indexOf(boundary, at);
    if (next < 0) return found;
    const split = body.indexOf("\r\n\r\n", at);
    const head = body.toString("latin1", at, split);
    const value = body.subarray(split + 4, next - 2);
    const name = /name="([^"]*)"/.exec(head)[1];
    found[name] = name === "File" ? value : value.toString();
    const filename = /filename="([^"]*)"/.exec(head);
    if (filename) found.filename = filename[1];
    at = next + boundary.length;
  }
}

let incoming = null;
function onPiece(type, body) {
  const p = parts(type, body);
  const no = (message) => ({ code: "111111", messages: [{ field: "common_field", message }], data: null, success: false });
  const offset = Number(p.Offset);
  if (offset === 0) incoming = { uuid: p.Uuid, name: p.filename, size: Number(p.TotalSize), md5: createHash("md5"), at: 0, pieces: 0, layers: p.File.readUInt32BE(0x2faee) };
  if (!incoming || incoming.uuid !== p.Uuid || incoming.at !== offset) return no(-2);
  if (s.refusePiece === incoming.pieces) return no(-4);
  s.machine = [2];
  incoming.md5.update(p.File);
  incoming.at += p.File.length;
  incoming.pieces++;
  seen.pieces++;
  seen.largestPiece = Math.max(seen.largestPiece, p.File.length);
  if (incoming.at === incoming.size) {
    const { name, size, pieces, layers } = incoming;
    const md5 = incoming.md5.digest("hex");
    const right = md5 === p["S-File-MD5"] && s.onFile !== "wrong-md5";
    seen.files.push({ name, size, md5, pieces, check: p.Check, right });
    incoming = null;
    Object.assign(s, { machine: [0], printStatus: 10 }); // checking it
    setTimeout(() => {
      s.printStatus = 0;
      if (!right) {
        tellAll({ Id: ID, Data: { Data: { ErrorCode: "1" }, MainboardID: s.board }, Topic: `sdcp/error/${s.board}` });
      } else if (s.onFile === "keep") files.set(name, { md5, size, layers });
      if (s.touchAfterFile) { begin("from-the-screen.goo"); finish(); }
      tellAll(status());
    }, 1_000);
  }
  return { code: "000000", messages: null, data: {}, success: true };
}

const read = async (request) => {
  const all = [];
  for await (const part of request) all.push(part);
  return Buffer.concat(all);
};

const printer = createServer(async (request, response) => {
  if (s.offline) return request.socket.destroy();
  const body = await read(request);
  if (request.method !== "POST" || request.url !== "/uploadFile/upload") return response.writeHead(404).end();
  if (s.pieceDelayMs) await new Promise((r) => setTimeout(r, s.pieceDelayMs));
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(onPiece(request.headers["content-type"], body)));
});
printer.on("upgrade", (request, socket) => {
  socket.on("error", () => {});
  if (s.offline || request.url !== "/websocket") return socket.destroy();
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  open.add(socket);
  seen.connections++;
  seen.mostOpen = Math.max(seen.mostOpen, open.size);
  socket.on("close", () => open.delete(socket));
  listen(socket, (text) => onCommand(socket, text));
});
printer.listen(PORT);

const udp = createSocket("udp4");
udp.on("message", (data, from) => {
  if (s.offline || s.hidden || data.toString() !== "M99999") return;
  udp.send(JSON.stringify({ Id: ID, Data: { Name: "Stand-in", MainboardIP: "0.0.0.0", MainboardID: s.board, ProtocolVersion: s.protocol } }), from.port, from.address);
});
udp.bind(UDP_PORT);

createServer(async (request, response) => {
  const body = await read(request);
  const said = body.length ? JSON.parse(body) : {};
  if (request.url === "/_reset") { s = fresh(); incoming = null; forget(); }
  if (request.url === "/_set") { Object.assign(s, said); if (said.offline) for (const c of open) c.destroy(); }
  if (request.url === "/_touch") { begin(said.name ?? "from-the-screen.goo", said.layers, said.beganAgo); if (said.done) finish(); }
  if (request.url === "/_end") finish(said);
  if (request.url === "/_age") for (const task of Object.values(s.tasks)) task.began -= said.seconds;
  response.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ ...seen, open: open.size, state: s, stored: [...files.keys()] }));
}).listen(CONTROL_PORT, () => console.info(`printer stand-in on ${PORT}, udp ${UDP_PORT}, control ${CONTROL_PORT}`));
