import { ok, withActor } from "@/lib/api";
import { endView } from "@/lib/camera";

/** Ends one. Also said by a page on its way out, so it is always a yes. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const DELETE = withActor<{ id: string }>((_request, actor, { id }) => {
  endView(actor, id);
  return ok({ ended: true });
}, { byItself: true });
