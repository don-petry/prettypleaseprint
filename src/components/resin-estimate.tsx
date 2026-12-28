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
 * Draws nothing when neither can be worked out, and only the one that can
 * otherwise. Worked out on every read, so a corrected setting applies to the
 * tickets already waiting. Each figure says what it assumes beside it, since
 * that is what decides whether to believe it.
 */
export async function ResinEstimate({ story }: { story: Parameters<typeof resinEstimate>[0] }) {
  if (!story.resin) return null;
  const settings = resinSettings(await effectiveSettings());
  const estimate = resinEstimate(story, settings);
  if (!estimate) return null;
  const [t, locale] = await Promise.all([getTranslations("resin"), getLocale()]);
  const number = (n: number, maximumFractionDigits: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits }).format(n);

  const { time, cost } = estimate;
  let duration = "";
  if (time) {
    const total = roughly(time.minutes);
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    duration = t(hours === 0 ? "minutes" : minutes === 0 ? "hours" : "hoursMinutes", { hours, minutes });
  }
  let amount = "";
  if (cost) {
    const money = new Intl.NumberFormat(locale, { style: "currency", currency: cost.currency });
    const smallest = 10 ** -(money.resolvedOptions().maximumFractionDigits ?? 2);
    // Never "0.00": that reads as free.
    amount =
      cost.amount < smallest
        ? t("lessThan", { amount: money.format(smallest) })
        : t("about", { value: money.format(cost.amount) });
  }

  const basis = "m-0 mt-[4px] text-[13.5px] leading-[1.5] text-ink-2";
  return (
    <section
      aria-label={t("title")}
      data-resin-estimate={[time && "time", cost && "cost"].filter(Boolean).join(" ")}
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
                ml: number(cost.resinMl, cost.resinMl < 10 ? 1 : 0),
                extra: number(cost.extraPercent, 1),
              })}{" "}
              {t("costLimits")}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
