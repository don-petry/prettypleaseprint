import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { requireAdmin, storyRef } from "@/lib/authz";
import { trustedSourceLink } from "@/lib/import-source";
import { formatBytes } from "@/lib/models";
import { IdSchema, findStory } from "@/lib/stories";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { bytesVoice, getClientMessages } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { Kicker } from "@/components/ui";
import { AddToLibraryForm } from "./add-form";

export const dynamic = "force-dynamic";

/**
 * Add a model, from a file or (with `?story=`) from a ticket. The admins' page;
 * a member gets the 404 every such page gives them.
 */
export default async function AddToLibraryPage({
  searchParams,
}: {
  searchParams: Promise<{ story?: string | string[] }>;
}) {
  const [{ story: raw }, admin] = await Promise.all([searchParams, requireAdmin()]);
  const id = raw === undefined ? null : IdSchema.max(2_147_483_647).safeParse(raw);
  const story = id?.success ? await findStory(admin, id.data) : null;
  if (id && !story) notFound();

  const [t, bytes, formMessages] = await Promise.all([
    getTranslations("library.newPage"),
    bytesVoice(),
    getClientMessages(CLIENT_GROUPS.libraryAdd),
  ]);

  return (
    <>
      <AppHeader user={admin} active="/library" />
      <main className="mx-auto w-full max-w-[1180px] px-[26.4px] pb-[80px] pt-[35.2px]">
        <div className="max-w-[780px]">
          <Kicker>{t("kicker")}</Kicker>
          <h1 className="m-0 mb-[13.2px] text-[46px] leading-[0.98] text-ink">{t("title")}</h1>
          <p className="m-0 mb-[26.4px] text-[16.5px] leading-[1.5] text-ink-2 text-pretty">
            {story ? t("leadTicket", { ref: storyRef(story.id) }) : t("lead")}
          </p>
          <NextIntlClientProvider messages={formMessages} timeZone="UTC">
            <AddToLibraryForm
              ticket={
                story
                  ? {
                      id: story.id,
                      ref: storyRef(story.id),
                      size: formatBytes(story.fileSize, bytes),
                      // Suggestions, in boxes the admin reads before sending.
                      title: story.title,
                      sourceUrl: trustedSourceLink(story.sourceUrl)?.href ?? story.modelPageUrl ?? "",
                    }
                  : undefined
              }
            />
          </NextIntlClientProvider>
        </div>
      </main>
    </>
  );
}
