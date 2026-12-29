import { ok, withActor } from "@/lib/api";
import { finishSlicedUpload, takePiece } from "@/lib/sliced";
import { pieceAnswer } from "@/lib/sliced-answer";
import { storyIdOr400 } from "@/lib/stories";

/** The pieces of a sliced file, in order, and then the word that it is whole. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { id: string; uploadId: string };

export const PUT = withActor<Params>(
  async (request, actor, { id, uploadId }) => pieceAnswer(await takePiece(actor, storyIdOr400(id), uploadId, request)),
  { admin: true },
);

export const POST = withActor<Params>(
  async (_request, actor, { id, uploadId }) => ok({ sliced: await finishSlicedUpload(actor, storyIdOr400(id), uploadId) }),
  { admin: true },
);
