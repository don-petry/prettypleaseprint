import "server-only";
import { randomUUID } from "node:crypto";
import { request as overHttp, type IncomingMessage } from "node:http";
import { request as overHttps } from "node:https";

import { stillActor } from "@/lib/authz";
import { cameraConfigured, cameraSource, viewMinutes } from "@/lib/camera-source";
import { readLiveStart } from "@/lib/mp4";
import { relay } from "@/lib/relay";
import type { Actor } from "@/lib/scope";
import { effectiveSettings } from "@/lib/settings";
import { StoryProblem } from "@/lib/stories";

/**
 * Watching the printer, live.
 *
 * The camera belongs to a restreamer (go2rtc) that only this server talks to.
 * What it has is passed on in one of two ways:
 *
 *  - **Video**: one MP4 without an end, that the page feeds to a <video>. One
 *    connection from the browser is one to the camera, so when either closes, so
 *    does the other.
 *  - **Stills**, one after another, for a browser that cannot be fed like that
 *    and for a camera whose video does not come.
 *
 * Whoever watches has a *view*, and every request names it. It is what is
 * counted, per person and in all, and what runs out: a page somebody forgot
 * about would otherwise keep a camera, and the printer behind it, busy all
 * night. Then the page asks whether they are still there, and a yes is a new one.
 *
 * Views are held in memory, on `globalThis` for the reason `upload-slots.ts` is.
 * After a restart there are none, and a page that asks for its old one is told
 * that it is over, which it is.
 */

const VIEWS_PER_PERSON = 2;
const VIEWS_IN_ALL = 6;
/** Without a video and without a request for this long, whoever it was has gone. */
const LAPSED_MS = 15_000;
/** For the camera to be switched on, connected and at its first whole picture. */
const START_MS = 20_000;
/** Between two parts of a video that is running. */
const SILENT_MS = 15_000;
const STILL_MS = 12_000;
/** Between two stills of one view. Each is work for the restreamer. */
const STILL_EVERY_MS = 1_000;
const MAX_START_BYTES = 4 * 1024 * 1024;
const MAX_STILL_BYTES = 8 * 1024 * 1024;

type View = { id: string; userId: string; ends: Date; seen: number; stillAt: number; stop: (() => void) | null };
const KEY = Symbol.for("ppp.camera-views");
const holder = globalThis as unknown as Record<symbol, Map<string, View> | undefined>;
const views = (holder[KEY] ??= new Map());

const problem = (status: number, message: string) => new StoryProblem(status, message);
const silent = () => problem(502, "The camera is not answering.");

/** Members may, unless the owner keeps it to the admins: a camera sees more of a room than the printer. */
export async function mayWatch(actor: Pick<Actor, "role">): Promise<boolean> {
  return cameraConfigured() && (actor.role === "admin" || !(await effectiveSettings()).cameraAdminsOnly.value);
}

async function assertMayWatch(actor: Actor): Promise<void> {
  if (!cameraConfigured()) throw problem(404, "Not found.");
  if (!(await mayWatch(actor))) throw problem(403, "Only the printer owner can watch the camera.");
}

function close(view: View): void {
  views.delete(view.id);
  view.stop?.();
}

export async function openView(actor: Actor) {
  await assertMayWatch(actor);
  const now = Date.now();
  for (const view of views.values()) {
    if (view.ends.getTime() <= now || (!view.stop && view.seen + LAPSED_MS < now)) close(view);
  }
  if ([...views.values()].filter((v) => v.userId === actor.id).length >= VIEWS_PER_PERSON) {
    throw problem(429, "You are watching in other windows already. Close one of them first.");
  }
  if (views.size >= VIEWS_IN_ALL) throw problem(503, "Too many people are watching at the moment. Try again in a while.");
  const view: View = {
    id: randomUUID(), userId: actor.id, ends: new Date(now + viewMinutes() * 60_000), seen: now, stillAt: 0, stop: null,
  };
  views.set(view.id, view);
  return { id: view.id, endsAt: view.ends.toISOString() };
}

/** Somebody else's is over as well, as far as this person is concerned. */
export async function viewOf(actor: Actor, id: string): Promise<View> {
  await assertMayWatch(actor);
  const view = views.get(id);
  if (!view || view.userId !== actor.id || view.ends <= new Date()) throw problem(410, "That view is over. Open another.");
  view.seen = Date.now();
  return view;
}

export function endView(actor: Actor, id: string): void {
  if (!cameraConfigured()) throw problem(404, "Not found.");
  const view = views.get(id);
  if (view?.userId === actor.id) close(view);
}

/**
 * Asks the restreamer for something. Nobody but the environment says where that
 * is; node's own client follows no redirect, and with no agent each request has
 * a connection of its own, which is closed with it.
 */
