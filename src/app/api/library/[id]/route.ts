import { jsonBody, libraryResource, ok, withActor } from "@/lib/api";
import { getLibraryEntry, libraryIdOr400, setLibraryRetired, updateLibraryEntry } from "@/lib/library";
import { StoryProblem } from "@/lib/stories";

/**
 * One entry, and the admins' changes to it.
 *
 * There is no DELETE. Retiring is the way off the shelf and it can be undone;
 * see `src/lib/library.ts`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(async (_request, actor, params) =>
  ok(libraryResource(await getLibraryEntry(actor, libraryIdOr400(params.id)), actor)),
);

export const PATCH = withActor<{ id: string }>(
  async (request, actor, params) => {
    const id = libraryIdOr400(params.id);
    const body = await jsonBody(request);
    if (body.retired !== undefined && typeof body.retired !== "boolean") {
      throw new StoryProblem(400, "`retired` is true or false.");
    }
    let entry = await updateLibraryEntry(actor, id, body);
    if (typeof body.retired === "boolean") entry = await setLibraryRetired(actor, id, body.retired);
    return ok({ model: libraryResource(entry, actor) });
  },
  { admin: true },
);
