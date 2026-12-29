import { jsonBody, ok, storyResource, withOperatorToken } from "@/lib/api";
import { approveRequest, only, ticketId } from "@/lib/operator";
import { getStory } from "@/lib/stories";

/** Requested to Accepted, and no other step. Again, it changes nothing. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, params) => {
  const id = ticketId(params.id);
  only(await jsonBody(request), []);
  const moved = await approveRequest(actor, id);
  return ok({ request: await storyResource(await getStory(actor, id), actor), moved });
});
