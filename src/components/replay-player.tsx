import { getTranslations } from "next-intl/server";

import { relativeTimeVoice } from "@/i18n/server";
import { relativeTime } from "@/lib/catalog";
import type { ShownReplay } from "@/lib/replays";

/**
 * One replay, in the browser's own player: it has the keys, the full screen and
 * the captions of the controls that whoever is watching is used to. It does not
 * start by itself, and loads only what it takes to show the first picture.
 */
export async function ReplayPlayer({ replay }: { replay: ShownReplay }) {
  const [t, voice] = await Promise.all([getTranslations("replays"), relativeTimeVoice()]);
  return (
    <div>
      {/* No captions, because there is no sound to put in words. The small step
          into it is what makes an iPhone draw a first picture. */}
      <video
        controls
        muted
        playsInline
        preload="metadata"
        width={replay.width ?? undefined}
        height={replay.height ?? undefined}
        src={`${replay.url}#t=0.1`}
        aria-label={t("video", { ago: relativeTime(new Date(replay.printedAt), voice) })}
        className="block h-auto w-full rounded-card border-[3px] border-ink bg-ink"
      />
      <ReplayFacts replay={replay} />
    </div>
  );
}

/** When it was, how long it plays, and that it did not come out if it did not. */
export async function ReplayFacts({ replay }: { replay: ShownReplay }) {
  const [t, voice] = await Promise.all([getTranslations("replays"), relativeTimeVoice()]);
  const whole = Math.round(replay.seconds ?? 0);
  return (
    <p className="m-0 mt-[8px] flex flex-wrap items-center gap-[8.8px] font-mono text-[12px] uppercase tracking-[0.04em] text-ink-2">
      <time dateTime={replay.printedAt}>{t("printed", { ago: relativeTime(new Date(replay.printedAt), voice) })}</time>
      <span>{t("length", { minutes: String(Math.floor(whole / 60)), seconds: String(whole % 60).padStart(2, "0") })}</span>
      {(replay.outcome === "failed" || replay.outcome === "cancelled") && (
        <span className="rounded-chip border-2 border-ink bg-sun px-[9px] py-[2px] font-bold text-ink">{t(replay.outcome)}</span>
      )}
    </p>
  );
}
