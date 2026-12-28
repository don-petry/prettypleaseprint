-- Rough time and cost for resin prints: which materials are resin, what a
-- model encloses, and the owner's figures.
--
-- Additive, so the previous image runs unchanged on top of it: it names none
-- of these columns.
--
-- No material is marked here, not even one called "Resin". Which materials are
-- resin is the owner's to say, on the Materials page.
ALTER TABLE "catalogMaterial" ADD COLUMN "resin" BOOLEAN NOT NULL DEFAULT false;

-- Copied from the material when a ticket is opened, like its name and swatch.
-- The volume stays NULL on tickets that are already here, and on any model
-- whose mesh does not settle it.
ALTER TABLE "story" ADD COLUMN "resin" BOOLEAN NOT NULL DEFAULT false,
                    ADD COLUMN "volumeMm3" DOUBLE PRECISION;

-- As RESIN_TIMING and RESIN_COST are written. NULL: not set, and no estimate.
ALTER TABLE "instanceSettings" ADD COLUMN "resinTiming" TEXT,
                               ADD COLUMN "resinCost" TEXT;
