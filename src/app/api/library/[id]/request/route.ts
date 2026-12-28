import { jsonBody, ok, storyResource, withActor } from "@/lib/api";
import { libraryIdOr400, requestFromLibrary } from "@/lib/library";
import { getStory } from "@/lib/stories";

/**
 * "Request this": the wish an upload carries, without the file. What comes
 * back is an ordinary `Requested` ticket with its own copy of the model.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(async (request, actor, params) => {
  const id = libraryIdOr400(params.id);
  const opened = await requestFromLibrary(actor, id, await jsonBody(request));
  return ok({ story: await storyResource(await getStory(actor, opened.id), actor) }, 201);
});
