import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { only, ticketId } from "@/lib/operator";
import { printState, printStateNow, startAnswer, startPrint } from "@/lib/printing";
import { START_UNDER_WAY } from "@/lib/scope";

/**
 * Starting the sliced file named, and how that is going. `requestId` makes
 * asking twice safe: under the same one the answer is the start there is, 202
 * while it is under way and 200 once it has ended.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withOperatorToken<{ id: string }>(async (_request, actor, { id }) =>
  ok(await printStateNow(actor, ticketId(id))), { printer: true });

export const POST = withOperatorToken<{ id: string }>(async (request, actor, params) => {
  const id = ticketId(params.id);
  const start = await startAnswer(await startPrint(actor, id, only(await jsonBody(request), ["sha256", "requestId"])));
  const underWay = (START_UNDER_WAY as readonly string[]).includes(start.state);
  // This start, which need not be the newest one any more.
  return ok({ ...(await printState(actor, id)), start }, underWay ? 202 : 200);
}, { printer: true });
