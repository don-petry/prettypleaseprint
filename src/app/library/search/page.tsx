import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";

import { requireUser } from "@/lib/authz";
import { listLibrary } from "@/lib/library";
import { MAX_QUERY, SEARCH_LABEL, searchQuery, searchSources, type SearchSource } from "@/lib/search-source";
import { importSources } from "@/lib/settings";
import { searchSites, type SiteAnswer } from "@/lib/site-search";
import { AppHeader } from "@/components/app-header";
import { StillPicture } from "@/components/still-picture";
import { Button, Input, Kicker, Label, Notice } from "@/components/ui";

export const dynamic = "force-dynamic";

const MINE = 6;

const grid = "m-0 grid list-none grid-cols-2 gap-[11px] p-0 sm:grid-cols-3 sm:gap-[17.6px] lg:grid-cols-4";
const card = "flex flex-col rounded-panel border-[3px] border-ink bg-porcelain p-[11px] shadow-stamp";
const heading = "m-0 mb-[13.2px] mt-[35.2px] font-display text-[24px] leading-[1.1] text-ink";
const name = "m-0 break-words font-display text-[16px] leading-[1.2] text-ink";
const small = "m-0 mb-[11px] mt-[4px] break-words text-[13px] leading-[1.45] text-ink-2";
const quiet =
  "font-mono text-[12px] font-bold uppercase tracking-[0.08em] text-ink-2 underline underline-offset-4 hover:text-cherry-dk";
const action =
  "stamp mt-auto self-start rounded-chip border-[3px] border-ink px-[11px] py-[8px] text-[13.5px] font-bold leading-[1.2]";
const primary = `${action} bg-cherry-dk text-cream hover:bg-cherry`;

/**
 * One box over the library and the sites in `SEARCH_SOURCES`; 404 where there
 * are none.
 *
 * The library's matches are drawn with the page. Each site then arrives in a
 * section of its own when it answers, so a slow one holds up only itself, and
 * every result stands under the name of the site it came from.
 */
