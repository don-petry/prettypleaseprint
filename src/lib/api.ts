import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";

import { currentUser, stillActor } from "@/lib/authz";
import { storedSize } from "@/lib/build-volume";
import { storyRef, type Actor } from "@/lib/scope";
import { resinEstimate, type ResinSettings } from "@/lib/resin";
import { effectiveSettings, resinSettings } from "@/lib/settings";
import { StoryProblem, type CommentRow, type StoryRow } from "@/lib/stories";
import type { LibraryEntryInFull, LibraryRow } from "@/lib/library";
import { REQUEST_TOKEN_HEADER, isToken, requestToken } from "@/lib/request-token";
import { OPERATOR_TOKEN_HEADER, operatorToken } from "@/lib/operator-token";
import { operatorActor } from "@/lib/operator";
import { cameraConfigured } from "@/lib/camera-source";
import { printerConfigured } from "@/lib/printer-address";
import { trustedSourceLink } from "@/lib/import-source";
import type { Prisma } from "@prisma/client";

/**
 * The JSON API's boundary.
 *
 * Route handlers under `/api` are not pages, and three things have to work
 * differently for them. All three live here rather than being remembered
 * fourteen times.
 *
 * **1. Refusals are answers, not redirects.** Middleware deliberately never
 * redirects `/api/*` — a caller with no session needs a 401 with a body it
 * can parse, not a 307 to an HTML sign-in page. That means every handler owes
 * its own authorisation check, and `withActor` is how it pays.
 *
 * **2. The API says 403 where a page says 404.** Everywhere else in this app
 * an admin-only surface answers 404, because a 403 would confirm the route
 * exists. That reasoning does not survive publishing an OpenAPI document:
 * `/api/stories/{id}/advance` is listed at `/api/openapi.json` and rendered at
 * `/docs`, so its existence is already public and a 404 would be theatre —
 * worse than theatre, because it would tell an honest client that their
 * ticket had vanished when the truth is that they are not the printer owner.
 * Existence of a *ticket* is still hidden: an unauthorised read is 404, via
 * `storyScope`, exactly as before.
 *
 * **3. CSRF.** The app's model is Better Auth's — `SameSite=Lax` on the
 * session cookie, plus an Origin check — and this keeps to it. Any request
 * that changes something is refused if it arrives with an `Origin` header
 * naming somewhere other than this deployment. A browser always sends that
 * header on a cross-site write, so a hostile page cannot drive the API even
 * if the cookie somehow rode along; a script that is not a browser sends no
 * Origin at all and is allowed through, which is what makes `curl` and the
 * bearer token useful.
 */

const appOrigin = () => {
  try {
    return new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3000").origin;
  } catch {
    return "http://localhost:3000";
  }
};

/** The error envelope the upload route has always used. One shape, everywhere. */
export const fail = (status: number, error: string) =>
  NextResponse.json({ error }, { status });

export const ok = <T>(data: T, status = 200) => NextResponse.json(data, { status });

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Refuse a write that a browser sent from somewhere else.
 *
 * Absent is fine — that is `curl`, or a same-origin GET. Present and wrong is
 * not, and no legitimate caller produces it.
 */
function crossOrigin(request: Request): boolean {
  if (!WRITES.has(request.method)) return false;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  return origin !== appOrigin();
}

type Handler<P> = (
  request: Request,
  actor: Actor,
  params: P,
) => Promise<Response> | Response;

/**
 * Next generates a type check per route asserting the handler's second
 * parameter accepts `{ params: Promise<…> }` — required, even on a route with
 * no dynamic segment. Declaring it optional here made `npm run typecheck`
 * fail on every paramless route, which is the build catching a genuine
 * mismatch rather than a nuisance.
 */
type Context<P> = { params: Promise<P> };

type Options = {
  /** Refuse anyone but the printer owner, with 403. */
  admin?: boolean;
  /**
   * A page asks this by itself for as long as it is open, so it does not count
   * as somebody using the app: the session runs out as if it was not asked.
   */
  byItself?: boolean;
};

/**
 * Wrap a route handler with the four things every one of them needs: the
 * Origin check, a session, the role gate, and turning a `StoryProblem` into
 * the status code it is carrying.
 *
 * Anything that is *not* a `StoryProblem` is a bug. It is logged and answered
 * 500 with a fixed sentence — never the message, never a stack. Malformed
 * input returning a stack trace is its own finding (`A05-stacktrace`).
 */
export function withActor<P = Record<string, string>>(
  handler: Handler<P>,
  options: Options = {},
) {
  return async (request: Request, context: Context<P>): Promise<Response> => {
    if (crossOrigin(request)) {
      return fail(403, "Cross-origin writes are refused.");
    }

    const actor = options.byItself ? await stillActor(request.headers) : await currentUser();
    if (!actor) return fail(401, "Sign in first.");

    if (options.admin && actor.role !== "admin") {
      return fail(403, "Only the printer owner can do that.");
    }

    return answer(request, context, (params) => handler(request, actor, params));
  };
}

