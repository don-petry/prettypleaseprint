import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { printCameOut } from "@/lib/print-job";

/** An admin saw the print and it came out right, said in as many words. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) =>
  ok(await printCameOut(actor, ticketId(id), await jsonBody(request))), { printer: true });
