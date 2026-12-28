-- Does the model fit the printer? The measured size, and what to hold it to.
--
-- Additive, so the previous image runs unchanged on top of it: it names none
-- of these columns.
--
-- The size stays NULL on tickets that are already here. `dims` holds the same
-- box as text, but rounded to whole millimetres for reading, and a size made
-- up from it could call a model that fits too large. Those tickets show no
-- warning.
ALTER TABLE "story" ADD COLUMN "sizeX" DOUBLE PRECISION,
                    ADD COLUMN "sizeY" DOUBLE PRECISION,
                    ADD COLUMN "sizeZ" DOUBLE PRECISION;

-- Width, depth, height in millimetres. Empty: not set, and nothing is checked.
ALTER TABLE "instanceSettings" ADD COLUMN "buildVolume" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
