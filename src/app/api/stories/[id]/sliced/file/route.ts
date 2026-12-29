import { Readable } from "node:stream";

import { fail, withActor } from "@/lib/api";
import { slicedForAdmin } from "@/lib/sliced";
import { openModel } from "@/lib/storage";
import { storyIdOr400 } from "@/lib/stories";

/** The sliced file itself, for an admin to open in a slicer before checking it. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(
  async (_request, actor, { id }) => {
    const sliced = await slicedForAdmin(actor, storyIdOr400(id));
    const file = await openModel(sliced.storageKey);
    if (!file) return fail(502, "The sliced file could not be read.");
    // A header holds Latin-1, and the name may not be.
    const ascii = sliced.filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(Readable.toWeb(file.stream) as ReadableStream<Uint8Array>, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(file.size),
        "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(sliced.filename)}`,
        "cache-control": "private, no-store",
      },
    });
  },
  { admin: true },
);
