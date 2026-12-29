/**
 * The pure authorisation rules — no session, no database, no request.
 *
 * These are deliberately separate from `authz.ts`, which is `server-only`
 * because it reads cookies. Keeping the predicates here means they can be
 * imported by tests and probes and exercised directly, rather than being
 * re-implemented (and drifting) wherever they need checking.
 */
import type { FeatureStatus, Prisma, PrintStartState, StoryStatus } from "@prisma/client";

export type Actor = {
  id: string;
  name: string;
  email: string;
  initials: string;
  role: "client" | "admin";
  /**
   * Set when it was not them but a tool of theirs, acting on their word with
   * the operator token (`src/lib/operator.ts`). It gives no right and takes
   * none away. It is for the record.
   */
  via?: typeof OPERATOR_TOKEN_NAME;
};

/** What the audit log calls the operator token. */
export const OPERATOR_TOKEN_NAME = "operator token";

/** Their name as it is kept beside something they did, and how if not by hand. */
export const signature = ({ name, via }: Pick<Actor, "name" | "via">) => (via ? `${name} (${via})` : name);

/**
 * What `REQUEST_TOKEN` acts as (`src/lib/request-token.ts`): not a person.
 *
 * A type of its own, so that a rule which takes an `Actor` does not take this
 * by accident. The few that do say so, and its role is neither of the two a
 * person can have, so a check for an admin refuses it. The words in `email`
 * are what the audit log shows under "Who", where a person's address goes; no
 * account can have them, because they are not an address.
 */
export const REQUEST_TOKEN_ACTOR = { id: null, email: "request token", role: "token" } as const;
export type RequestToken = typeof REQUEST_TOKEN_ACTOR;

/**
 * The handoff's core rule:
 *
 *   Client -> only stories where uploaderId == self
 *   Admin  -> everything
 *
 * Every list query composes this. One place to audit, and a new screen
 * cannot quietly forget it.
 */
export function storyScope(actor: Actor): Prisma.StoryWhereInput {
  return actor.role === "admin" ? {} : { uploaderId: actor.id };
}

/**
 * Display key: PPP-104 for story 4.
 *
 * The handoff writes this as "PTFM-", after the product's old name. The
 * prefix exists to be recognisable when someone pastes it into chat, so it
 * tracks what the product is actually called.
 */
export const storyRef = (id: number) => `PPP-${100 + id}`;

/**
 * The order a request moves through, and the only order it may move in.
 *
 * `Done` is the end, not the middle. It used to sit before `Delivery`, meaning
 * "off the plate" — which left the board with nowhere to put work that was
 * genuinely finished, so delivered tickets stayed on the rail forever and the
 * rail stopped meaning "what is still moving". Now `Delivery` is "printed,
 * waiting to be collected" and `Done` is "handed over", which is also how
 * people actually describe it.
 *
 * Note the enum in schema.prisma keeps its original member order: Postgres
 * cannot reorder enum values without rebuilding the type, and the order there
 * carries no meaning. This array is where the sequence lives.
 */
export const FLOW = [
  "Requested",
  "Accepted",
  "Printing",
  "Delivery",
  "Done",
] as const satisfies readonly StoryStatus[];

/**
 * The columns the board draws — the flow minus its terminal state.
 *
 * The rail carries what is still moving. A finished ticket leaves it and lives
 * on in the profile, which is the whole point of having an end state: without
 * one the board only ever grows.
 */
export const BOARD = FLOW.slice(0, -1) as readonly StoryStatus[];

/** Is this the end of the line? */
export function isTerminal(status: StoryStatus): boolean {
  return status === FLOW[FLOW.length - 1] || status === "Declined";
}

export function nextStatus(current: StoryStatus): StoryStatus | null {
  const i = (FLOW as readonly string[]).indexOf(current);
  if (i < 0 || i === FLOW.length - 1) return null;
  return FLOW[i + 1]!;
}

/**
 * The states of a `PrintStart` in which it is not settled whether the printer
 * is about to print a ticket (src/lib/printing.ts). The same three as in the
 * unique index that allows one at a time.
 */
export const START_UNDER_WAY = ["sending", "commanding", "unknown"] as const satisfies readonly PrintStartState[];

export class AuthzError extends Error {}

/**
 * Only the admin moves a story, only forwards, only one step at a time.
 * `Declined` is reachable from `Requested` alone. The one exception is below,
 * and does not go through here.
 */
