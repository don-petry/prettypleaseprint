import "server-only";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import type { FileHandle } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";

import { fill } from "@/lib/goo";

/**
 * SDCP V3, the protocol ELEGOO's resin printers speak on the local network:
 * JSON over a WebSocket for status and commands, and plain HTTP for a file.
 *
 * What is here is what starting a print needs, and no more. There is no
 * command to pause, stop, move an axis, change a setting or delete a file, so
 * nothing elsewhere in the app can send one by mistake.
 *
 * Everything the printer says is read strictly. A status with a field missing
 * or of another type is `SdcpError`, not a guess, because every caller takes an
 * error to mean "not ready". Real firmware also differs from the published
 * text, and the differences known from others' recordings are noted where they
 * matter.
 *
 * Connections are short. A printer takes few at a time, and something else in
 * the house may be holding one.
 */

const PORT = 3030;
const DISCOVERY_PORT = 3000;
const CONNECT_MS = 8_000;
const ANSWER_MS = 10_000;
/**
 * One of these per request. The protocol allows a megabyte, but a real printer
 * took about fourteen seconds for each of those, and more than two megabytes a
 * second in pieces of this size.
 */
const PIECE = 256 * 1024;
const PIECE_MS = 60_000;
/** Longer than any honest message. The history of a few thousand prints fits. */
const MAX_MESSAGE = 1024 * 1024;

const CMD = { status: 0, attributes: 1, start: 128, terminateTransfer: 255, files: 258, history: 320, tasks: 321 } as const;

/** The printer could not be reached, or did not say something that can be read. */
export class SdcpError extends Error {}

export type Status = {
  /** What the machine is doing. More than one at a time is possible. */
  machine: number[];
  print: {
    status: number;
    error: number;
    filename: string;
    taskId: string;
    /** How far it is, and of how many. Null when it does not say. */
    layer: number | null;
    layers: number | null;
    /** By its own estimate. Null when it does not make one. */
    secondsLeft: number | null;
  };
  /** Lifts the release film has taken: one more with every layer printed. */
  film: number | null;
};

export type Attributes = {
  printerId: string;
  protocol: string;
  resolution: string;
  capabilities: string[];
  fileTypes: string[];
  /** Null when it does not say. */
  freeBytes: number | null;
  /** Parts that report themselves missing or faulty, by the printer's names. */
  faults: string[];
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const whole = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);

/** What the printer keeps of a print. `status` is 1 for completed, 2 for a fault, 3 for stopped. */
export type Task = {
  name: string; md5: string; status: number | null; layer: number | null;
  /** When it began, in seconds by the printer's own clock. Null when it does not say. */
  began: number | null;
};

/**
 * A time as the printer gives it. Nothing sets a printer's clock for certain,
 * and one that was just switched on may count from 1970: that is no time. Nor is
 * one in milliseconds, which would make every print look long past beside it.
 */
function seconds(v: unknown): number | null {
  const at = whole(v);
  return at === null || at < 1.6e9 || at > 1e11 ? null : at;
}

/** Both in milliseconds. A printer that does not count them says 0. */
const left = (spent: number | null, total: number | null) =>
  spent === null || !total || spent > total ? null : Math.round((total - spent) / 1000);

function readStatus(raw: unknown): Status {
  const print = isObject(raw) ? raw.PrintInfo : null;
  if (!isObject(raw) || !isObject(print)) throw new SdcpError("a status without the parts one has");
  // The text says an array, and some firmware sends the bare number.
  const machine = Array.isArray(raw.CurrentStatus) ? raw.CurrentStatus : [raw.CurrentStatus];
  if (machine.length === 0 || !machine.every(Number.isInteger)) throw new SdcpError("a status that is not a number");
  if (!Number.isInteger(print.Status) || !Number.isInteger(print.ErrorNumber)) {
    throw new SdcpError("a print status that is not a number");
  }
  if (typeof print.TaskId !== "string" || typeof print.Filename !== "string") {
    throw new SdcpError("a print status without a task and a file");
  }
  return {
    machine: machine as number[],
    print: {
      status: print.Status as number,
      error: print.ErrorNumber as number,
      filename: print.Filename,
      taskId: print.TaskId,
      layer: whole(print.CurrentLayer),
      layers: whole(print.TotalLayer),
      secondsLeft: left(whole(print.CurrentTicks), whole(print.TotalTicks)),
    },
    film: Number.isInteger(raw.ReleaseFilm) ? (raw.ReleaseFilm as number) : null,
  };
}

