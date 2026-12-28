import { getTranslations } from "next-intl/server";

import { checkFit, storedSize } from "@/lib/build-volume";
import { effectiveSettings } from "@/lib/settings";
import { Notice } from "@/components/ui";

/**
 * "This model is larger than the printer" — on the ticket, which is also where
 * a requester lands straight after sending, and above "Print again".
 *
 * Draws nothing when the owner has set no build volume, when the ticket is
 * from before sizes were stored, or when the model fits. Compared on every
 * read rather than once at intake, so a new printer or a corrected number
 * applies to the tickets already waiting.
 */
export async function FitWarning({
  story,
}: {
  story: { sizeX: number | null; sizeY: number | null; sizeZ: number | null };
}) {
  const misfit = checkFit(storedSize(story), (await effectiveSettings()).buildVolume.value);
  if (!misfit) return null;
  const t = await getTranslations("fit");

  return (
    <div className="my-[13.2px]" data-fit-warning={misfit.over.map((d) => d.dimension).join(" ")}>
      <Notice tone="warn">
        {t("lead")}
        <ul className="m-0 my-[6px] pl-[20px]">
          {misfit.over.map((d) => (
            <li key={d.dimension}>{t(d.dimension, { size: d.size, limit: d.limit })}</li>
          ))}
        </ul>
        {t(misfit.fitsTurned ? "turn" : "otherwise")}
      </Notice>
    </div>
  );
}
