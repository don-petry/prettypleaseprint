import { Readable } from "node:stream";

import { fail, libraryResourceInFull, ok, withActor } from "@/lib/api";
import { libraryFile, libraryIdOr400 } from "@/lib/library";
import { replaceFromForm } from "@/lib/library-upload";
import { openModel } from "@/lib/storage";

/**
 * The bytes of a library entry, for the viewer and for a download, and the
 * admins' way to replace them.
 *
 * A route of its own rather than a case in `/api/models/[id]`, where one
 * number would then mean a ticket or an entry depending on something else.
 * A download is not written to the trail: these are offered to everyone who
 * can ask.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(async (_request, actor, params) => {
  const entry = await libraryFile(actor, libraryIdOr400(params.id));
  const file = await openModel(entry.storageKey);
  // 502, as for a ticket: the entry is there, and its file should be.
  if (!file) {
    console.error("[library] an entry names a file that is not on disk", entry.storageKey);
    return fail(502, "The model’s file could not be read.");
  }
  return new Response(Readable.toWeb(file.stream) as ReadableStream<Uint8Array>, {
    headers: {
      "content-type": entry.mimeType || "application/octet-stream",
      "content-length": String(file.size),
      "content-disposition": `attachment; filename="${entry.filename}"`,
      "cache-control": "private, no-store",
    },
  });
});

/** Refused by role before the body is read, as adding is. */
export const PUT = withActor<{ id: string }>(
  async (request, actor, params) =>
    ok({ model: libraryResourceInFull(await replaceFromForm(actor, libraryIdOr400(params.id), request), actor) }),
  { admin: true },
);
