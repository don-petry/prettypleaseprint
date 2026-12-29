import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { notePrintEnded } from "@/lib/print-job";

/** Somebody's word that a print failed or was cancelled, whatever the printer said. The ticket stays. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) =>
  ok({ job: await notePrintEnded(actor, ticketId(id), await jsonBody(request)) }), { printer: true });
