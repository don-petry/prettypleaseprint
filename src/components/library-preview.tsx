"use client";

import { createContext, useContext, useState } from "react";
import { useTranslations } from "next-intl";

import { ModelViewer } from "@/components/model-viewer";
import { VIEWER_MAX_BYTES } from "@/lib/upload-limits";

/**
 * Previews in the library's grid: one at a time, and none until asked.
 *
 * The viewer downloads a whole model, up to 50 MB of it, and holds a WebGL
 * context for as long as it is on the page. A shelf of two dozen would fetch
 * hundreds of megabytes for somebody who is scrolling past, and browsers start
 * dropping contexts at about sixteen. So a card shows a button, and opening
 * one preview closes the one before it, which also stops its download.
 *
 * The alternative is a picture made when the model is added. That needs a
 * renderer on the server, or trust in an image a browser sends; neither is
 * worth it for a shelf this size.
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
}: {
  id: number;
  title: string;
  filename: string;
  dims: string | null;
  fileSize: number;
  /** `fileSize` as the page wrote it, in the reader's language. */
  size: string;
}) {
  const t = useTranslations("library.preview");
  const shown = useContext(Shown);

  if (shown.id === id && fileSize <= VIEWER_MAX_BYTES) {
    return <ModelViewer src={`/api/library/${id}/model`} filename={filename} dims={dims} fileSize={fileSize} compact />;
  }
  return (
    <div className="flex h-[246px] items-center justify-center rounded-panel border-[3px] border-ink bg-cream-2 px-[17.6px] text-center">
      {fileSize > VIEWER_MAX_BYTES ? (
        // Said instead of a button that would hang the tab.
        <p className="m-0 font-mono text-[12px] text-ink-3">{t("tooLarge", { size })}</p>
      ) : (
        <button
          type="button"
          onClick={() => shown.show(id)}
          aria-label={`${t("show")}: ${title}`}
          className="stamp cursor-pointer rounded-chip border-[3px] border-ink bg-aqua px-[18px] py-[9px] text-[14px] font-bold text-ink hover:bg-sun"
        >
          {t("show")}
        </button>
      )}
    </div>
  );
}
