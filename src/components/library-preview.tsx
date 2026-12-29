"use client";

import { createContext, useCallback, useContext, useState } from "react";
import { useTranslations } from "next-intl";

import { ModelViewer } from "@/components/model-viewer";
import { VIEWER_MAX_BYTES } from "@/lib/upload-limits";

/**
 * What stands at the top of a library card: a still picture, and the 3D view
 * when somebody asks for it.
 *
 * The viewer downloads a whole model, up to 50 MB of it, and holds a WebGL
 * context for as long as it is on the page. A shelf of two dozen would fetch
 * hundreds of megabytes for somebody who is scrolling past, and browsers start
 * dropping contexts at about sixteen. So there is one at a time and none until
 * asked, and opening one closes the one before it, which also stops its
 * download. The pictures are made on the server and are some thirty kilobytes
 * each (src/lib/picture.ts).
 */
const Shown = createContext<{ id: number | null; show: (id: number) => void }>({
  id: null,
  show: () => {},
});

export function OnePreviewAtATime({ children }: { children: React.ReactNode }) {
  const [id, show] = useState<number | null>(null);
  return <Shown.Provider value={{ id, show }}>{children}</Shown.Provider>;
}

export function LibraryPreview({
  id,
  title,
  filename,
  dims,
  fileSize,
  size,
  version,
}: {
  id: number;
  title: string;
  filename: string;
  dims: string | null;
  fileSize: number;
  /** `fileSize` as the page wrote it, in the reader's language. */
  size: string;
  /** In the addresses, so a browser never shows a replaced file's from memory. */
  version: number;
}) {
  const t = useTranslations("library.preview");
  const shown = useContext(Shown);
  const [broken, setBroken] = useState(false);
  // One that failed before this script ran fired its error at nobody.
  const failedBefore = useCallback((img: HTMLImageElement | null) => {
    if (img?.complete && img.currentSrc && img.naturalWidth === 0) setBroken(true);
  }, []);

  if (shown.id === id && fileSize <= VIEWER_MAX_BYTES) {
    return <ModelViewer src={`/api/library/${id}/model?v=${version}`} filename={filename} dims={dims} fileSize={fileSize} compact />;
  }
  const tooLarge = fileSize > VIEWER_MAX_BYTES;
  const chip = "rounded-chip border-[3px] border-ink bg-aqua font-bold text-ink";

  if (broken) {
    return (
      <div className="flex h-[246px] items-center justify-center rounded-panel border-[3px] border-ink bg-cream-2 px-[17.6px] text-center">
        {tooLarge ? (
          // Said instead of a button that would hang the tab.
          <p className="m-0 font-mono text-[12px] text-ink-3">{t("tooLarge", { size })}</p>
        ) : (
          <button
            type="button"
            onClick={() => shown.show(id)}
            aria-label={`${t("show")}: ${title}`}
            className={`stamp cursor-pointer px-[18px] py-[9px] text-[14px] hover:bg-sun ${chip}`}
          >
            {t("show")}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="relative h-[246px] overflow-hidden rounded-panel border-[3px] border-ink bg-cream-2">
      {/* Not next/image: that would fetch it without the reader's session. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={failedBefore}
        src={`/api/library/${id}/picture?v=${version}`}
        alt={t("alt", { title })}
        width={640}
        height={480}
        loading="lazy"
        decoding="async"
        onError={() => setBroken(true)}
        className={`h-full w-full object-contain ${tooLarge ? "pb-[26px]" : ""}`}
      />
      {tooLarge ? (
        <p className="absolute inset-x-0 bottom-0 m-0 bg-cream-2 px-[8px] py-[4px] text-center font-mono text-[12px] text-ink-2">
          {t("tooLarge", { size })}
        </p>
      ) : (
        // The whole picture is the button; the words in its corner say so.
        <button
          type="button"
          onClick={() => shown.show(id)}
          aria-label={`${t("show")}: ${title}`}
          className="group absolute inset-0 flex cursor-pointer items-end justify-end rounded-panel p-[7px] focus-visible:outline-offset-[-6px]"
        >
          <span className={`px-[11px] py-[4px] text-[13px] group-hover:bg-sun ${chip}`}>{t("show")}</span>
        </button>
      )}
    </div>
  );
}
