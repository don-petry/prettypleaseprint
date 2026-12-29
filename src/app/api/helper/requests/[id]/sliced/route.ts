import { jsonBody, ok, withRequestToken } from "@/lib/api";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";
import { openSlicedUpload, slicedState } from "@/lib/sliced";
import { storyIdOr400 } from "@/lib/stories";

/**
 * Attaching a sliced file to an accepted request, for a slicing script. There
 * is no route here to check one, to confirm the printer or to start it.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken<{ id: string }>(async (_request, { id }) =>
  ok(await slicedState(REQUEST_TOKEN_ACTOR, storyIdOr400(id))));

export const POST = withRequestToken<{ id: string }>(async (request, { id }) => {
  const answer = await openSlicedUpload(REQUEST_TOKEN_ACTOR, storyIdOr400(id), await jsonBody(request));
  return ok(answer, answer.upload ? 201 : 200);
});
