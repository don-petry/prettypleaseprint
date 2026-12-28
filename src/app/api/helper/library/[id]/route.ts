import { libraryResource, ok, withRequestToken } from "@/lib/api";
import { getLibraryEntry, libraryDigest, libraryIdOr400 } from "@/lib/library";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";

/** One current entry, with a digest of its file instead of the file. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken<{ id: string }>(async (_request, params) => {
  const id = libraryIdOr400(params.id);
  const entry = await getLibraryEntry(REQUEST_TOKEN_ACTOR, id);
  return ok({ ...libraryResource(entry, REQUEST_TOKEN_ACTOR), sha256: await libraryDigest(REQUEST_TOKEN_ACTOR, id) });
});
