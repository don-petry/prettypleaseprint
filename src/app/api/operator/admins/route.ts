import { fail, ok } from "@/lib/api";
import { listAdmins } from "@/lib/operator";
import { OPERATOR_TOKEN_HEADER, operatorToken } from "@/lib/operator-token";
import { isToken } from "@/lib/request-token";

/** Whom a tool can act for. The one route that is not in somebody's name yet. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const token = operatorToken();
  if (token === null) return fail(404, "Not found.");
  if (!isToken(token, request.headers.get(OPERATOR_TOKEN_HEADER))) return fail(401, "This needs the operator token.");
  return ok({ admins: await listAdmins() });
}
