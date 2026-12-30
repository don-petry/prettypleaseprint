import { withActor } from "@/lib/api";
import { replayVideo } from "@/lib/replays";

/** The video of one, whole or in the parts a player asks for. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>((request, actor, { id }) => replayVideo(actor, id, request));
