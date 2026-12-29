import { jsonBody, libraryResourceInFull, ok, withRequestToken } from "@/lib/api";
import { libraryEntryInFull, libraryIdOr400, updateLibraryEntry } from "@/lib/library";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";
import { StoryProblem } from "@/lib/stories";

/** One current entry, with a digest of its file instead of the file, and what the token may change about it. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken<{ id: string }>(async (_request, params) => {
  const entry = await libraryEntryInFull(REQUEST_TOKEN_ACTOR, libraryIdOr400(params.id));
  if (entry.sha256 === null) throw new StoryProblem(502, "The model’s file could not be read.");
  return ok(libraryResourceInFull(entry, REQUEST_TOKEN_ACTOR));
});

const CHANGEABLE = ["title", "designer", "license", "sourceUrl"];

/**
 * Anything else in the body is refused rather than ignored. `retired` is the
 * one that matters: a script that believes it retired something should not go
 * on believing it.
 */
export const PATCH = withRequestToken<{ id: string }>(async (request, params) => {
  const id = libraryIdOr400(params.id);
  const body = await jsonBody(request);
  const other = Object.keys(body).filter((key) => !CHANGEABLE.includes(key));
  if (other.length > 0) throw new StoryProblem(400, `Only ${CHANGEABLE.join(", ")} can be changed here.`);
  await updateLibraryEntry(REQUEST_TOKEN_ACTOR, id, body);
  return ok({ model: libraryResourceInFull(await libraryEntryInFull(REQUEST_TOKEN_ACTOR, id), REQUEST_TOKEN_ACTOR) });
});