export function assertTransition(
  actor: Actor,
  from: StoryStatus,
  to: StoryStatus,
): void {
  if (actor.role !== "admin") {
    throw new AuthzError("Only the printer owner moves a story along.");
  }
  if (to === "Declined") {
    if (from !== "Requested") {
      throw new AuthzError(`Cannot decline a story that is already ${from}.`);
    }
    return;
  }
  if (nextStatus(from) !== to) {
    throw new AuthzError(`${from} → ${to} is not a step along the flow.`);
  }
}

/**
 * The one step back there is: to `Accepted`, for a ticket whose print is being
 * recorded as failed or cancelled (`notePrintEnded` in src/lib/print-job.ts, its
 * only caller). It is not a transition anybody can ask for, so it is not in
 * `assertTransition`, and that still knows no way back.
 */
export function assertPrintReturn(actor: Actor, from: StoryStatus): void {
  if (actor.role !== "admin") {
    throw new AuthzError("Only the printer owner says how a print ended.");
  }
  if (from !== "Printing" && from !== "Delivery") {
    throw new AuthzError(`A failed print does not take a story back from ${from}.`);
  }
}

// ---------------------------------------------------------------------------
// Feature requests — the 'frr' track
//
// The same pure rules as the print backlog above, for the parallel
// feature-request flow. Kept here beside them, and deliberately NOT merged
// into one generic helper: the print rules are load-bearing and exercised
// directly by the suites, so the two stay legible and independently testable
// rather than sharing a cleverness that a change to one could quietly bend for
// the other. The *shape* is identical on purpose — forward-only, one step,
// Done leaves the board, Declined terminal from Requested — so the owner
// handles a feature request exactly as they handle a print.
// ---------------------------------------------------------------------------

/**
 * A feature request's flow. Same shape as `FLOW`, feature-appropriate names.
 * `Shipped` is "released, go and check it"; `Done` is "closed and off the
 * board", the way `Delivery`/`Done` work for a print.
 */
export const FEATURE_FLOW = [
  "Requested",
  "Accepted",
  "InProgress",
  "Shipped",
  "Done",
] as const satisfies readonly FeatureStatus[];

/** The board columns — the flow minus its terminal state. */
export const FEATURE_BOARD = FEATURE_FLOW.slice(0, -1) as readonly FeatureStatus[];

/**
 * Display labels. The enum can carry no space, so `InProgress` is written out
 * for people. Everything else reads as-is.
 */
export const FEATURE_STATUS_LABEL: Record<FeatureStatus, string> = {
  Requested: "Requested",
  Accepted: "Accepted",
  InProgress: "In progress",
  Shipped: "Shipped",
  Done: "Done",
  Declined: "Declined",
};

export const featureLabel = (status: FeatureStatus): string =>
  FEATURE_STATUS_LABEL[status] ?? status;

/**
 * Display ref: FRR-101 for feature request 1. Recognisable when pasted into
 * chat, and parallel to `PPP-` for a print.
 */
export const featureRef = (id: number) => `FRR-${100 + id}`;

/**
 * The scope rule, mirroring `storyScope`:
 *   Client -> only their own requests
 *   Admin  -> everything
 */
export function featureScope(actor: Actor): Prisma.FeatureRequestWhereInput {
  return actor.role === "admin" ? {} : { requesterId: actor.id };
}

export function isFeatureTerminal(status: FeatureStatus): boolean {
  return status === FEATURE_FLOW[FEATURE_FLOW.length - 1] || status === "Declined";
}

export function nextFeatureStatus(current: FeatureStatus): FeatureStatus | null {
  const i = (FEATURE_FLOW as readonly string[]).indexOf(current);
  if (i < 0 || i === FEATURE_FLOW.length - 1) return null;
  return FEATURE_FLOW[i + 1]!;
}

/**
 * Only the owner moves a request, only forwards, only one step at a time.
 * `Declined` is reachable from `Requested` alone.
 */
export function assertFeatureTransition(
  actor: Actor,
  from: FeatureStatus,
  to: FeatureStatus,
): void {
  if (actor.role !== "admin") {
    throw new AuthzError("Only the printer owner moves a request along.");
  }
  if (to === "Declined") {
    if (from !== "Requested") {
      throw new AuthzError(`Cannot decline a request that is already ${featureLabel(from)}.`);
    }
    return;
  }
  if (nextFeatureStatus(from) !== to) {
    throw new AuthzError(
      `${featureLabel(from)} → ${featureLabel(to)} is not a step along the flow.`,
    );
  }
}
