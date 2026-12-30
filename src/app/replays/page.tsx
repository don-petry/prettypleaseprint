import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { relativeTimeVoice } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { ReplayFacts } from "@/components/replay-player";
import { Kicker } from "@/components/ui";
import { requireUser } from "@/lib/authz";
import { mayWatch } from "@/lib/camera";
import { cameraConfigured } from "@/lib/camera-source";
import { relativeTime } from "@/lib/catalog";
import { listReplays } from "@/lib/replays";

export const dynamic = "force-dynamic";

/** Past prints that have a replay, newest first: those with something of this person's on the plate. */
export default async function ReplaysPage({ searchParams }: { searchParams: Promise<{ after?: string | string[] }> }) {
  const [{ after }, user] = await Promise.all([searchParams, requireUser("/replays")]);
  if (!cameraConfigured()) notFound();
  const [{ replays, nextCursor }, t, voice, live] = await Promise.all([
    listReplays(user, typeof after === "string" ? after : undefined), getTranslations("replays"), relativeTimeVoice(), mayWatch(user),
  ]);
  const admin = user.role === "admin";
  const link = "text-[15px] font-bold text-ink underline underline-offset-4 hover:text-cherry-dk";
  return (
    <>
      <AppHeader user={user} active="/replays" />
      <main className="mx-auto w-full max-w-[1180px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Kicker>{t("kicker")}</Kicker>
        <h1 className="m-0 mb-[8px] mt-[6px] font-display text-[30px] leading-[1.05] text-ink">{t("title")}</h1>
        <p className="m-0 mb-[22px] max-w-[62ch] text-[15px] text-ink-2">{t(admin ? "introAdmin" : "intro")}</p>
        {replays.length === 0 ? (
          <p className="m-0 rounded-panel border-[3px] border-ink bg-porcelain p-[22px] text-[15px] text-ink-2" data-replays="none">
            {t(admin ? "emptyAdmin" : "empty")}
          </p>
        ) : (
          <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-[17.6px] p-0">
            {replays.map((replay) => (
              <li key={replay.id} data-replay={replay.id} className="relative rounded-panel border-[3px] border-ink bg-porcelain p-[17.6px] shadow-stamp focus-within:bg-cream-2 hover:bg-cream-2">
                <h2 className="m-0 font-display text-[19px] leading-[1.2] text-ink">
                  {/* Its cover reaches over the whole card, so all of it can be pressed. */}
                  <Link
                    href={`/replays/${replay.id}`}
                    aria-label={`${replay.tickets.map((x) => x.title).join(", ")}. ${t("play", { ago: relativeTime(new Date(replay.printedAt), voice) })}`}
                    className="break-words after:absolute after:inset-0"
                  >
                    {replay.tickets.map((x) => x.title).join(", ")}
                  </Link>
                </h2>
                <p className="m-0 mt-[4px] font-mono text-[12px] text-ink-3">{replay.tickets.map((x) => x.ref).join(" · ")}</p>
                <ReplayFacts replay={replay} />
              </li>
            ))}
          </ul>
        )}
        <p className="m-0 mt-[26.4px] flex flex-wrap gap-[22px]">
          {nextCursor && <Link href={`/replays?after=${nextCursor}`} className={link}>{t("older")}</Link>}
          {live && <Link href="/watch" className={link}>{t("live")}</Link>}
        </p>
      </main>
    </>
  );
}
