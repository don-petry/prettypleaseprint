import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";
import type { PrintJobState, StoryStatus } from "@prisma/client";

import { callOff, checkSlicedFile, closeUnanswered, confirmReady, startOnPrinter } from "@/app/actions/printing";
import { AttachSliced } from "@/components/attach-sliced";
import { StartWatch } from "@/components/start-watch";
import { Notice } from "@/components/ui";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { bytesVoice, getClientMessages, relativeTimeVoice } from "@/i18n/server";
import { relativeTime } from "@/lib/catalog";
import { CONFIRMATION_MINUTES, printState } from "@/lib/printing";
import type { Actor } from "@/lib/scope";
import { slicedState } from "@/lib/sliced";
import { StoryProblem } from "@/lib/stories";
import { formatBytes } from "@/lib/upload-limits";

/** Where a ticket has to be for what is known of its print to be news. */
const JOB_SHOWN: Record<PrintJobState, readonly StoryStatus[]> = {
  attached: ["Accepted", "Printing"], printing: ["Printing"], finished: ["Delivery"],
  failed: ["Accepted", "Printing", "Delivery"], cancelled: ["Accepted", "Printing", "Delivery"], replaced: [],
};

/**
 * Sending an accepted ticket's sliced file to the printer and starting it. The
 * page draws it for admins, where a printer is configured.
 *
 * Three steps, each a plain form except the upload. What it shows comes from
 * the database and may be minutes old, and none of it decides anything: a
 * start checks everything again, at the printer (src/lib/printing.ts).
 */
