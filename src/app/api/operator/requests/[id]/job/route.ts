import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { attachPrintJob } from "@/lib/print-job";

/** A print sent to the printer from outside the site. A record: nothing moves. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) =>
  ok({ job: await attachPrintJob(actor, ticketId(id), await jsonBody(request)) }, 201), { printer: true });
