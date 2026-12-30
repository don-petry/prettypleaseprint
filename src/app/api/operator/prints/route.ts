import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { attachPlate } from "@/lib/print-job";

/** One print from outside the site, with every request on its plate. A record: nothing moves. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken(async (request, actor) =>
  ok({ print: await attachPlate(actor, await jsonBody(request)) }, 201), { printer: true });
