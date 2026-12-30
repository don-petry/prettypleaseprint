import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AppHeader } from "@/components/app-header";
import { ReplayPlayer } from "@/components/replay-player";
import { Kicker } from "@/components/ui";
import { requireUser } from "@/lib/authz";
import { oneReplay } from "@/lib/replays";

export const dynamic = "force-dynamic";

/** One replay. Whoever may open none of its tickets is told what somebody asking for one that never was is told. */
export default async function ReplayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser(`/replays/${encodeURIComponent(id)}`);
  const replay = await oneReplay(user, id);
  if (!replay) notFound();
  const t = await getTranslations("replays");
  return (
    <>
      <AppHeader user={user} active="/replays" />
      <main className="mx-auto w-full max-w-[980px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Kicker>{t("kicker")}</Kicker>
        <h1 className="m-0 mb-[17.6px] mt-[6px] font-display text-[30px] leading-[1.05] text-ink">{t("titleOne")}</h1>
        <ReplayPlayer replay={replay} />
        <h2 className="m-0 mb-[8px] mt-[26.4px] font-display text-[20px] text-ink">{t("yours")}</h2>
        <ul className="m-0 flex list-none flex-col gap-[6px] p-0">
          {replay.tickets.map((ticket) => (
            <li key={ticket.id}>
              <Link href={`/story/${ticket.id}`} className="text-[16px] font-bold text-ink underline underline-offset-4 hover:text-cherry-dk">
                {ticket.title}
              </Link>
              <span className="ml-[8.8px] font-mono text-[12px] text-ink-3">{ticket.ref}</span>
            </li>
          ))}
        </ul>
        <Link href="/replays" className="mt-[26.4px] inline-block text-[15px] font-bold text-ink underline underline-offset-4 hover:text-cherry-dk">
          {t("back")}
        </Link>
      </main>
    </>
  );
}
