import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { markPrinting } from "@/lib/print-job";

/** Has the app ask the printer, and moves the ticket if it is printing that. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) =>
  ok(await markPrinting(actor, ticketId(id), await jsonBody(request))), { printer: true });
