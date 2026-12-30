import { ok, withOperatorToken } from "@/lib/api";
import { finishReplay, removeReplay, takeReplayPiece } from "@/lib/replays";
import { pieceAnswer } from "@/lib/sliced-answer";

/** The pieces of a replay, in order, then the word that it is whole. And taking one away. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { id: string };

export const PUT = withOperatorToken<Params>(async (request, actor, { id }) => pieceAnswer(await takeReplayPiece(actor, id, request)), { camera: true });

export const POST = withOperatorToken<Params>(async (_request, actor, { id }) => ok(await finishReplay(actor, id)), { camera: true });

export const DELETE = withOperatorToken<Params>(async (_request, actor, { id }) => {
  await removeReplay(actor, id);
  return ok({ removed: true });
}, { camera: true });
