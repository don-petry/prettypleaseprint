import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { finishPrint } from "@/lib/print-job";

/** Has the app ask the printer, and moves the ticket to Delivery if that print completed. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) =>
  ok(await finishPrint(actor, ticketId(id), await jsonBody(request))), { printer: true });
