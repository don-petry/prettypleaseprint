import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { openSlicedUpload, slicedState } from "@/lib/sliced";

/** The sliced file on a ticket, and opening an upload of another. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withOperatorToken<{ id: string }>(async (_request, actor, { id }) =>
  ok(await slicedState(actor, ticketId(id))), { printer: true });

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) => {
  const answer = await openSlicedUpload(actor, ticketId(id), await jsonBody(request));
  return ok(answer, answer.upload ? 201 : 200);
}, { printer: true });
