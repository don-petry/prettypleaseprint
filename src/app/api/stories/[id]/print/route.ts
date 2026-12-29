import { jsonBody, ok, withActor } from "@/lib/api";
import { printState, printStateNow, startPrint } from "@/lib/printing";
import { storyIdOr400 } from "@/lib/stories";

/**
 * Starting a ticket's sliced file, and how that is going.
 *
 * 202, because sending the file takes minutes and the answer does not wait for
 * it. A GET also asks the printer about a start it never answered.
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
    await startPrint(actor, storyId, await jsonBody(request));
    return ok(await printState(actor, storyId), 202);
  },
  { admin: true },
);
