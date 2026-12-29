import { ok, withRequestToken } from "@/lib/api";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";
import { finishSlicedUpload, takePiece } from "@/lib/sliced";
import { pieceAnswer } from "@/lib/sliced-answer";
import { storyIdOr400 } from "@/lib/stories";

/** The pieces of a sliced file, in order, and then the word that it is whole. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { id: string; uploadId: string };

export const PUT = withRequestToken<Params>(async (request, { id, uploadId }) =>
  pieceAnswer(await takePiece(REQUEST_TOKEN_ACTOR, storyIdOr400(id), uploadId, request)));

export const POST = withRequestToken<Params>(async (_request, { id, uploadId }) =>
  ok({ sliced: await finishSlicedUpload(REQUEST_TOKEN_ACTOR, storyIdOr400(id), uploadId) }));
