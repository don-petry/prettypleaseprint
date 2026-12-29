import Link from "next/link";
import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { requireUser } from "@/lib/authz";
import { findLibraryEntry, libraryEntryInFull } from "@/lib/library";
import { formatBytes } from "@/lib/models";
import { IdSchema } from "@/lib/stories";
import { VIEWER_MAX_BYTES } from "@/lib/upload-limits";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { bytesVoice, getClientMessages } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { MeshNote } from "@/components/mesh-note";
import { ModelViewer } from "@/components/model-viewer";
import { Button, Fact, Input, Label, Notice } from "@/components/ui";
import { Toast } from "@/components/toast";
import { editLibraryEntry, putBackVersion, retireLibraryEntry } from "../actions";
import { ReplaceFileForm } from "./replace-form";

export const dynamic = "force-dynamic";

/**
 * One entry, with the viewer a ticket has. A retired one is a 404 to a member
 * and still here for an admin, who can put it back.
 *
 * For an admin the page reads the whole file once, for its digest: that is what
 * the form for replacing it names. The viewer on the same page downloads it.
 */
export default async function LibraryEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ toast?: string; error?: string }>;
}) {
  const [{ id: raw }, { toast, error }] = await Promise.all([params, searchParams]);
  const id = IdSchema.max(2_147_483_647).safeParse(raw);
  if (!id.success) notFound();
  const user = await requireUser(`/library/${id.data}`);
  const entry = await findLibraryEntry(user, id.data);
  if (!entry) notFound();

  const isAdmin = user.role === "admin";
  const [t, bytes, viewerMessages, files, replaceMessages] = await Promise.all([
    getTranslations("library"),
    bytesVoice(),
    getClientMessages(CLIENT_GROUPS.story),
    isAdmin ? libraryEntryInFull(user, entry.id) : null,
    isAdmin ? getClientMessages(CLIENT_GROUPS.libraryReplace) : null,
  ]);
  const size = formatBytes(entry.fileSize, bytes);

  return (
    <>
      <AppHeader user={user} active="/library" />
      <main className="mx-auto w-full max-w-[1180px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Link
          href="/library"
          className="inline-block font-mono text-[12px] font-bold uppercase tracking-[0.08em] text-ink-2 underline underline-offset-4 hover:text-cherry-dk"
        >
          {t("back")}
        </Link>
        <div className="mt-[13.2px] grid grid-cols-[repeat(auto-fit,minmax(min(100%,330px),1fr))] items-start gap-[26.4px]">
          <div>
            {entry.fileSize > VIEWER_MAX_BYTES ? (
              <Notice>{t("preview.tooLarge", { size })}</Notice>
            ) : (
              <NextIntlClientProvider messages={viewerMessages} timeZone="UTC">
                <ModelViewer
                  // The version is only there to make it another address, so
                  // that a replaced file is fetched and not the one on show.
                  src={`/api/library/${entry.id}/model?v=${entry.version}`}
                  filename={entry.filename}
                  dims={entry.dims}
                  fileSize={entry.fileSize}
                />
              </NextIntlClientProvider>
            )}
            <a
              href={`/api/library/${entry.id}/model`}
              className="stamp mt-[13.2px] inline-flex items-center gap-[8px] rounded-chip border-[3px] border-ink bg-porcelain px-[15px] py-[8px] text-[14px] font-bold text-ink hover:bg-sun"
            >
              <span aria-hidden className="font-mono text-[15px] leading-none">↓</span>
              {t("download")}
            </a>
            {isAdmin && <MeshNote model={entry} />}
          </div>

          <div>
            <h1 className="m-0 mb-[17.6px] break-words text-[36px] leading-[1.02] text-ink">{entry.title}</h1>
            {error && (
              <div className="mb-[17.6px]">
                <Notice tone="warn">{error}</Notice>
              </div>
            )}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-[17.6px] rounded-panel border-[3px] border-ink bg-porcelain p-[22px] shadow-stamp">
              <Fact label={t("facts.size")}>
                {entry.dims ?? t("dimsUnknown")} · {size}
              </Fact>
              <Fact label={t("facts.designer")}>{entry.designer ?? t("facts.notRecorded")}</Fact>
              <Fact label={t("facts.licence")}>{entry.license ?? t("facts.notRecorded")}</Fact>
              <Fact label={t("facts.source")}>
                {entry.sourceUrl ? (
                  <a href={entry.sourceUrl} title={entry.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="text-ink">
                    {new URL(entry.sourceUrl).hostname} ↗
                  </a>
                ) : (
                  t("facts.notRecorded")
                )}
              </Fact>
            </div>
            {!entry.retiredAt && (
              <Link
                href={`/library/${entry.id}/request`}
                className="stamp mt-[22px] inline-block rounded-chip border-[3px] border-ink bg-cherry-dk px-[28px] py-[13px] text-[16px] font-bold text-cream hover:bg-cherry"
              >
                {t("request")}
              </Link>
            )}

            {isAdmin && (
              <section className="mt-[26.4px] rounded-panel border-[3px] border-ink bg-aqua-wash p-[22px] shadow-stamp">
                <h2 className="m-0 mb-[13.2px] font-display text-[20px] text-ink">{t("owner.edit")}</h2>
                <form action={editLibraryEntry} className="flex flex-col gap-[13.2px]">
                  <input type="hidden" name="id" value={entry.id} />
                  <div>
                    <Label htmlFor="title">{t("fields.title")}</Label>
                    <Input id="title" name="title" defaultValue={entry.title} required maxLength={120} />
                  </div>
                  <div>
                    <Label htmlFor="designer">{t("fields.designer")}</Label>
                    <Input id="designer" name="designer" defaultValue={entry.designer ?? ""} maxLength={120} />
                  </div>
                  <div>
                    <Label htmlFor="license">{t("fields.licence")}</Label>
                    <Input id="license" name="license" defaultValue={entry.license ?? ""} maxLength={120} />
                  </div>
                  <div>
                    <Label htmlFor="sourceUrl">{t("fields.source")}</Label>
                    <Input id="sourceUrl" name="sourceUrl" type="url" defaultValue={entry.sourceUrl ?? ""} maxLength={2000} />
                  </div>
                  <Button type="submit" variant="secondary" className="self-start">
                    {t("owner.save")}
                  </Button>
                </form>
                {files && (
                  <div className="mt-[17.6px] border-t-2 border-dashed border-ink-3 pt-[17.6px]">
                    <h2 className="m-0 mb-[13.2px] font-display text-[20px] text-ink">{t("versions.heading")}</h2>
                    {files.sha256 === null ? (
                      <Notice tone="warn">{t("versions.unreadable")}</Notice>
                    ) : (
                      <NextIntlClientProvider messages={replaceMessages} timeZone="UTC">
                        <ReplaceFileForm key={files.version} id={entry.id} version={files.version} sha256={files.sha256} />
                      </NextIntlClientProvider>
                    )}
                    <p className="m-0 mb-[11px] mt-[17.6px] text-[14.5px] leading-[1.5] text-ink-2">{t("versions.hint")}</p>
                    <ol className="m-0 flex list-none flex-col gap-[8.8px] p-0">
                      {files.versions.map((v) => {
                        const day = v.createdAt.toISOString().slice(0, 10);
                        return (
                          <li
                            key={v.version}
                            data-library-version={v.version}
                            className="rounded-card border-2 border-ink bg-porcelain px-[13.2px] py-[11px]"
                          >
                            <p className="m-0 font-mono text-[12px] font-bold text-ink">
                              {t("versions.number", { version: v.version })}
                              {" · "}
                              <time dateTime={v.createdAt.toISOString()}>{day}</time>
                              {v.version === files.version && ` · ${t("versions.current")}`}
                            </p>
                            <p className="m-0 mt-[4px] break-words text-[14.5px] leading-[1.5] text-ink">
                              {v.note ?? t("versions.first")}
                            </p>
                            {v.sha256 && (
                              <p className="m-0 mt-[4px] truncate font-mono text-[11px] text-ink-3" title={v.sha256}>
                                {t("versions.digest", { digest: v.sha256 })}
                              </p>
                            )}
                            {v.sha256 !== files.sha256 && files.sha256 !== null && (
                              <form action={putBackVersion} className="mt-[8.8px]">
                                <input type="hidden" name="id" value={entry.id} />
                                <input type="hidden" name="version" value={v.version} />
                                <Button type="submit" variant="ghost">{t("versions.putBack")}</Button>
                              </form>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                )}
                <form action={retireLibraryEntry} className="mt-[17.6px] border-t-2 border-dashed border-ink-3 pt-[17.6px]">
                  <input type="hidden" name="id" value={entry.id} />
                  <input type="hidden" name="retired" value={entry.retiredAt ? "false" : "true"} />
                  <p className="m-0 mb-[11px] text-[14.5px] leading-[1.5] text-ink-2">
                    {t(entry.retiredAt ? "owner.restoreHint" : "owner.retireHint")}
                  </p>
                  <Button type="submit" variant="ghost">
                    {t(entry.retiredAt ? "owner.restore" : "owner.retire")}
                  </Button>
                </form>
              </section>
            )}
          </div>
        </div>
      </main>
      {toast && <Toast key={toast}>{toast}</Toast>}
    </>
  );
}
