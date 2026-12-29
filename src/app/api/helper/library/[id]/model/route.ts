import { libraryResourceInFull, ok, withRequestToken } from "@/lib/api";
import { libraryIdOr400 } from "@/lib/library";
import { replaceFromForm } from "@/lib/library-upload";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";

/** Replacing the file of an entry the token added. There is no GET: it is given a digest, not the bytes. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const PUT = withRequestToken<{ id: string }>(async (request, params) => {
  const entry = await replaceFromForm(REQUEST_TOKEN_ACTOR, libraryIdOr400(params.id), request);
  return ok({ model: libraryResourceInFull(entry, REQUEST_TOKEN_ACTOR) });
});
