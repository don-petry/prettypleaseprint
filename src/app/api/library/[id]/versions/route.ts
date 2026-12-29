import { jsonBody, libraryResourceInFull, ok, withActor } from "@/lib/api";
import { libraryIdOr400, putBackLibraryVersion } from "@/lib/library";

/**
 * Putting an earlier file back, which makes a version. What there is to choose
 * from is on the entry itself.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(
  async (request, actor, params) => {
    const id = libraryIdOr400(params.id);
    const { version, note } = await jsonBody(request);
    return ok({ model: libraryResourceInFull(await putBackLibraryVersion(actor, id, version, note), actor) });
  },
  { admin: true },
);
