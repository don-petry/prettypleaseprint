import { withActor } from "@/lib/api";
import { liveVideo } from "@/lib/camera";

/** The camera's video, for as long as the view lasts. It has no end of its own. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>((request, actor, { id }) => liveVideo(actor, id, request), { byItself: true });
