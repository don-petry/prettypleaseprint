import { jsonBody, libraryResource, libraryResourceInFull, ok, withActor } from "@/lib/api";
import {
  getLibraryEntry,
  libraryEntryInFull,
  libraryIdOr400,
  setLibraryRetired,
  updateLibraryEntry,
} from "@/lib/library";
import { StoryProblem } from "@/lib/stories";

/**
 * One entry, and the admins' changes to it. Its file is replaced at `model`,
 * and an earlier one put back at `versions`; an admin reads here what there is.
 *
 * There is no DELETE. Retiring is the way off the shelf and it can be undone;
 * see `src/lib/library.ts`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(async (_request, actor, params) => {
  const id = libraryIdOr400(params.id);
  return ok(
    actor.role === "admin"
      ? libraryResourceInFull(await libraryEntryInFull(actor, id), actor)
      : libraryResource(await getLibraryEntry(actor, id), actor),
  );
});

export const PATCH = withActor<{ id: string }>(
  async (request, actor, params) => {
    const id = libraryIdOr400(params.id);
    const body = await jsonBody(request);
    if (body.retired !== undefined && typeof body.retired !== "boolean") {
      throw new StoryProblem(400, "`retired` is true or false.");
    }
    await updateLibraryEntry(actor, id, body);
    if (typeof body.retired === "boolean") await setLibraryRetired(actor, id, body.retired);
    return ok({ model: libraryResourceInFull(await libraryEntryInFull(actor, id), actor) });
  },
  { admin: true },
);
