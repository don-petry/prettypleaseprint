import { ok, withActor } from "@/lib/api";
import { viewOf } from "@/lib/camera";
import { nowPrinting } from "@/lib/now-printing";

/** What the printer says it is doing. Only within a view, so that nobody asks it otherwise. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(async (_request, actor, { id }) => {
  await viewOf(actor, id);
  return ok({ printing: await nowPrinting(actor) });
}, { byItself: true });