/** The handler's own answer, or its refusal as one. Shared by both wrappers. */
async function answer<P>(
  request: Request,
  context: Context<P>,
  handle: (params: P) => Promise<Response> | Response,
): Promise<Response> {
  try {
    // Optional at runtime even though the type is not: a route with no
    // dynamic segment is called with nothing to unwrap.
    return await handle(((await context?.params) ?? {}) as P);
  } catch (error) {
    if (error instanceof StoryProblem) return fail(error.status, error.message);
    console.error(`[api] ${request.method} ${new URL(request.url).pathname}`, error);
    return fail(500, "Something went wrong at our end.");
  }
}

/**
 * `withActor` for the routes under `/api/helper`, which take the request token
 * and nothing else. A session is worth nothing here, an admin's included, and
 * the handler is given no actor: there is nobody.
 *
 * With no token configured the answer is 404 to everybody, before anything
 * else is looked at, as it is on an instance that never heard of this.
 */
export function withRequestToken<P = Record<string, string>>(
  handler: (request: Request, params: P) => Promise<Response> | Response,
) {
  return async (request: Request, context: Context<P>): Promise<Response> => {
    const token = requestToken();
    if (token === null) return fail(404, "Not found.");
    if (crossOrigin(request)) return fail(403, "Cross-origin writes are refused.");
    if (!isToken(token, request.headers.get(REQUEST_TOKEN_HEADER))) {
      return fail(401, "This needs the request token.");
    }
    return answer(request, context, (params) => handler(request, params));
  };
}

/**
 * `withActor` for the routes under `/api/operator`, which take the operator
 * token and nothing else: no session, and not the request token.
 *
 * The handler is given an actor all the same, because somebody told the tool to
 * do this: the active admin whose id is in `X-On-Behalf-Of`. So it goes through
 * the same functions, and the same checks, as that admin's own browser does.
 * `via` on it puts the token's name beside theirs on every audit row.
 *
 * With `printer` or `camera`, it is a 404 on an instance without one, before
 * anything that was sent is looked at.
 */
export function withOperatorToken<P = Record<string, string>>(handler: Handler<P>, options: { printer?: boolean; camera?: boolean } = {}) {
  return withOperatorTokenAlone<P>(async (request, params) => handler(request, await operatorActor(request), params), options);
}

/** The same with nobody named, for the list of who can be. */
export function withOperatorTokenAlone<P = Record<string, string>>(
  handler: (request: Request, params: P) => Promise<Response> | Response, { printer = false, camera = false } = {},
) {
  return async (request: Request, context: Context<P>): Promise<Response> => {
    const token = operatorToken();
    if (token === null || (printer && !printerConfigured()) || (camera && !cameraConfigured())) return fail(404, "Not found.");
    if (crossOrigin(request)) return fail(403, "Cross-origin writes are refused.");
    if (!isToken(token, request.headers.get(OPERATOR_TOKEN_HEADER))) {
      return fail(401, "This needs the operator token.");
    }
    return answer(request, context, (params) => handler(request, params));
  };
}

/** Query parameters held to a schema, or a 400 that names the one at fault. */
export function queryOr400<T>(request: Request, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new StoryProblem(400, `${issue?.path.join(".") || "query"}: ${issue?.message ?? "not a valid filter."}`);
}

/**
 * Read a JSON body, tolerantly.
 *
 * An empty body is `{}` rather than an error: several of these endpoints take
 * no arguments at all, and making `POST /advance` fail without a literal `{}`
 * would be a papercut for every caller with nothing to say. A body that is
 * present and not JSON is still refused — that is a caller who meant
 * something and got it wrong.
 */
export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new StoryProblem(400, "The body must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof StoryProblem) throw error;
    throw new StoryProblem(400, "That body is not valid JSON.");
  }
}

// ---------------------------------------------------------------------------
// What goes on the wire
// ---------------------------------------------------------------------------

/**
 * A story, as the API describes it.
 *
 * The one thing worth saying about this function is what it does not do:
 * there is no spread of the database row anywhere in it. Every field is named,
 * so a column added to the schema tomorrow — a private note, a cost, a
 * supplier reference — does not appear on the wire because somebody forgot to
 * exclude it. `storageKey` is the standing example: it is the object's name in
 * the bucket and it has never been anybody's business but the server's.
 *
 * `file.url` is the download route, not a signed storage URL. The bytes are
 * proxied through the app on purpose — see `src/app/api/models/[id]/route.ts`.
 *
 * `file.mesh` is for the admins, as the note on the ticket is, so every caller
 * says who is reading. It is left out for anyone else.
 *
 * `estimate` is worked out from the owner's settings as they are now, which is
 * why this reads them.
 */
