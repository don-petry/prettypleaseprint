-- What a model encloses can be a range, and when it is not known there is a
-- reason.
--
-- Additive, so the previous image runs unchanged on top of it: it names none
-- of these columns, and a ticket with a range has no "volumeMm3" for it to
-- take for the whole answer.
--
-- Nothing is filled in here, because only the files can say. Run
-- scripts/remeasure-volumes.ts once afterwards; docs/deployment.md has the
-- command.
ALTER TABLE "story" ADD COLUMN "volumeMinMm3" DOUBLE PRECISION,
                    ADD COLUMN "volumeMaxMm3" DOUBLE PRECISION,
                    ADD COLUMN "volumeUnknown" TEXT;
