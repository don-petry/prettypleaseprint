import { createHash } from "node:crypto";

import { fail, withActor } from "@/lib/api";
import { libraryFile, libraryIdOr400 } from "@/lib/library";
import { pictureOf } from "@/lib/library-picture";

/**
 * A still picture of a library entry, for its card.
 *
 * Behind the same check as the model itself. The browser may keep a copy but
 * has to ask before showing it again, so an entry retired since is a 404 here
 * the next time, and not a picture out of a cache.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(async (request, actor, params) => {
  const entry = await libraryFile(actor, libraryIdOr400(params.id));
  const picture = await pictureOf(entry.storageKey).catch((error) => {
    console.error("[library] no picture of", entry.storageKey, error);
    return null;
  });
  // 502, as for the model: the entry is there, and its file should be.
  if (!picture) return fail(502, "The model’s file could not be read.");
  if (picture === "none") return fail(404, "There is no picture of that model.");
  if (picture === "busy") return fail(503, "Too much is being read at once. Try again in a moment.");

  const etag = `"${createHash("sha256").update(picture).digest("base64url").slice(0, 22)}"`;
  const headers = { "cache-control": "private, no-cache", etag };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(picture as BodyInit, {
    headers: { ...headers, "content-type": "image/png", "content-length": String(picture.length) },
  });
});
