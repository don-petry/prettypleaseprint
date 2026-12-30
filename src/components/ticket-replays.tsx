import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { ReplayFacts, ReplayPlayer } from "@/components/replay-player";
import { relativeTimeVoice } from "@/i18n/server";
import { mayWatch } from "@/lib/camera";
import { relativeTime } from "@/lib/catalog";
import { replaysOf } from "@/lib/replays";
import type { Actor } from "@/lib/scope";

/** On a ticket: the way to the camera while it prints, and what was recorded of its prints. */
export async function TicketReplays({ user, story }: { user: Actor; story: { id: number; status: string } }) {
  const live = story.status === "Printing" && await mayWatch(user);
  const [latest, ...earlier] = await replaysOf(user, story.id);
  if (!live && !latest) return null;
  const [t, voice] = await Promise.all([getTranslations("replays"), relativeTimeVoice()]);
  return (
    <section className="mt-[26.4px]" data-ticket-replays>
      {live && (
        <Link href="/watch" className="stamp inline-block rounded-chip border-[3px] border-ink bg-aqua px-[24px] py-[12px] text-[15px] font-bold text-ink hover:bg-aqua-wash">
          {t("watchLive")}
        </Link>
      )}
      {latest && (
        <>
          <h2 className="m-0 mb-[13.2px] mt-[22px] font-display text-[22px] text-ink">{t("onTicket")}</h2>
          <ReplayPlayer replay={latest} />
        </>
      )}
      {earlier.length > 0 && (
        <>
          <h3 className="m-0 mb-[4px] mt-[17.6px] font-display text-[17px] text-ink">{t("onTicketMore")}</h3>
          <ul className="m-0 list-none p-0">
            {earlier.map((replay) => (
              <li key={replay.id}>
                <ReplayFacts replay={replay} />
                <Link href={`/replays/${replay.id}`} className="text-[15px] font-bold text-ink underline underline-offset-4 hover:text-cherry-dk">
                  {t("play", { ago: relativeTime(new Date(replay.printedAt), voice) })}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