export async function storyResource(story: StoryRow, reader: Reader) {
  return describeStory(story, reader, resinSettings(await effectiveSettings()));
}

/** Many of them, on one reading of the settings. */
export async function storyResources(stories: StoryRow[], reader: Reader) {
  const resin = resinSettings(await effectiveSettings());
  return stories.map((story) => describeStory(story, reader, resin));
}

/** Whoever the answer goes to: a person, or the request token. */
type Reader = { role: string };

/** What was found in the mesh. Null inside `mesh` for one from before it was looked at. */
function meshFor(
  reader: Reader,
  row: Pick<StoryRow, "meshOpenEdges" | "meshSharedEdges" | "meshFlippedEdges" | "meshUnchecked">,
) {
  if (reader.role !== "admin") return {};
  return {
    mesh: {
      openEdges: row.meshOpenEdges,
      sharedEdges: row.meshSharedEdges,
      flippedEdges: row.meshFlippedEdges,
      unchecked: row.meshUnchecked,
    },
  };
}

function describeStory(story: StoryRow, reader: Reader, resin: ResinSettings) {
  return {
    id: story.id,
    ref: storyRef(story.id),
    title: story.title,
    status: story.status,
    flagged: story.flagged,
    flagReason: story.flagReason,
    declineReason: story.declineReason,
    quantity: story.quantity,
    priority: story.priority,
    material: story.material,
    color: {
      name: story.colorName,
      hex: story.colorHex,
      // Tickets filed before swatches had a style carry none; the hex is it.
      style: story.colorStyle ?? story.colorHex,
      mode: story.colorMode,
    },
    tip: story.tip,
    note: story.note,
    file: {
      filename: story.filename,
      size: story.fileSize,
      mimeType: story.mimeType,
      dims: story.dims,
      sizeMm: storedSize(story),
      volumeMm3: story.volumeMm3,
      volumeRangeMm3:
        story.volumeMinMm3 === null || story.volumeMaxMm3 === null
          ? null
          : { min: story.volumeMinMm3, max: story.volumeMaxMm3 },
      volumeUnknown: story.volumeUnknown,
      ...meshFor(reader, story),
      url: `/api/models/${story.id}`,
    },
    estimate: resinEstimate(story, resin),
    // Where the model was imported from, or null for an upload. Passed through
    // `trustedSourceLink` rather than emitted raw: it is a link somebody will
    // follow, so it leaves only if it is one this app could have written.
    source: trustedSourceLink(story.sourceUrl)?.href ?? null,
    uploader: {
      id: story.uploader.id,
      name: story.uploader.name,
      initials: story.uploader.initials,
    },
    commentCount: story._count.comments,
    createdAt: story.createdAt.toISOString(),
    updatedAt: story.updatedAt.toISOString(),
    modelPageUrl: story.modelPageUrl,
  };
}

/** A library entry, field by field for the same reason. */
export function libraryResource(entry: LibraryRow, reader: Reader) {
  return {
    id: entry.id,
    title: entry.title,
    designer: entry.designer,
    license: entry.license,
    source: entry.sourceUrl,
    retired: entry.retiredAt !== null,
    file: {
      filename: entry.filename,
      size: entry.fileSize,
      mimeType: entry.mimeType,
      dims: entry.dims,
      ...meshFor(reader, entry),
      url: `/api/library/${entry.id}/model`,
    },
    // The pages a person would open, so a search result can link to them.
    page: `/library/${entry.id}`,
    requestPage: `/library/${entry.id}/request`,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
  };
}

/**
 * The entry with its files, for an admin or the request token. `sha256` is of
 * the current one as it is on the disk, and null if it cannot be read.
 */
export function libraryResourceInFull(entry: LibraryEntryInFull, reader: Reader) {
  return {
    ...libraryResource(entry, reader),
    sha256: entry.sha256,
    version: entry.version,
    versions: entry.versions.map(({ version, createdAt, note, sha256 }) => ({
      version, createdAt: createdAt.toISOString(), note, sha256,
    })),
  };
}

export function commentResource(comment: CommentRow) {
  return {
    id: comment.id,
    storyId: comment.storyId,
    ref: storyRef(comment.storyId),
    body: comment.body,
    author: {
      id: comment.author.id,
      name: comment.author.name,
      initials: comment.author.initials,
      role: comment.author.role,
    },
    createdAt: comment.createdAt.toISOString(),
  };
}

export type NotificationRow = Prisma.NotificationGetPayload<{
  select: { id: true; storyId: true; text: true; read: true; createdAt: true };
}>;

export function notificationResource(n: NotificationRow) {
  return {
    id: n.id,
    storyId: n.storyId,
    // Null when the story it referred to has been withdrawn — the notification
    // survives the ticket, so the reference has to be allowed to go missing.
    ref: n.storyId === null ? null : storyRef(n.storyId),
    text: n.text,
    read: n.read,
    createdAt: n.createdAt.toISOString(),
  };
}