function ask(path: string, search: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage> {
  const source = cameraSource()!;
  const url = new URL(path, source.base);
  url.search = new URLSearchParams({ src: source.stream, ...search }).toString();
  return new Promise((resolve, reject) => {
    (url.protocol === "https:" ? overHttps : overHttp)(url, {
      agent: false, signal, headers: source.authorization ? { authorization: source.authorization } : {},
    }, (answer) => {
      if (answer.statusCode === 200) return resolve(answer);
      answer.destroy();
      reject(new Error(`the restreamer answered ${answer.statusCode}`));
    }).on("error", reject).end();
  });
}

/** Runs it, for at most `ms`. Whatever goes wrong with the camera is said in one way. */
async function patiently<T>(view: View, request: Request, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  view.stop?.();
  const own = new AbortController();
  const late = setTimeout(() => own.abort(), ms);
  const stop = () => own.abort();
  view.stop = stop;
  try {
    return await work(AbortSignal.any([request.signal, own.signal]));
  } catch (error) {
    if (view.stop === stop) view.stop = null;
    // The address may be in this one, and the log is the server's own.
    if (!request.signal.aborted) console.error("[camera]", error);
    throw silent();
  } finally {
    clearTimeout(late);
  }
}

/** Reads until `enough` says so, and leaves the rest where it is. */
function readUntil<T>(from: IncomingMessage, most: number, enough: (soFar: Buffer) => T | null): Promise<{ soFar: Buffer; found: T }> {
  return new Promise((resolve, reject) => {
    let soFar = Buffer.alloc(0);
    const take = (part: Buffer) => {
      soFar = Buffer.concat([soFar, part]);
      const found = enough(soFar);
      if (found === null && soFar.length <= most) return;
      from.pause();
      from.off("data", take).off("close", broken).off("error", reject);
      if (found === null) reject(new Error("the restreamer sent something else than was asked for"));
      else resolve({ soFar, found });
    };
    const broken = () => reject(new Error("the restreamer broke off"));
    from.on("data", take).on("close", broken).on("error", reject);
  });
}

/**
 * The video. Its beginning is read here first: that it is one picture track and
 * no sound, and what the browser has to be told about it.
 */
export async function liveVideo(actor: Actor, id: string, request: Request): Promise<Response> {
  const view = await viewOf(actor, id);
  const { from, soFar, codec, stop } = await patiently(view, request, START_MS, async (signal) => {
    const stop = view.stop;
    const from = await ask("api/stream.mp4", { video: "h264" }, signal);
    try {
      const { soFar, found } = await readUntil(from, MAX_START_BYTES, readLiveStart);
      if (typeof found === "string") throw new Error(`the restreamer’s video will not do: ${found}`);
      return { from, soFar, codec: found.codec, stop };
    } catch (error) {
      from.destroy();
      throw error;
    }
  });
  // From here on it is `relay` that closes it, and `view.stop` that tells it to.
  const own = new AbortController();
  const end = () => own.abort();
  if (view.stop !== stop || !views.has(view.id)) end();
  else view.stop = end;
  const body = relay(from, {
    allowed: async () => {
      const now = await stillActor(request.headers);
      return now?.id === actor.id && await mayWatch(now);
    },
    signal: AbortSignal.any([request.signal, own.signal]),
    end: view.ends,
    silentMs: SILENT_MS,
    ended: () => {
      view.seen = Date.now();
      if (view.stop === end) view.stop = null;
    },
  }, soFar);
  return new Response(body, { headers: {
    "content-type": `video/mp4; codecs="${codec}"`,
    "cache-control": "private, no-store",
    // For nginx, which would otherwise read ahead of a slow browser, onto its disk.
    "x-accel-buffering": "no",
  } });
}

/** One picture, as it is now. */
export async function stillPicture(actor: Actor, id: string, request: Request): Promise<Response> {
  const view = await viewOf(actor, id);
  if (view.stillAt + STILL_EVERY_MS > Date.now()) throw problem(429, "One picture a second is enough.");
  view.stillAt = Date.now();
  const picture = await patiently(view, request, STILL_MS, async (signal) => {
    const from = await ask("api/frame.jpeg", {}, signal);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of from as AsyncIterable<Buffer>) {
      parts.push(part);
      size += part.length;
      if (size > MAX_STILL_BYTES) throw new Error("the restreamer’s picture is too large");
    }
    const bytes = Buffer.concat(parts, size);
    if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(size - 2) !== 0xffd9) throw new Error("the restreamer’s picture is not a whole JPEG");
    return bytes;
  });
  view.stop = null;
  view.seen = Date.now();
  return new Response(new Uint8Array(picture), {
    headers: { "content-type": "image/jpeg", "content-length": String(picture.length), "cache-control": "private, no-store" },
  });
}