/** Parts that are 1 when they are in place and well. Not every printer has each. */
const NEEDED_PARTS = ["LCDStatus", "ZMotorStatus", "RelaseFilmState", "TankStatus"]; // sic

function readAttributes(raw: unknown): Attributes {
  if (!isObject(raw) || typeof raw.MainboardID !== "string" || !raw.MainboardID || typeof raw.Resolution !== "string") {
    throw new SdcpError("attributes without a board and a resolution");
  }
  const devices = isObject(raw.DevicesStatus) ? raw.DevicesStatus : {};
  return {
    printerId: raw.MainboardID,
    protocol: String(raw.ProtocolVersion ?? ""),
    resolution: raw.Resolution.replace(/\s/g, "").toLowerCase(),
    capabilities: strings(raw.Capabilities),
    fileTypes: strings(raw.SupportFileType).map((t) => t.toUpperCase()),
    freeBytes: typeof raw.RemainingMemory === "number" ? raw.RemainingMemory : null,
    faults: Object.entries(devices)
      // 2 is "abnormal" for every sensor that has a 2.
      .filter(([part, state]) => state === 2 || (NEEDED_PARTS.includes(part) && state !== 1))
      .map(([part]) => part),
  };
}

/**
 * Who is at this address, asked over UDP as the protocol has it. Every request
 * afterwards names the board, and this is how its name is learned. Only a reply
 * from the address itself counts.
 */
function identify(ip: string): Promise<{ id: string; board: string } | null> {
  return new Promise((done) => {
    const socket = createSocket("udp4");
    const finish = (found: { id: string; board: string } | null) => {
      clearInterval(again);
      clearTimeout(giveUp);
      socket.close();
      done(found);
    };
    const ask = () => socket.send("M99999", DISCOVERY_PORT, ip, () => {});
    const again = setInterval(ask, 700);
    const giveUp = setTimeout(() => finish(null), 2_500);
    socket.on("error", () => finish(null));
    socket.on("message", (data, from) => {
      if (from.address !== ip) return;
      try {
        const reply: unknown = JSON.parse(data.toString("utf8"));
        const about = isObject(reply) ? reply.Data : null;
        if (isObject(reply) && isObject(about) && typeof about.MainboardID === "string" && about.MainboardID) {
          finish({ id: String(reply.Id ?? ""), board: about.MainboardID });
        }
      } catch {
        // Not a printer's reply. One may still come.
      }
    });
    ask();
  });
}

type Waiter = { matches: (kind: string, message: Json) => boolean; settle: (message: Json | SdcpError) => void };

export class PrinterSession {
  private waiting = new Set<Waiter>();
  private closed = false;
  /** An error the printer reported by itself on this connection. */
  reported: string | null = null;
  /** The newest status it has sent, asked for or not. */
  latest: Status | null = null;
  /** What time its clock had when that came, in seconds, and what ours had. */
  clock: { theirs: number; ours: number } | null = null;

  private constructor(
    private readonly socket: WebSocket,
    private id: string,
    private board: string,
  ) {
    socket.addEventListener("message", (event) => this.receive(event.data));
    const gone = () => {
      this.closed = true;
      for (const w of [...this.waiting]) w.settle(new SdcpError("the connection closed"));
    };
    socket.addEventListener("close", gone);
    socket.addEventListener("error", gone);
  }

  static async open(ip: string): Promise<PrinterSession> {
    const who = await identify(ip);
    const socket = new WebSocket(`ws://${ip}:${PORT}/websocket`);
    await new Promise<void>((resolve, reject) => {
      const giveUp = setTimeout(() => {
        socket.close();
        reject(new SdcpError("no connection in time"));
      }, CONNECT_MS);
      socket.addEventListener("open", () => { clearTimeout(giveUp); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(giveUp); reject(new SdcpError("no connection")); }, { once: true });
    });
    const session = new PrinterSession(socket, who?.id ?? "", who?.board ?? "");
    // With no reply over UDP the board's name comes from the first thing it
    // says here. It answers a request for its status that names none. That is
    // not in the text, but a real one does; one that does not is "not answering".
    if (!who) {
      try {
        await session.status();
      } catch (error) {
        session.close();
        throw error;
      }
    }
    return session;
  }

