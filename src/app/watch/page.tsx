import Link from "next/link";
import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { getClientMessages } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { LiveCamera } from "@/components/live-camera";
import { Kicker } from "@/components/ui";
import { requireUser } from "@/lib/authz";
import { mayWatch } from "@/lib/camera";

export const dynamic = "force-dynamic";

/**
 * The printer's camera, now.
 *
 * The page itself asks the camera for nothing: what it draws does, once it is in
 * front of somebody (src/components/live-view.ts). Without a camera, and for a
 * member where only admins may watch, there is no such page.
 */
export default async function WatchPage() {
  const user = await requireUser("/watch");
  if (!(await mayWatch(user))) notFound();
  const [t, messages] = await Promise.all([getTranslations("watch"), getClientMessages(CLIENT_GROUPS.watch)]);
  return (
    <>
      <AppHeader user={user} active="/watch" />
      <main className="mx-auto w-full max-w-[1180px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Kicker>{t("kicker")}</Kicker>
        <h1 className="m-0 mb-[8px] mt-[6px] font-display text-[30px] leading-[1.05] text-ink">{t("title")}</h1>
        <p className="m-0 mb-[22px] max-w-[62ch] text-[15px] text-ink-2">{t("intro")}</p>
        <NextIntlClientProvider messages={messages} timeZone="UTC">
          <LiveCamera />
        </NextIntlClientProvider>
        <Link href="/replays" className="mt-[26.4px] inline-block text-[15px] font-bold text-ink underline underline-offset-4 hover:text-cherry-dk">
          {t("toReplays")}
        </Link>
      </main>
    </>
  );
}
