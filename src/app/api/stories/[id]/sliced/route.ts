import { jsonBody, ok, withActor } from "@/lib/api";
import { openSlicedUpload, slicedState } from "@/lib/sliced";
import { storyIdOr400 } from "@/lib/stories";

/** The sliced file on a ticket, and opening an upload of another. Admins only. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(
  async (_request, actor, { id }) => ok(await slicedState(actor, storyIdOr400(id))),
  { admin: true },
);

export const POST = withActor<{ id: string }>(
  async (request, actor, { id }) => {
    const answer = await openSlicedUpload(actor, storyIdOr400(id), await jsonBody(request));
    return ok(answer, answer.upload ? 201 : 200);
  },
  { admin: true },
);