  close(): void {
    this.closed = true;
    this.socket.close();
  }

  private receive(data: unknown): void {
    if (typeof data !== "string" || data.length > MAX_MESSAGE) return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return; // "pong", among others
    }
    if (!isObject(message) || typeof message.Topic !== "string") return;
    const [, kind = "", board = ""] = message.Topic.split("/");
    if (!this.board) this.board = board;
    // Everything here is about one printer. Another's is nobody's.
    if (board !== this.board) return;
    if (kind === "error") {
      const inner = isObject(message.Data) && isObject(message.Data.Data) ? message.Data.Data.ErrorCode : null;
      this.reported = String(inner ?? "unknown").slice(0, 40);
    }
    if (kind === "status") {
      const theirs = seconds(message.TimeStamp);
      this.clock = theirs === null ? null : { theirs, ours: Date.now() / 1000 };
      try {
        this.latest = readStatus(message.Status);
      } catch {
        this.latest = null;
      }
    }
    for (const w of [...this.waiting]) if (w.matches(kind, message)) w.settle(message);
  }

  /** The next message that `matches`, from now. */
  private next(matches: Waiter["matches"], ms: number): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new SdcpError("the connection closed"));
      const waiter: Waiter = {
        matches,
        settle: (message) => {
          clearTimeout(timer);
          this.waiting.delete(waiter);
          if (message instanceof SdcpError) reject(message);
          else resolve(message);
        },
      };
      const timer = setTimeout(() => waiter.settle(new SdcpError("no answer in time")), ms);
      this.waiting.add(waiter);
    });
  }

  /** Sends one command, once. The answer is what it carries, `Ack` included. */
  private async command(cmd: number, data: Json, ms = ANSWER_MS): Promise<Json> {
    const RequestID = randomUUID().replaceAll("-", "");
    const answer = this.next((kind, m) => kind === "response" && isObject(m.Data) && m.Data.RequestID === RequestID, ms);
    this.socket.send(JSON.stringify({
      Id: this.id,
      Data: { Cmd: cmd, Data: data, RequestID, MainboardID: this.board, TimeStamp: Math.floor(Date.now() / 1000), From: 0 },
      Topic: `sdcp/request/${this.board}`,
    }));
    const message = await answer;
    const inner = (message.Data as Json).Data;
    if (!isObject(inner) || !Number.isInteger(inner.Ack)) throw new SdcpError("an answer without an Ack");
    return inner;
  }

  private async asked(cmd: number, data: Json): Promise<Json> {
    const answer = await this.command(cmd, data);
    if (answer.Ack !== 0) throw new SdcpError(`command ${cmd} was refused with ${String(answer.Ack)}`);
    return answer;
  }

  /**
   * The answer to these two is a bare Ack, and what was asked for comes as a
   * report of its own. It is waited for from before the request goes out: a
   * report from earlier says how the printer was, not how it is.
   */
  private async report(cmd: number, kind: string): Promise<Json> {
    const report = this.next((k) => k === kind, ANSWER_MS);
    const [message] = await Promise.all([report, this.asked(cmd, {})]);
    return message;
  }

  async status(): Promise<Status> {
    return readStatus((await this.report(CMD.status, "status")).Status);
  }

  async attributes(): Promise<Attributes> {
    return readAttributes((await this.report(CMD.attributes, "attributes")).Attributes);
  }

  /** The ids of the prints it remembers. */
  async history(): Promise<string[]> {
    const { HistoryData } = await this.asked(CMD.history, {});
    if (!Array.isArray(HistoryData) || !HistoryData.every((id) => typeof id === "string")) {
      throw new SdcpError("a history that is not a list");
    }
    return HistoryData as string[];
  }

  /** The file each of these prints was of, by its id. */
  async tasks(ids: string[]): Promise<Map<string, Task>> {
    const { HistoryDetailList } = await this.asked(CMD.tasks, { Id: ids });
    const found = new Map<string, Task>();
    for (const task of Array.isArray(HistoryDetailList) ? HistoryDetailList : []) {
      if (!isObject(task) || typeof task.TaskId !== "string" || typeof task.TaskName !== "string") continue;
      found.set(task.TaskId, {
        name: baseName(task.TaskName), md5: String(task.MD5 ?? "").toLowerCase(),
        status: whole(task.TaskStatus), layer: whole(task.AlreadyPrintLayer), began: seconds(task.BeginTime),
      });
    }
    return found;
  }

  /** The files in its own storage, by name. It gives neither size nor date. */
  async files(): Promise<string[]> {
    const { FileList } = await this.asked(CMD.files, { Url: "/local" });
    if (!Array.isArray(FileList)) throw new SdcpError("a file list that is not a list");
    return FileList.filter(isObject).filter((f) => f.type === 1).map((f) => baseName(String(f.name ?? "")));
  }

  /** Drops a transfer of ours that was called off, so the printer is idle again. */
  async terminateTransfer(uuid: string, name: string): Promise<void> {
    await this.command(CMD.terminateTransfer, { Uuid: uuid, FileName: name });
  }

  /**
   * THE command. Sent once per call, and there is one caller
   * (src/lib/printing.ts), which never calls it again for the same start.
   *
   * An `SdcpError` out of here means the answer did not arrive. It does not
   * mean the printer did not start.
   *
   * The file is named by its whole path, as `files` lists it, which is how a
   * real printer has been started.
   */
  async startPrint(name: string): Promise<number> {
    const { Ack } = await this.command(CMD.start, { Filename: `/local/${name}`, StartLayer: 0 }, 15_000);
    return Ack as number;
  }
}

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The printer took a piece and said no, with the protocol's code if it gave one. */
export class PieceRefused extends Error {}

