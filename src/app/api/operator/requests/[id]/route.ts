import { ok, storyResource, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { printerConfigured } from "@/lib/printer-address";
import { slicedState } from "@/lib/sliced";
import { getStory } from "@/lib/stories";

/** One ticket, and the model and sliced file on it. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withOperatorToken<{ id: string }>(async (_request, actor, { id }) => {
  const story = await getStory(actor, ticketId(id));
  return ok({
    request: await storyResource(story, actor),
    files: printerConfigured() ? await slicedState(actor, story.id) : null,
  });
});
