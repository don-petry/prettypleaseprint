-- The library: models an admin has checked, that anyone signed in may request.
--
-- Additive: one new table with no foreign keys and nothing changed elsewhere,
-- so the previous image is untouched by it: its client has no model for the
-- table and never names it. After a rollback the entries and their files stay
-- where they are and are simply not shown.
--
-- There is deliberately no column for the ticket a model came from, nor for
-- who added it. The audit trail has both; a column here would be one careless
-- `select` away from telling everybody whose request it was.
--
-- `storageKey` is unique because an entry owns its file outright. A ticket
-- made from the entry gets a copy under a key of its own.
CREATE TABLE "libraryModel" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "designer" TEXT,
    "license" TEXT,
    "sourceUrl" TEXT,
    "filename" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "dims" TEXT,
    "retiredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "libraryModel_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "libraryModel_storageKey_key" ON "libraryModel"("storageKey");

-- CreateIndex
CREATE INDEX "libraryModel_retiredAt_id_idx" ON "libraryModel"("retiredAt", "id");