export async function PrintPanel({ user, story, error }: {
  user: Actor;
  story: { id: number; status: StoryStatus; flagged: boolean };
  error?: string;
}) {
  const state = await printState(user, story.id);
  const { start, confirmation, waitingFor } = state;
  // Somebody may have moved the ticket on by hand, or said how the print came out.
  const job = state.job && JOB_SHOWN[state.job.state].includes(story.status) ? state.job : null;
  const accepted = story.status === "Accepted";
  const underWay = start && ["sending", "commanding", "unknown"].includes(start.state) ? start : null;
  // Once it has moved on there is only what became of the start to say. One
  // that is under way is shown wherever the ticket is: it holds up every other
  // ticket's, and this is where it is ended.
  if (!accepted && !underWay && !job && !(start && story.status === "Printing")) return null;

  const [t, voice, bytes, messages, files] = await Promise.all([
    getTranslations("printing"),
    relativeTimeVoice(),
    bytesVoice(),
    getClientMessages(CLIENT_GROUPS.printing),
    // Not while it is under way: nothing of it is shown then, the page is drawn
    // every few seconds, and this reads the whole model.
    accepted && !underWay
      ? slicedState(user, story.id).catch((e) => {
          if (e instanceof StoryProblem) return null;
          throw e;
        })
      : null,
  ]);
  const ago = (iso: string) => relativeTime(new Date(iso), voice);
  const id = <input type="hidden" name="id" value={story.id} />;
  const button = "stamp cursor-pointer rounded-chip border-[3px] border-ink px-[17px] py-[8px] text-left text-[14px] font-bold [overflow-wrap:anywhere]";
  const step = "m-0 mb-[8px] font-mono text-[12px] font-bold uppercase tracking-[0.08em] text-ink";
  const small = "m-0 text-[14px] leading-[1.45] text-ink-2 [overflow-wrap:anywhere]";

  const sliced = files?.sliced ?? null;
  const about = sliced?.about;
  const missing = [
    ...(!sliced || sliced.outOfDate ? [t("missingFile")] : !sliced.checked ? [t("missingCheck")] : []),
    ...(confirmation.ok ? [] : [t("missingReady")]),
  ];

  return (
    // The margin is for the header, which stays at the top: each form here comes back to `#print`.
    <section id="print" data-print-panel={start?.state ?? "none"}
      className="mt-[26.4px] scroll-mt-[310px] sm:scroll-mt-[180px] rounded-panel border-[3px] border-ink bg-porcelain p-[22px] shadow-stamp">
      <h2 className="m-0 mb-[8px] font-display text-[20px] text-ink">{t("title")}</h2>
      {accepted && <p className={small}>{t("lead")}</p>}
      {error && <div role="alert" className="mt-[13.2px]"><Notice tone="warn">{error}</Notice></div>}

      {underWay && (
        <div className="mt-[17.6px]" role="status">
          <Notice tone={underWay.state === "unknown" ? "warn" : "info"}>
            {underWay.state === "commanding" ? t("commanding")
              : underWay.state === "unknown" ? <>{underWay.reason} {t("unknownNext")}</>
              : underWay.sentBytes === 0 ? t("checking")
              : underWay.sentBytes === underWay.totalBytes ? t("sent")
              : t("sending", { sent: formatBytes(underWay.sentBytes, bytes), total: formatBytes(underWay.totalBytes, bytes) })}
            {underWay.state === "sending" && (
              <progress className="mt-[8px] block w-full accent-cherry-dk" value={underWay.sentBytes} max={underWay.totalBytes} />
            )}
          </Notice>
          {underWay.state !== "commanding" && (
            <form action={underWay.state === "sending" ? callOff : closeUnanswered} className="mt-[11px]">
              {id}
              <button type="submit" className={`${button} bg-porcelain text-ink hover:bg-sun`}>
                {t(underWay.state === "sending" ? "callOff" : "close")}
              </button>
            </form>
          )}
          <StartWatch storyId={story.id} seen={`${underWay.state} ${underWay.sentBytes}`} />
        </div>
      )}
      {job && (
        <div className="mt-[13.2px]" data-print-job={job.state}>
          <Notice tone={job.state === "printing" ? "good" : job.state === "failed" || job.state === "cancelled" ? "warn" : "info"}>
            {job.state === "attached" ? t("jobAttached", { name: job.by, filename: job.filename })
              : job.state === "printing" ? t("jobPrinting", { filename: job.filename, ago: ago(job.printingAt ?? job.at) })
              : t(job.state === "finished" ? "jobFinished" : job.state === "failed" ? "jobFailed" : "jobCancelled",
                  { filename: job.filename, ago: ago(job.endedAt ?? job.at), note: job.note ?? "" })}
          </Notice>
        </div>
      )}
      {start?.state === "printing" && !job && (
        <div className="mt-[13.2px]"><Notice tone="good">{t("printing", { name: start.by, ago: ago(start.at) })}</Notice></div>
      )}
      {start?.reason && start.reason !== error && !underWay && start.state !== "printing" && (
        <div className="mt-[13.2px]">
          <Notice>{t("notStarted", { ago: ago(start.at) })}: {start.reason}</Notice>
        </div>
      )}

      {accepted && !underWay && (
        <>
          <div className="mt-[22px]">
            <h3 className={step}>{t("stepFile")}</h3>
            {!files && <Notice tone="warn">{t("modelGone")}</Notice>}
            {sliced ? (
              <>
                <div className="flex flex-wrap items-start gap-[13.2px]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`/api/stories/${story.id}/sliced/picture?v=${sliced.sha256?.slice(0, 12)}`} alt={t("picture")}
                    width={110} height={110} className="flex-none rounded-card border-2 border-ink bg-ink" />
                  <div className="min-w-[180px] flex-1">
                    <p className="m-0 font-bold text-ink [overflow-wrap:anywhere]">{sliced.filename}</p>
                    <ul className="m-0 mt-[4px] list-none p-0 text-[14px] leading-[1.5] text-ink-2">
                      <li>{formatBytes(sliced.size, bytes)}</li>
                      {about && <li>{t("layers", { count: about.layers, height: about.layerHeightMm === null ? "none" : String(about.layerHeightMm) })}</li>}
                      {about?.printSeconds && <li>{t("printTime", { hours: Math.floor(about.printSeconds / 3600), minutes: Math.floor(about.printSeconds % 3600 / 60) })}</li>}
                      {about?.volumeMl && <li>{t("volume", { ml: Math.round(about.volumeMl) })}</li>}
                      {about?.exposureS && <li>{t("exposure", { seconds: about.exposureS })}</li>}
                      {about && <li>{t("screen", { x: String(about.resolutionX), y: String(about.resolutionY) })}</li>}
                      {about?.machine && <li>{about.machine}</li>}
                      {about?.resin && <li>{about.resin}</li>}
                    </ul>
                  </div>
                </div>
                <p className={`${small} mt-[8px]`}>{t("saysOfItself")}</p>
                <p className={`${small} mt-[6px]`}>
                  {t("attachedBy", { name: sliced.sentBy, ago: ago(sliced.sentAt) })}.{" "}
                  <a href={`/api/stories/${story.id}/sliced/file`} className="font-bold text-ink-2 underline underline-offset-4 hover:text-cherry-dk">
                    {t("download")}
                  </a>
                </p>
                <div className="mt-[11px]">
                  {sliced.outOfDate ? <Notice tone="warn">{t("outOfDate")}</Notice>
                    : sliced.checked ? <Notice tone="good">{t("checkedBy", { name: sliced.checked.by ?? "", ago: ago(sliced.checked.at) })}</Notice>
                    : (
                      <form action={checkSlicedFile}>
                        {id}
                        <input type="hidden" name="sha256" value={sliced.sha256 ?? ""} />
                        <button type="submit" className={`${button} bg-mint text-ink hover:bg-mint-wash`}>{t("check")}</button>
                      </form>
                    )}
                </div>
              </>
            ) : files && <p className={small}>{t("noFile")}</p>}
            {files && (
              <details className="mt-[11px]" open={!sliced || sliced.outOfDate}>
                <summary className="cursor-pointer font-mono text-[12px] font-bold uppercase tracking-[0.06em] text-ink-2 underline underline-offset-4 hover:text-cherry-dk">
                  {t(sliced ? "replace" : "attachOne")}
                </summary>
                <div className="mt-[11px]">
                  <NextIntlClientProvider messages={messages} timeZone="UTC">
                    <AttachSliced storyId={story.id} modelSha256={files.modelSha256} />
                  </NextIntlClientProvider>
                </div>
              </details>
            )}
          </div>

          <div className="mt-[22px] border-t-2 border-dashed border-rule pt-[17.6px]">
            <h3 className={step}>{t("stepReady")}</h3>
            {confirmation.ok ? (
              <Notice tone="good">
                {t("readyBy", {
                  name: confirmation.by, ago: ago(confirmation.at),
                  minutes: Math.max(1, Math.floor((new Date(confirmation.expiresAt).getTime() - Date.now()) / 60_000)),
                })}
              </Notice>
            ) : <p className={small}>{confirmation.reason}</p>}
            <details className="mt-[11px]">
              <summary className={`${button} inline-block list-none bg-aqua text-ink hover:bg-sun`}>
                {confirmation.ok ? t("readyAgain") : t("readySay")}
              </summary>
              <form action={confirmReady} className="mt-[8px] flex flex-col gap-[11px] rounded-card border-[3px] border-ink bg-sun-wash p-[13.2px]">
                {id}
                <p className={small}>{t("readyLead", { minutes: CONFIRMATION_MINUTES })}</p>
                {(["plateEmpty", "resinReady", "tankReady"] as const).map((key) => (
                  <label key={key} className="flex cursor-pointer items-start gap-[10px] text-[15px] leading-[1.4] text-ink">
                    <input type="checkbox" name={key} value="yes" required className="mt-[2px] h-[20px] w-[20px] flex-none accent-cherry-dk" />
                    {t(key)}
                  </label>
                ))}
                <button type="submit" className={`${button} self-start bg-mint text-ink hover:bg-mint-wash`}>{t("readySay")}</button>
              </form>
            </details>
          </div>

          <div className="mt-[22px] border-t-2 border-dashed border-rule pt-[17.6px]">
            <h3 className={step}>{t("stepStart")}</h3>
            {waitingFor ? (
                <p className={small}>
                  <a href={`/story/${waitingFor.id}#print`} className="font-bold text-ink-2 underline underline-offset-4 hover:text-cherry-dk">
                    {t("waitingFor", { ref: waitingFor.ref })}
                  </a>
                </p>
              )
              : story.flagged ? <p className={small}>{t("flagged")}</p>
              : missing.length > 0 || !sliced ? <p className={small}>{t("missing")} {missing.join(", ")}.</p>
              : (
                <details>
                  <summary className={`${button} inline-block list-none bg-cherry-dk text-cream hover:bg-cherry`}>{t("start")}</summary>
                  <form action={startOnPrinter} className="mt-[8px] rounded-card border-[3px] border-ink bg-cherry-wash p-[13.2px]">
                    {id}
                    <input type="hidden" name="sha256" value={sliced.sha256 ?? ""} />
                    <p className="m-0 mb-[11px] text-[14px] leading-[1.45] text-ink [overflow-wrap:anywhere]">
                      {t("startConfirm", { filename: sliced.filename, size: formatBytes(sliced.size, bytes), name: sliced.printerFilename ?? "" })}
                    </p>
                    <button type="submit" className={`${button} bg-cherry-dk text-cream hover:bg-cherry`}>
                      {t("startYes", { filename: sliced.filename })}
                    </button>
                  </form>
                </details>
              )}
          </div>
        </>
      )}
    </section>
  );
}
