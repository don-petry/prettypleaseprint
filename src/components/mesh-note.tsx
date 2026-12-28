import { getTranslations } from "next-intl/server";

import { MESH_UNCHECKED, type EdgeFlaws } from "@/lib/mesh-volume";
import { Notice } from "@/components/ui";

/** The columns as they come out of the database, where the reason is any text. */
type Stored = {
  meshOpenEdges: number | null;
  meshSharedEdges: number | null;
  meshFlippedEdges: number | null;
  meshUnchecked: string | null;
};

/**
 * What about a model's surface may slice badly, for whoever runs the printer:
 * on a ticket and on a library entry. The page decides who that is.
 *
 * Draws nothing for a clean model, or for one from before edges were counted.
 * A note and never more: most slicers close a small hole without a word, so
 * the requester is not sent off to repair a file that prints.
 */
export async function MeshNote({ model }: { model: Stored }) {
  const unchecked = MESH_UNCHECKED.find((reason) => reason === model.meshUnchecked);
  const counts: Record<keyof EdgeFlaws, number> = {
    open: model.meshOpenEdges ?? 0,
    shared: model.meshSharedEdges ?? 0,
    flipped: model.meshFlippedEdges ?? 0,
  };
  const flaws = (["open", "shared", "flipped"] as const).filter((flaw) => counts[flaw] > 0);
  if (!unchecked && flaws.length === 0) return null;
  const t = await getTranslations("mesh");

  return (
    <div className="my-[13.2px]" data-mesh-note={unchecked ?? flaws.map((flaw) => `${flaw}=${counts[flaw]}`).join(" ")}>
      <Notice>
        {unchecked ? (
          t(`unchecked.${unchecked}`)
        ) : (
          <>
            {t("lead")}
            <ul className="m-0 my-[6px] pl-[20px]">
              {flaws.map((flaw) => (
                <li key={flaw}>{t(flaw, { count: counts[flaw] })}</li>
              ))}
            </ul>
            {t("repair")}
          </>
        )}
      </Notice>
    </div>
  );
}
