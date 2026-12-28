"use client";

import { useCallback, useState } from "react";

/**
 * A square picture on a search result, or the empty square when there is none
 * to show. Empty `alt`: the title beside it says the same.
 * `whole` fits it in; otherwise it fills the square and loses its edges.
 */
export function StillPicture({ src, whole = false }: { src: string | null; whole?: boolean }) {
  const [broken, setBroken] = useState(false);
  // One that failed before this script ran fired its error at nobody.
  const failedBefore = useCallback((img: HTMLImageElement | null) => {
    if (img?.complete && img.currentSrc && img.naturalWidth === 0) setBroken(true);
  }, []);

  return (
    <div className="mb-[11px] aspect-square overflow-hidden rounded-card border-2 border-ink bg-cream-2">
      {src && !broken && (
        // Not next/image: that would fetch it without the reader's session.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          ref={failedBefore}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
          className={`h-full w-full ${whole ? "object-contain" : "object-cover"}`}
        />
      )}
    </div>
  );
}
