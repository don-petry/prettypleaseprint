import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { openReplay } from "@/lib/replays";

/** Opens an upload of a print's replay, or says again which tickets were on the plate. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken(async (request, actor) => {
  const answer = await openReplay(actor, await jsonBody(request));
  return ok(answer, answer.upload ? 201 : 200);
}, { camera: true });
