"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui";
import { watchCamera, type LiveReport, type LiveState } from "@/components/live-view";

const RUNNING: readonly LiveState[] = ["starting", "live", "stills", "play"];

const onVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/**
 * The camera on a page. It runs while the page is in front of somebody: hidden
 * behind another tab, closed or left, the view is given back.
 */
export function LiveCamera() {
  const t = useTranslations("watch.live");
  const video = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(true);
  const [{ state = "starting", still, dark, printing }, setReport] = useState<LiveReport>({});
  const seen = useSyncExternalStore(onVisibility, () => !document.hidden, () => false);

  useEffect(() => {
    if (!on || !seen) return;
    return watchCamera(video.current!, (news) => {
      setReport((was) => ({ ...was, ...news }));
      if (news.state && !RUNNING.includes(news.state)) setOn(false);
    });
  }, [on, seen]);

  const running = RUNNING.includes(state);
  const stopped = running && !on;
  const left = printing?.secondsLeft == null ? null : Math.ceil(printing.secondsLeft / 60);

  return (
    <div className="max-w-[980px]" data-live={stopped ? "stopped" : state}>
      <div className="relative aspect-video overflow-hidden rounded-panel border-[3px] border-ink bg-ink shadow-stamp">
        <video ref={video} muted playsInline aria-label={t("label")} className={`h-full w-full object-contain ${on && state === "live" ? "" : "invisible"}`} />
        {on && still && state === "stills" && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={still} alt={t("label")} className="absolute inset-0 h-full w-full object-contain" />
        )}
        {on && state === "play" && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Button onClick={() => void video.current?.play().then(() => setReport((was) => ({ ...was, state: "live" })))}>{t("play")}</Button>
          </div>
        )}
      </div>

      <div className="mt-[13.2px] flex flex-wrap items-center gap-[13.2px]">
        <p role="status" className="m-0 min-w-[200px] flex-1 text-[15px] leading-[1.45] text-ink">
          {stopped ? t("stopped") : state === "play" ? "" : t(state)}
          {on && dark && (state === "live" || state === "stills") && <span className="block">{t("dark")}</span>}
        </p>
        {on ? (
          <Button variant="ghost" onClick={() => setOn(false)}>{t("stop")}</Button>
        ) : state === "signedOut" ? (
          <Link href="/signin?next=/watch" className="font-bold text-ink underline underline-offset-4">{t("signIn")}</Link>
        ) : state !== "notYours" && (
          <Button variant="secondary" onClick={() => { setReport({}); setOn(true); }}>
            {t(state === "asking" ? "yes" : stopped ? "watch" : "again")}
          </Button>
        )}
      </div>

      {on && printing && printing.state !== "unknown" && (
        <div className="mt-[13.2px] rounded-card border-[3px] border-ink bg-porcelain px-[17.6px] py-[13.2px] text-[15px] text-ink" data-printing={printing.state}>
          {printing.state === "idle" ? t("idle") : (
            <>
              <strong>{t(printing.state)}</strong>{" "}
              {printing.ticket ? (
                <Link href={`/story/${printing.ticket.id}`} className="font-bold underline underline-offset-4 hover:text-cherry-dk">
                  {printing.ticket.title}
                </Link>
              ) : t("aPrint")}
              <span className="mt-[4px] flex flex-wrap gap-x-[17.6px] font-mono text-[12.5px] text-ink-2">
                {printing.layer !== null && !!printing.layers && <span>{t("layer", { layer: printing.layer, layers: printing.layers })}</span>}
                {left !== null && <span>{t("left", { hours: Math.floor(left / 60), minutes: left % 60 })}</span>}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
