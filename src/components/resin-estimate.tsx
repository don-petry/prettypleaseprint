import { getLocale, getTranslations } from "next-intl/server";

import { resinEstimate } from "@/lib/resin";
import { effectiveSettings, resinSettings } from "@/lib/settings";
import { Fact } from "@/components/ui";

/** To five minutes: the figure is no better than that, and should not look it. */
const roughly = (minutes: number) => Math.max(5, Math.round(minutes / 5) * 5);

/**
 * Roughly how long a resin print takes and what it costs, on the ticket, for
 * the requester and the owner alike.
 *
 * Draws nothing where the owner has set neither, and only the one that is set
 * otherwise. A cost that cannot be worked out says why in its place, because a
 * ticket with a time and no word on the cost reads as one that costs nothing.
 * Worked out on every read, so a corrected setting applies to the tickets
 * already waiting. Each figure says what it assumes beside it, since that is
 * what decides whether to believe it.
 */
export async function ResinEstimate({ story }: { story: Parameters<typeof resinEstimate>[0] }) {
  if (!story.resin) return null;
  const settings = resinSettings(await effectiveSettings());
  const estimate = resinEstimate(story, settings);
  if (!estimate) return null;
  const [t, locale] = await Promise.all([getTranslations("resin"), getLocale()]);
  const number = (n: number, maximumFractionDigits: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits }).format(n);
  const ml = (n: number) => number(n, n < 10 ? 1 : 0);

  const { time, cost, costRange, costUnknown } = estimate;
  let duration = "";
  if (time) {
    const total = roughly(time.minutes);
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    duration = t(hours === 0 ? "minutes" : minutes === 0 ? "hours" : "hoursMinutes", { hours, minutes });
  }
  let amount = "";
  const ends = cost ? { ...cost, min: cost, max: cost } : costRange;
  if (ends) {
    const money = new Intl.NumberFormat(locale, { style: "currency", currency: ends.currency });
    const smallest = 10 ** -(money.resolvedOptions().maximumFractionDigits ?? 2);
    // Never "0.00": that reads as free.
    const from = money.format(Math.max(ends.min.amount, smallest));
    const to = money.format(ends.max.amount);
    amount =
      ends.max.amount < smallest
        ? t("lessThan", { amount: money.format(smallest) })
        : from === to
          ? t("about", { value: to })
          : t("range", { from, to });
  }

  const basis = "m-0 mt-[4px] text-[13.5px] leading-[1.5] text-ink-2";
  return (
    <section
      aria-label={t("title")}
      data-resin-estimate={[time && "time", cost && "cost", costRange && "cost-range", costUnknown && "no-cost"].filter(Boolean).join(" ")}
      className="mt-[17.6px] rounded-panel border-[3px] border-ink bg-cream-2 p-[17.6px]"
    >
      <div className="mb-[8.8px] font-mono text-[11px] font-bold uppercase tracking-[0.1em] text-ink-3">{t("title")}</div>
      <div className="grid gap-[13.2px]">
        {time && settings.timing && (
          <div>
            <Fact label={t("time")}>{t("about", { value: duration })}</Fact>
            <p className={basis}>
              {t("timeBasis", {
                layers: time.layers,
                layer: number(settings.timing.layerMm, 4),
                finish: time.finishMinutes,
              })}{" "}
              {story.quantity > 1 && <>{t("onePlate", { count: story.quantity })} </>}
              {t("timeLimits")}
            </p>
          </div>
        )}
        {cost && (
          <div>
            <Fact label={t("cost")}>{amount}</Fact>
            <p className={basis}>
              {t("costBasis", {
                count: story.quantity,
                ml: ml(cost.resinMl),
                extra: number(cost.extraPercent, 1),
              })}{" "}
              {t("costLimits")}
            </p>
          </div>
        )}
        {costRange && (
          <div>
            <Fact label={t("cost")}>{amount}</Fact>
            <p className={basis}>
              {t("costRangeBasis", {
                count: story.quantity,
                from: ml(costRange.min.resinMl),
                to: ml(costRange.max.resinMl),
                extra: number(costRange.extraPercent, 1),
              })}{" "}
              {t("costRangeWhy")} {t("costLimits")}
            </p>
          </div>
        )}
        {costUnknown && (
          <div>
            <Fact label={t("cost")}>{t("unknown")}</Fact>
            <p className={basis}>{t(`costUnknown.${costUnknown}`)}</p>
          </div>
        )}
      </div>
    </section>
  );
}
