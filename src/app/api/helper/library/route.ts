import { z } from "zod";

import { libraryResource, ok, queryOr400, withRequestToken } from "@/lib/api";
import { LIBRARY_LIMIT_MAX, listLibrary } from "@/lib/library";
import { addFormToLibrary, isMultipart } from "@/lib/library-upload";
import { REQUEST_TOKEN_ACTOR } from "@/lib/scope";
import { StoryProblem } from "@/lib/stories";

/**
 * The library as a member sees it, and adding a file to it. Not the other half
 * of `/api/library`: no copying from a ticket, which is somebody's model, and
 * no `retired`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  q: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(LIBRARY_LIMIT_MAX).optional(),
  before: z.coerce.number().int().positive().max(2_147_483_647).optional(),
});

export const GET = withRequestToken(async (request) => {
  const { entries, nextCursor } = await listLibrary(REQUEST_TOKEN_ACTOR, queryOr400(request, QuerySchema));
  return ok({ models: entries.map((entry) => libraryResource(entry, REQUEST_TOKEN_ACTOR)), nextCursor });
});

export const POST = withRequestToken(async (request) => {
  if (!isMultipart(request)) throw new StoryProblem(400, "Send the model as multipart/form-data.");
  return ok({ model: libraryResource(await addFormToLibrary(REQUEST_TOKEN_ACTOR, request), REQUEST_TOKEN_ACTOR) }, 201);
});
