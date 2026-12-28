import { z } from "zod";

import { jsonBody, ok, queryOr400, withRequestToken } from "@/lib/api";
import { listRequestsOf, openRequestFor, personOr404 } from "@/lib/helper";
import { libraryIdOr400 } from "@/lib/library";
import { LIST_LIMIT_MAX } from "@/lib/stories";

/**
 * One person's requests, and opening one for them.
 *
 * What is opened is an ordinary `Requested` ticket of theirs, waiting for an
 * admin's yes. A `status` in the body is ignored, as on an upload.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  person: z.string("say whose requests, by id."),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
  before: z.coerce.number().int().positive().max(2_147_483_647).optional(),
});

export const GET = withRequestToken(async (request) => {
  const { person, ...page } = queryOr400(request, QuerySchema);
  return ok(await listRequestsOf(await personOr404(person), page));
});

export const POST = withRequestToken(async (request) => {
  const { personId, libraryId, ...wish } = await jsonBody(request);
  const person = await personOr404(personId);
  return ok({ request: await openRequestFor(person, libraryIdOr400(libraryId), wish) }, 201);
});
