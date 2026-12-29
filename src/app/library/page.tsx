import Link from "next/link";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { printerName, requireUser } from "@/lib/authz";
import { listLibrary } from "@/lib/library";
import { formatBytes } from "@/lib/models";
import { searchSources } from "@/lib/search-source";
import { IdSchema } from "@/lib/stories";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { bytesVoice, getClientMessages } from "@/i18n/server";
import { AppHeader } from "@/components/app-header";
import { LibraryPreview, OnePreviewAtATime } from "@/components/library-preview";
import { Button, Input, Kicker, Label, Notice } from "@/components/ui";
import { Toast } from "@/components/toast";

export const dynamic = "force-dynamic";

/** A repeated parameter arrives as an array; the first one is the one meant. */
const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/**
 * The library, for everyone signed in. What an admin sees besides (adding, and
 * the retired entries) is drawn on the server from `library.owner`, so none of
 * those words are in a member's page.
 *
 * Search and paging are the address, so both work without JavaScript and a
 * search can be linked to.
 */
export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [params, user] = await Promise.all([searchParams, requireUser("/library")]);
  const isAdmin = user.role === "admin";
  const q = (one(params.q) ?? "").trim().slice(0, 120);
  const retired = isAdmin && one(params.retired) === "1";
  const cursor = IdSchema.max(2_147_483_647).safeParse(one(params.before));
  const before = cursor.success ? cursor.data : undefined;

  const [{ entries, nextCursor }, owner, t, bytes, previewMessages] = await Promise.all([
    listLibrary(user, { q, retired, before }),
    printerName(),
    getTranslations("library"),
    bytesVoice(),
    getClientMessages(CLIENT_GROUPS.library),
  ]);

  const at = (extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({ ...(q ? { q } : {}), ...(retired ? { retired: "1" } : {}), ...extra });
    return query.size ? `/library?${query}` : "/library";
  };
  const quiet = "font-mono text-[12px] font-bold uppercase tracking-[0.08em] text-ink-2 underline underline-offset-4 hover:text-cherry-dk";
  const error = one(params.error);
  const toast = one(params.toast);

  return (
    <>
      <AppHeader user={user} active="/library" />
      <main className="mx-auto w-full max-w-[1180px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Kicker>{retired ? t("owner.retired") : t("kicker")}</Kicker>
        <h1 className="m-0 mb-[13.2px] text-[46px] leading-[0.98] text-ink">{t("title")}</h1>
        <p className="m-0 mb-[22px] max-w-[62ch] text-[16.5px] leading-[1.5] text-ink-2 text-pretty">
          {t("lead", { owner })}
        </p>

        {error && (
          <div className="mb-[17.6px]">
            <Notice tone="warn">{error}</Notice>
          </div>
        )}

        {isAdmin && (
          <div className="mb-[22px] flex flex-wrap items-center gap-[17.6px]">
            <Link
              href="/library/new"
              className="stamp cursor-pointer rounded-chip border-[3px] border-ink bg-aqua px-[20px] py-[10px] text-[15px] font-bold text-ink hover:bg-sun"
            >
              {t("owner.add")}
            </Link>
            <Link href={retired ? "/library" : "/library?retired=1"} className={quiet}>
              {retired ? t("owner.showCurrent") : t("owner.showRetired")}
            </Link>
          </div>
        )}

        <form action="/library" className="mb-[26.4px] flex max-w-[620px] flex-wrap items-end gap-[8.8px]">
          {retired && <input type="hidden" name="retired" value="1" />}
          <div className="flex-[1_1_240px]">
            <Label htmlFor="library-search">{t("searchLabel")}</Label>
            <Input id="library-search" type="search" name="q" defaultValue={q} maxLength={120} />
          </div>
          <Button type="submit" variant="secondary">
            {t("search")}
          </Button>
          {q && (
            <Link href={retired ? "/library?retired=1" : "/library"} className={`${quiet} py-[13px]`}>
              {t("clear")}
            </Link>
          )}
          {/* The same words, sent to the page that also asks other sites. */}
          {!retired && searchSources().length > 0 && (
            <Button type="submit" variant="ghost" formAction="/library/search">
              {t("searchElsewhere")}
            </Button>
          )}
        </form>

        {entries.length === 0 ? (
          <p className="m-0 rounded-panel border-[3px] border-dashed border-ink-3 bg-cream-2 px-[26.4px] py-[35.2px] text-center text-[16px] text-ink-2">
            {q ? t("noMatch", { q }) : t("empty")}
          </p>
        ) : (
          <NextIntlClientProvider messages={previewMessages} timeZone="UTC">
            <OnePreviewAtATime>
              <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-[22px] p-0">
                {entries.map((entry) => (
                  <li
                    key={entry.id}
                    data-library-entry={entry.id}
                    className="flex flex-col rounded-panel border-[3px] border-ink bg-porcelain p-[13.2px] shadow-stamp"
                  >
                    <LibraryPreview
                      // Another version may have a picture where this had none.
                      key={entry.version}
                      id={entry.id}
                      version={entry.version}
                      title={entry.title}
                      filename={entry.filename}
                      dims={entry.dims}
                      fileSize={entry.fileSize}
                      size={formatBytes(entry.fileSize, bytes)}
                    />
                    <h2 className="m-0 mt-[13.2px] break-words font-display text-[19px] leading-[1.2] text-ink">
                      <Link href={`/library/${entry.id}`} className="hover:text-cherry-dk">
                        {entry.title}
                      </Link>
                    </h2>
                    <p className="m-0 mt-[4px] font-mono text-[12px] font-bold text-ink">
                      {entry.dims ?? t("dimsUnknown")}
                    </p>
                    <p className="m-0 mb-[13.2px] mt-[4px] break-words text-[14px] leading-[1.5] text-ink-2">
                      {entry.designer ? t("by", { designer: entry.designer }) : t("noDesigner")}
                      {" · "}
                      {entry.license ? t("licence", { licence: entry.license }) : t("noLicence")}
                      {entry.sourceUrl && (
                        <>
                          {" · "}
                          <a
                            href={entry.sourceUrl}
                            title={entry.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer nofollow"
                            className="font-bold text-ink-2 underline underline-offset-2 hover:text-cherry-dk"
                          >
                            {t("source")}
                          </a>
                        </>
                      )}
                    </p>
                    {!entry.retiredAt && (
                      <Link
                        href={`/library/${entry.id}/request`}
                        className="stamp mt-auto self-start rounded-chip border-[3px] border-ink bg-cherry-dk px-[20px] py-[9px] text-[15px] font-bold text-cream hover:bg-cherry"
                      >
                        {t("request")}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </OnePreviewAtATime>
          </NextIntlClientProvider>
        )}

        {(before !== undefined || nextCursor !== null) && (
          <nav className="mt-[26.4px] flex justify-between gap-[17.6px]">
            {before !== undefined ? <Link href={at()} className={quiet}>{t("newest")}</Link> : <span />}
            {nextCursor !== null && (
              <Link href={at({ before: String(nextCursor) })} className={quiet}>{t("older")}</Link>
            )}
          </nav>
        )}
      </main>
      {toast && <Toast>{toast}</Toast>}
    </>
  );
}