export default async function SiteSearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  // By character, as `plainText` cuts: half an emoji cannot be put in an address.
  const typed = [...(typeof params.q === "string" ? params.q : "").trim()].slice(0, MAX_QUERY).join("");
  const user = await requireUser(`/library/search${typed ? `?${new URLSearchParams({ q: typed })}` : ""}`);
  const sources = searchSources();
  if (sources.length === 0) notFound();

  const q = searchQuery(typed);
  const [t, tl, locale, mine, importable] = await Promise.all([
    getTranslations("siteSearch"),
    getTranslations("library"),
    getLocale(),
    q ? listLibrary(user, { q: typed, limit: MINE }) : null,
    importSources(),
  ]);
  const sites = q ? searchSites(user.id, q) : [];
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(sources.map((s) => SEARCH_LABEL[s]));

  return (
    <>
      <AppHeader user={user} active="/library" />
      <main className="mx-auto w-full max-w-[1180px] px-[16px] pb-[80px] pt-[35.2px] sm:px-[26.4px]">
        <Kicker>{t("kicker")}</Kicker>
        <h1 className="m-0 mb-[13.2px] text-[46px] leading-[0.98] text-ink">{t("title")}</h1>
        <p className="m-0 mb-[22px] max-w-[62ch] text-[16.5px] leading-[1.5] text-ink-2 text-pretty">{t("lead")}</p>

        <form action="/library/search" className="flex max-w-[620px] flex-wrap items-end gap-[8.8px]">
          <div className="flex-[1_1_240px]">
            <Label htmlFor="site-search">{t("label")}</Label>
            <Input id="site-search" type="search" name="q" defaultValue={typed} maxLength={MAX_QUERY} />
          </div>
          <Button type="submit" variant="secondary">
            {t("search")}
          </Button>
          {typed && (
            <Link href="/library/search" className={`${quiet} py-[13px]`}>
              {t("clear")}
            </Link>
          )}
        </form>
        <p className="m-0 mt-[8.8px] text-[13.5px] leading-[1.5] text-ink-2">{t("privacy", { sites: names })}</p>
        <p className="m-0 mt-[13.2px]">
          <Link href="/library" className={quiet}>
            {tl("back")}
          </Link>
        </p>

        {typed && !q && (
          <div className="mt-[22px]">
            <Notice tone="warn">{t("tooShort")}</Notice>
          </div>
        )}

        {mine && (
          <section data-results="library">
            <h2 className={heading}>{t("mine")}</h2>
            {mine.entries.length === 0 ? (
              <p className="m-0 text-[15px] text-ink-2">{t("mineNone", { q: typed })}</p>
            ) : (
              <ul className={grid}>
                {mine.entries.map((entry) => (
                  <li key={entry.id} className={card} data-library-entry={entry.id}>
                    <StillPicture src={`/api/library/${entry.id}/picture?v=${entry.version}`} whole />
                    <h3 className={name}>
                      <Link href={`/library/${entry.id}`} className="hover:text-cherry-dk">
                        {entry.title}
                      </Link>
                    </h3>
                    <p className={small}>
                      {entry.designer ? t("by", { designer: entry.designer }) : tl("noDesigner")}
                      {" · "}
                      {entry.license ? t("licence", { licence: entry.license }) : tl("noLicence")}
                    </p>
                    <Link
                      href={`/library/${entry.id}/request`}
                      aria-label={t("requestLabel", { title: entry.title })}
                      className={primary}
                    >
                      {t("request")}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {mine.nextCursor !== null && (
              <p className="m-0 mt-[13.2px]">
                <Link href={`/library?${new URLSearchParams({ q: typed })}`} className={quiet}>
                  {t("mineAll")}
                </Link>
              </p>
            )}
          </section>
        )}

        {sites === null && (
          <div className="mt-[35.2px]">
            <Notice tone="warn">{t("tooMany")}</Notice>
          </div>
        )}
        {sites?.map(({ source, answer }) => (
          <section key={source} data-results={source}>
            <h2 className={heading}>{SEARCH_LABEL[source]}</h2>
            {/* Keyed by the words, or a second search would leave the first
                one's results up until its own arrive. */}
            <Suspense
              key={q}
              fallback={
                <p role="status" className="m-0 text-[15px] text-ink-2">
                  {t("asking", { site: SEARCH_LABEL[source] })}
                </p>
              }
            >
              <SiteResults
                source={source}
                answer={answer}
                q={typed}
                requestable={source === "thingiverse" && importable.includes(source)}
              />
            </Suspense>
          </section>
        ))}
      </main>
    </>
  );
}

async function SiteResults({
  source,
  answer,
  q,
  requestable,
}: {
  source: SearchSource;
  answer: Promise<SiteAnswer>;
  q: string;
  /** Whether a link to this site can be imported here. */
  requestable: boolean;
}) {
  const [result, t] = await Promise.all([answer, getTranslations("siteSearch")]);
  const site = SEARCH_LABEL[source];
  if (!result.ok) {
    return (
      <div data-failed={result.why}>
        <Notice tone="warn">{t(`failed.${result.why}`, { site })}</Notice>
      </div>
    );
  }
  if (result.models.length === 0) return <p className="m-0 text-[15px] text-ink-2">{t("none", { site, q })}</p>;
  return (
    <ul className={grid}>
      {result.models.map((model) => (
        <li key={model.id} className={card} data-site-model={model.id}>
          <StillPicture src={model.thumbnail} />
          <h3 className={name}>{model.title}</h3>
          <p className={small}>
            {model.designer ? t("by", { designer: model.designer }) : t("noDesigner")}
            {" · "}
            {model.license ? t("licence", { licence: model.license }) : t("noLicence")}
          </p>
          {requestable && (
            <Link
              // Down to the box the link is in, which a phone has below the fold.
              href={`/upload?${new URLSearchParams({ link: model.url })}#import-link`}
              aria-label={t("requestLabel", { title: model.title })}
              className={`${primary} mb-[11px]`}
            >
              {t("request")}
            </Link>
          )}
          <a
            href={model.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            aria-label={t("openLabel", { title: model.title, site })}
            className={
              requestable
                ? "text-[13px] font-bold text-ink-2 underline underline-offset-2 hover:text-cherry-dk"
                : `${action} bg-aqua text-ink hover:bg-aqua-wash`
            }
          >
            {t("open", { site })}
          </a>
        </li>
      ))}
    </ul>
  );
}
