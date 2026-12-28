import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { printerName, requireUser } from "@/lib/authz";
import { listActiveBenefits } from "@/lib/benefits";
import { availableCatalog } from "@/lib/catalog-data";
import { findLibraryEntry } from "@/lib/library";
import { IdSchema } from "@/lib/stories";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { getClientMessages } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { Kicker, Notice } from "@/components/ui";
import { UploadForm } from "@/app/upload/upload-form";

export const dynamic = "force-dynamic";

/**
 * "Request this": the ordinary request form with the model already chosen, as
 * "Print again" is. Opening it creates nothing, and the endpoint it posts to
 * checks all of it again, retirement included.
 */
export default async function RequestFromLibraryPage({ params }: { params: Promise<{ id: string }> }) {
  const id = IdSchema.max(2_147_483_647).safeParse((await params).id);
  if (!id.success) notFound();
  const user = await requireUser(`/library/${id.data}/request`);
  const entry = await findLibraryEntry(user, id.data);
  if (!entry || entry.retiredAt) notFound();

  const [owner, catalog, activeBenefits, t, noCatalog, formMessages] = await Promise.all([
    printerName(),
    availableCatalog(),
    listActiveBenefits(),
    getTranslations("library.requestPage"),
    getTranslations("upload"),
    getClientMessages(CLIENT_GROUPS.upload),
  ]);

  return (
    <>
      <AppHeader user={user} active="/library" />
      <main className="mx-auto w-full max-w-[1180px] px-[26.4px] pb-[80px] pt-[35.2px]">
        <div className="max-w-[780px]">
          <Kicker>{t("kicker")}</Kicker>
          <h1 className="m-0 mb-[13.2px] break-words text-[46px] leading-[0.98] text-ink">{t("title")}</h1>
          <p className="m-0 mb-[26.4px] text-[16.5px] leading-[1.5] text-ink-2 text-pretty">{t("lead", { owner })}</p>
        </div>
        {catalog.length > 0 ? (
          <NextIntlClientProvider messages={formMessages} timeZone="UTC">
            <UploadForm
              owner={owner}
              catalog={catalog}
              benefits={activeBenefits.map((b) => ({ label: b.label, preferred: b.preferred }))}
              library={{
                id: entry.id,
                title: entry.title,
                filename: entry.filename,
                fileSize: entry.fileSize,
                sourceUrl: entry.sourceUrl,
              }}
            />
          </NextIntlClientProvider>
        ) : (
          <div className="max-w-[780px]">
            <Notice tone="warn">{noCatalog("noCatalog")}</Notice>
          </div>
        )}
      </main>
    </>
  );
}
