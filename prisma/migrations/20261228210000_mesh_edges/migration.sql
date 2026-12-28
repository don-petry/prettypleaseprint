-- How many edges of a model a slicer may trip over, or why they were not
-- counted. On tickets, and on library entries, whose files are not otherwise
-- looked at until somebody requests one.
--
-- Additive, so the previous image runs unchanged on top of it: it names none
-- of these columns.
--
-- Nothing is filled in here, because only the files can say. Run
-- scripts/remeasure-volumes.ts once afterwards; docs/deployment.md has the
-- command.
ALTER TABLE "story" ADD COLUMN "meshOpenEdges" INTEGER,
                    ADD COLUMN "meshSharedEdges" INTEGER,
                    ADD COLUMN "meshFlippedEdges" INTEGER,
                    ADD COLUMN "meshUnchecked" TEXT;

ALTER TABLE "libraryModel" ADD COLUMN "meshOpenEdges" INTEGER,
                           ADD COLUMN "meshSharedEdges" INTEGER,
                           ADD COLUMN "meshFlippedEdges" INTEGER,
                           ADD COLUMN "meshUnchecked" TEXT;
