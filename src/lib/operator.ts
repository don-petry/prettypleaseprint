import "server-only";
import type { Prisma } from "@prisma/client";

import { record } from "@/lib/audit";
import { db } from "@/lib/db";
import { OPERATOR_TOKEN_NAME, storyRef, type Actor } from "@/lib/scope";
import { StoryProblem, advanceStory, getStory, storyIdOr400 } from "@/lib/stories";

/**
 * What the operator token (`src/lib/operator-token.ts`) may ask for, and in
 * whose name.
 *
 * A tool acts because an admin told it to, so every request says which one.
 * They have to be one now: an active account with the admin's role, looked up
 * each time. What is done is then done as them, by the functions their browser
 * uses, and each audit row has their address and `via: "operator token"`.
 *
 * The token cannot show that they said it. That is the tool's to get right, and
 * the reason it is a credential of its own.
 */

/** The admin's id, on every request but the one that lists them. */
export const ON_BEHALF_OF_HEADER = "x-on-behalf-of";

const TOKEN = { id: null, email: OPERATOR_TOKEN_NAME } as const;
/** `banned` is nullable, and in SQL "not true" leaves the nulls out. */
const ACTIVE_ADMIN: Prisma.UserWhereInput = { role: "admin", OR: [{ banned: false }, { banned: null }] };

export const listAdmins = () => db.user.findMany({
  where: ACTIVE_ADMIN, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, name: true, email: true },
});

export async function operatorActor(request: Request): Promise<Actor> {
  const id = request.headers.get(ON_BEHALF_OF_HEADER);
  if (!id) throw new StoryProblem(400, "X-On-Behalf-Of: say which admin told you to, by id.");
  const person = /^[\w-]{1,64}$/.test(id)
    ? await db.user.findFirst({ where: { id, ...ACTIVE_ADMIN }, select: { id: true, name: true, email: true, initials: true } })
    : null;
  if (!person) {
    // One answer for somebody unknown, suspended and not an admin.
    const reason = "X-On-Behalf-Of does not name an active admin.";
    await record({
      action: "operator.refused", actor: TOKEN,
      detail: { reason, asked: `${request.method} ${new URL(request.url).pathname}`.slice(0, 200) },
    });
    throw new StoryProblem(403, reason);
  }
  return { ...person, role: "admin", via: OPERATOR_TOKEN_NAME };
}

/** A path's ticket. Past Postgres' integer it is none, rather than a 500. */
export function ticketId(raw: string): number {
  const id = storyIdOr400(raw);
  if (id > 2_147_483_647) throw new StoryProblem(404, "That ticket no longer exists.");
  return id;
}

/**
 * Refuses what the body has besides these. A tool that believes it did two
 * things with one request, or left something at a default, is told so.
 */
export function only<T extends string>(body: Record<string, unknown>, fields: readonly T[]): Partial<Record<T, unknown>> {
  const other = Object.keys(body).filter((key) => !(fields as readonly string[]).includes(key));
  if (other.length > 0) throw new StoryProblem(400, `Only ${fields.join(", ") || "an empty body"} can be sent here.`);
  return body as Partial<Record<T, unknown>>;
}

/**
 * Yes to a request. The one step from `Requested`, and never the next one: a
 * second time, or beside somebody in the browser, it finds the ticket accepted
 * and changes nothing.
 */
export async function approveRequest(actor: Actor, id: number): Promise<{ from: string; to: string } | null> {
  const { status } = await getStory(actor, id);
  if (status === "Accepted") return null;
  try {
    const { from, to } = await advanceStory(actor, id, { from: "Requested" });
    return { from, to };
  } catch (error) {
    if (!(error instanceof StoryProblem) || error.status !== 409) throw error;
    if ((await getStory(actor, id)).status === "Accepted") return null;
    await record({ action: "operator.refused", actor, subject: storyRef(id), detail: { what: "approve", reason: error.message } });
    throw error;
  }
}
