import { jsonBody, ok, withActor } from "@/lib/api";
import { confirmPrinterReady } from "@/lib/printing";

/** "Plate clear, printer ready": said by an admin at the printer, for one start. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor(
  async (request, actor) => {
    const { byName, createdAt, expiresAt } = await confirmPrinterReady(actor, await jsonBody(request));
    return ok({ confirmation: { by: byName, at: createdAt.toISOString(), expiresAt: expiresAt.toISOString() } }, 201);
  },
  { admin: true },
);
