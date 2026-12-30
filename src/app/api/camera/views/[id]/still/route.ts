import { withActor } from "@/lib/api";
import { stillPicture } from "@/lib/camera";

/** One picture from the camera, now. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>((request, actor, { id }) => stillPicture(actor, id, request), { byItself: true });
