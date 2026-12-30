import { jsonBody, ok, withOperatorToken } from "@/lib/api";
import { only, ticketId } from "@/lib/operator";
import { checkSliced } from "@/lib/sliced";
import { StoryProblem } from "@/lib/stories";

/** An admin looked through the sliced file named, and says so in as many words. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withOperatorToken<{ id: string }>(async (request, actor, { id }) => {
  const { sha256, lookedThrough } = only(await jsonBody(request), ["sha256", "lookedThrough"]);
  if (typeof sha256 !== "string") throw new StoryProblem(400, "sha256: name the sliced file they looked through.");
  if (lookedThrough !== true) throw new StoryProblem(400, "lookedThrough: true, once an admin has looked through that file.");
  return ok({ sliced: await checkSliced(actor, ticketId(id), sha256) });
}, { printer: true });