export type Transfer = { ip: string; file: FileHandle; name: string; size: number; md5: string; uuid: string };

/** How many pieces a file goes in. */
export const piecesOf = (size: number) => Math.ceil(size / PIECE);

/** One reused connection for a whole transfer. `destroy()` it afterwards. */
export const transferAgent = () => new Agent({ keepAlive: true, maxSockets: 1 });

/**
 * Sends piece `index` of the file. Only that much is read from the disk for it,
 * and nothing else is held. Not tried again when it fails: the caller says so.
 */
export async function sendPiece({ ip, file, name, size, md5, uuid }: Transfer, index: number, agent: Agent): Promise<number> {
  const offset = index * PIECE;
  const bytes = Buffer.alloc(Math.min(PIECE, size - offset));
  if ((await fill(file, bytes, offset)) < bytes.length) throw new Error("the stored sliced file is shorter than it was");

  const boundary = `----ppp${uuid}`;
  const field = (key: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  const before = Buffer.from(
    field("TotalSize", String(size)) + field("Uuid", uuid) + field("Offset", String(offset)) +
    field("Check", "1") + field("S-File-MD5", md5) +
    // `name` is made by this app (`printerFileName`), so there is no quote in it.
    `--${boundary}\r\nContent-Disposition: form-data; name="File"; filename="${name}"\r\n` +
    "Content-Type: application/octet-stream\r\n\r\n",
  );
  const after = Buffer.from(`\r\n--${boundary}--\r\n`);

  const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({
      host: ip, port: PORT, path: "/uploadFile/upload", method: "POST", agent,
      signal: AbortSignal.timeout(PIECE_MS),
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": before.length + bytes.length + after.length,
      },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (part: string) => { if (body.length < 10_000) body += part; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.write(before);
    req.write(bytes);
    req.end(after);
  });

  let answer: unknown = null;
  try {
    answer = JSON.parse(body);
  } catch {
    // Said below.
  }
  if (status !== 200 || !isObject(answer) || answer.success !== true) {
    const code = isObject(answer) ? JSON.stringify(answer.messages ?? answer.code ?? null).slice(0, 200) : "";
    throw new PieceRefused(`status ${status} ${code}`);
  }
  return offset + bytes.length;
}
