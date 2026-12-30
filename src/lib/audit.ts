import "server-only";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import type { Actor, RequestToken } from "@/lib/scope";
import { clientIpFrom, ipSource } from "@/lib/client-ip";

/**
 * The audit trail.
 *
 * Every action that changes who can get in, or what happens to someone's
 * model, writes a row here. Rows are never updated or deleted by the app.
 *
 * Two rules for callers:
 *   - Never pass a token, a password, a signed URL or file contents in
 *     `detail`. The trail is meant to be readable by whoever runs the
 *     printer, and a secret in a log is a secret in one more place.
 *   - Record after the change has committed, so the trail cannot claim
 *     something that did not happen.
 */
export type AuditAction =
  // access
  | "invite.sent"
  | "invite.resent"
  | "invite.revoked"
  | "invite.accepted"
  | "invite.rejected"
  | "auth.signed_in"
  | "auth.signed_out"
  | "auth.sso_linked"
  | "auth.sso_link_refused"
  | "auth.sso_unlinked"
  | "user.role_changed"
  | "user.mail_preference_changed"
  | "mail.test_sent"
  | "mail.test_failed"
  | "password.reset_requested"
  | "password.reset_completed"
  | "access.revoked"
  | "access.restored"
  // the instance's own settings (/admin/settings)
  | "settings.changed"
  // work
  | "story.created"
  | "upload.rejected"
  | "story.status_changed"
  // the one step back: its print failed or was cancelled
  | "story.returned"
  | "story.declined"
  | "story.withdrawn"
  | "story.requeued"
  | "story.priority_changed"
  | "story.flagged"
  | "story.flag_cleared"
  | "comment.added"
  | "file.downloaded"
  | "file.refused"
  // catalog
  | "catalog.material_added"
  | "catalog.material_updated"
  | "catalog.material_removed"
  | "catalog.material_reordered"
  | "catalog.material_availability_changed"
  | "catalog.color_added"
  | "catalog.color_updated"
  | "catalog.color_removed"
  | "catalog.color_reordered"
  | "catalog.color_availability_changed"
  // the library
  | "library.added"
  | "library.updated"
  | "library.replaced"
  | "library.version_restored"
  | "library.retired"
  | "library.restored"
  // sliced files, and starting them on the printer
  | "sliced.attached"
  | "sliced.refused"
  | "sliced.checked"
  | "printer.confirmed"
  | "printer.confirmation_cancelled"
  | "print.requested"
  | "print.refused"
  | "print.commanded"
  | "print.started"
  | "print.unknown"
  | "print.called_off"
  | "print.closed"
  // prints seen at the printer, and what the operator token was refused
  | "print.attached"
  | "print.seen"
  | "print.finished"
  | "print.good"
  | "print.failed"
  | "print.cancelled"
  | "operator.refused"
  // replays of prints: sent, given to other tickets, taken away
  | "replay.attached"
  | "replay.tickets"
  | "replay.removed"
  | "replay.refused"
  // benefits (the owner-managed tip catalogue)
  | "benefit.created"
  | "benefit.updated"
  // feature requests (the 'frr' track)
  | "feature.created"
  | "feature.status_changed"
  | "feature.priority_changed"
  | "feature.declined"
  | "feature.withdrawn"
  | "feature.comment_added";

function clientIp(h: Headers): string | null {
  return clientIpFrom(h, ipSource());
}

type RecordInput = {
  action: AuditAction;
  actor?: Actor | RequestToken | { id: string | null; email: string } | null;
  subject?: string | null;
  detail?: Record<string, unknown> | null;
};

/**
 * The row `record` writes, built but not written — for a change that must not
 * happen without its row, which writes both in one transaction instead
 * (`saveSettingsAction` in src/app/admin/settings/actions.ts does).
 */
export async function auditRow(input: RecordInput) {
  let ip: string | null = null;
  let userAgent: string | null = null;
  try {
    const h = await headers();
    ip = clientIp(h);
    userAgent = h.get("user-agent")?.slice(0, 300) ?? null;
  } catch {
    // Outside a request (a cron, a seed) — the trail still gets the event.
  }
  return {
    action: input.action,
    actorId: input.actor?.id ?? null,
    actorEmail: input.actor?.email ?? null,
    subject: input.subject ?? null,
    ip,
    userAgent,
    // Under `via`, that a person's tool did it and not they themselves.
    detail: (input.actor && "via" in input.actor && input.actor.via
      ? { ...input.detail, via: input.actor.via }
      : input.detail ?? undefined) as never,
  };
}

/**
 * Best effort by design: a failure to write the trail must not fail the
 * action the user asked for. It is logged loudly instead, so a broken trail
 * is noisy rather than silent.
 */
export async function record(input: RecordInput): Promise<void> {
  try {
    await db.auditEvent.create({ data: await auditRow(input) });
  } catch (error) {
    console.error("[audit] failed to record", input.action, error);
  }
}

/** Most recent events first. Admin-only — the caller gates access. */
export function recentEvents(limit = 100) {
  return db.auditEvent.findMany({
    orderBy: { at: "desc" },
    take: Math.min(limit, 500),
  });
}
