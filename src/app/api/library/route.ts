import { z } from "zod";

import { jsonBody, libraryResource, ok, withActor } from "@/lib/api";
import {
  LIBRARY_LIMIT_DEFAULT,
  LIBRARY_LIMIT_MAX,
  addStoryToLibrary,
  addUploadToLibrary,
  listLibrary,
} from "@/lib/library";
import { MAX_BYTES, REJECTION_COPY } from "@/lib/models";
import { StoryProblem, storyIdOr400 } from "@/lib/stories";
import { MAX_REQUEST_BYTES } from "@/lib/upload-limits";
import { BUSY_COPY, acquireSlot, releaseSlot } from "@/lib/upload-slots";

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
  return ok({ models: entries.map(libraryResource), nextCursor });
});

/**
 * Two bodies for one operation, told apart by content type: multipart carries
 * a file, JSON names the ticket whose file to copy. The role is checked before
 * either is read, so a member's 250 MB is refused unread.
 */
export const POST = withActor(
  async (request, actor) => {
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
      const body = await jsonBody(request);
      const entry = await addStoryToLibrary(actor, storyIdOr400(body.storyId), body);
      return ok({ model: libraryResource(entry) }, 201);
    }

    if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
      throw new StoryProblem(413, REJECTION_COPY.too_large);
    }
    // Before the body is read, as the upload route does and for its reason.
    if (!(await acquireSlot())) throw new StoryProblem(503, BUSY_COPY);
    try {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        throw new StoryProblem(400, "That upload did not arrive intact. Try again.");
      }
      const file = form.get("file");
      if (!(file instanceof File)) throw new StoryProblem(400, "No file was attached.");
      if (file.size > MAX_BYTES) throw new StoryProblem(413, REJECTION_COPY.too_large);
      const entry = await addUploadToLibrary(
        actor,
        {
          title: form.get("title"),
          designer: form.get("designer"),
          license: form.get("license"),
          sourceUrl: form.get("sourceUrl"),
        },
        file.name,
        new Uint8Array(await file.arrayBuffer()),
      );
      return ok({ model: libraryResource(entry) }, 201);
    } finally {
      releaseSlot();
    }
  },
  { admin: true },
);
