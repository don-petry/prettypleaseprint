import { ok, withActor } from "@/lib/api";
import { openView } from "@/lib/camera";

/** Begins a view of the camera, for as long as one lasts. Nothing is asked of the camera yet. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor(async (_request, actor) => ok({ view: await openView(actor) }, 201));
