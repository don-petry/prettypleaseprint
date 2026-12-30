import { ok, withOperatorToken } from "@/lib/api";
import { ticketId } from "@/lib/operator";
import { finishSlicedUpload, takePiece } from "@/lib/sliced";
import { pieceAnswer } from "@/lib/sliced-answer";

/** The pieces of a sliced file, in order, and then the word that it is whole. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { id: string; uploadId: string };

export const PUT = withOperatorToken<Params>(async (request, actor, { id, uploadId }) =>
  pieceAnswer(await takePiece(actor, ticketId(id), uploadId, request)), { printer: true });

export const POST = withOperatorToken<Params>(async (_request, actor, { id, uploadId }) =>
  ok({ sliced: await finishSlicedUpload(actor, ticketId(id), uploadId) }), { printer: true });
