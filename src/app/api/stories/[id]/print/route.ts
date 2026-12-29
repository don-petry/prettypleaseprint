import { jsonBody, ok, withActor } from "@/lib/api";
import { printState, printStateNow, startAnswer, startPrint } from "@/lib/printing";
import { START_UNDER_WAY } from "@/lib/scope";
import { storyIdOr400 } from "@/lib/stories";

/**
 * Starting a ticket's sliced file, and how that is going.
 *
 * 202, because sending the file takes minutes and the answer does not wait for
 * it. A GET also asks the printer about a start it never answered.
 *
 * With a `requestId`, asking again gives the start there is under that name, and
 * 200 once that has ended, as `/api/operator` does.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(
  async (_request, actor, { id }) => ok(await printStateNow(actor, storyIdOr400(id))),
  { admin: true },
);

export const POST = withActor<{ id: string }>(
  async (request, actor, { id }) => {
    const storyId = storyIdOr400(id);
    const body = await jsonBody(request);
    const start = await startAnswer(await startPrint(actor, storyId, body));
    const ended = !(START_UNDER_WAY as readonly string[]).includes(start.state);
    return ok({ ...(await printState(actor, storyId)), start }, typeof body.requestId === "string" && ended ? 200 : 202);
  },
  { admin: true },
);
