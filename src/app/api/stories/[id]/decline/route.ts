import { jsonBody, ok, storyResource, withActor } from "@/lib/api";
import { declineStory, getStory, storyIdOr400 } from "@/lib/stories";

/**
 * Say no. Terminal, and only reachable from `Requested` — once the printer
 * owner has said yes, saying no is a conversation, not a state change. A
 * decline from anywhere else is 403, carrying the sentence that says why.
 *
 * `reason` is optional, and so is the body: a bare POST declines without one.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(
  async (request, actor, { id }) => {
    const storyId = storyIdOr400(id);
    const { reason } = await jsonBody(request);
    const done = await declineStory(actor, storyId, reason);
    return ok({
      story: await storyResource(await getStory(actor, storyId), actor),
      moved: { from: done.from, to: done.to },
      notified: done.uploaderName,
    });
  },
  { admin: true },
);
