import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { only } from "@/lib/operator";
import { confirmPrinterReady } from "@/lib/printing";

/**
 * "Plate clear, printer ready", passed on from an admin who looked. All three
 * and the time have to be said, and it starts nothing: that is a request of its
 * own.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken(async (request, actor) => {
  const said = only(await jsonBody(request), ["plateEmpty", "resinReady", "tankReady", "confirmedAt"]);
  const { byName, createdAt, expiresAt } = await confirmPrinterReady(actor, said);
  return ok({ confirmation: { by: byName, at: createdAt.toISOString(), expiresAt: expiresAt.toISOString() } }, 201);
}, { printer: true });
