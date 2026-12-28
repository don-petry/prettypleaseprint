import { z } from "zod";

import { jsonBody, libraryResource, ok, withActor } from "@/lib/api";
import {
  LIBRARY_LIMIT_DEFAULT,
  LIBRARY_LIMIT_MAX,
  addStoryToLibrary,
  listLibrary,
} from "@/lib/library";
import { addFormToLibrary, isMultipart } from "@/lib/library-upload";
import { StoryProblem, storyIdOr400 } from "@/lib/stories";

/**
 * The library: what is in it, for anyone signed in, and adding to it, for the
 * admins. The rules are in `src/lib/library.ts`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  q: z.string().max(120).optional(),
  retired: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(LIBRARY_LIMIT_MAX).optional(),
  before: z.coerce.number().int().positive().max(2_147_483_647).optional(),
});

export const GET = withActor(async (request, actor) => {
  const params = new URL(request.url).searchParams;
  const parsed = QuerySchema.safeParse({
    q: params.get("q") ?? undefined,
    retired: params.get("retired") ?? undefined,
    limit: params.get("limit") ?? undefined,
    before: params.get("before") ?? undefined,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new StoryProblem(
      400,
      `${issue?.path.join(".") || "query"}: ${issue?.message ?? "not a valid filter."}`,
    );
  }
  const { entries, nextCursor } = await listLibrary(actor, {
    q: parsed.data.q,
    retired: parsed.data.retired === "true",
    limit: parsed.data.limit ?? LIBRARY_LIMIT_DEFAULT,
    before: parsed.data.before,
  });
  return ok({ models: entries.map((entry) => libraryResource(entry, actor)), nextCursor });
});

/**
 * Two bodies for one operation, told apart by content type: multipart carries
 * a file, JSON names the ticket whose file to copy. The role is checked before
 * either is read, so a member's 250 MB is refused unread.
 */
export const POST = withActor(
  async (request, actor) => {
    if (!isMultipart(request)) {
      const body = await jsonBody(request);
      const entry = await addStoryToLibrary(actor, storyIdOr400(body.storyId), body);
      return ok({ model: libraryResource(entry, actor) }, 201);
    }

    return ok({ model: libraryResource(await addFormToLibrary(actor, request), actor) }, 201);
  },
  { admin: true },
);
