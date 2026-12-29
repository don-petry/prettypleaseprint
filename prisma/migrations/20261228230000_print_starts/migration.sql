-- Sliced files, "plate clear" confirmations, and starts.
--
-- Additive: three new tables and a type. The previous image names none of them
-- and goes on as before. A request it withdraws takes its rows here along.
-- Its sliced file then stays on the disk, under MODELS_ROOT/sliced, unnamed.

CREATE TYPE "PrintStartState" AS ENUM ('sending', 'commanding', 'unknown', 'printing', 'failed', 'cancelled', 'closed');

CREATE TABLE "slicedFile" (
    "id" TEXT NOT NULL,
    "storyId" INTEGER NOT NULL,
    "modelSha256" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "received" INTEGER NOT NULL DEFAULT 0,
    "declaredSha256" TEXT,
    "sentBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "sha256" TEXT,
    "md5" TEXT,
    "about" JSONB,
    "checkedAt" TIMESTAMP(3),
    "checkedBy" TEXT,
    "onPrinterAt" TIMESTAMP(3),
    "onPrinterId" TEXT,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "slicedFile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "printerConfirmation" (
    "id" TEXT NOT NULL,
    "byId" TEXT NOT NULL,
    "byName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "printerId" TEXT NOT NULL,
    "history" JSONB NOT NULL,
    "taskId" TEXT NOT NULL,
    "film" INTEGER,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "spentAt" TIMESTAMP(3),

    CONSTRAINT "printerConfirmation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "printStart" (
    "id" TEXT NOT NULL,
    "storyId" INTEGER NOT NULL,
    "slicedFileId" TEXT NOT NULL,
    "confirmationId" TEXT,
    "byId" TEXT NOT NULL,
    "byName" TEXT NOT NULL,
    "state" "PrintStartState" NOT NULL DEFAULT 'sending',
    "reason" TEXT,
    "sentBytes" INTEGER NOT NULL DEFAULT 0,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commandedAt" TIMESTAMP(3),
    "before" JSONB,
    "taskId" TEXT,
    "lookedAt" TIMESTAMP(3),
    "quietSince" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "printStart_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "slicedFile_storageKey_key" ON "slicedFile"("storageKey");

CREATE INDEX "slicedFile_storyId_idx" ON "slicedFile"("storyId");

CREATE INDEX "printerConfirmation_createdAt_idx" ON "printerConfirmation"("createdAt");

CREATE UNIQUE INDEX "printStart_confirmationId_key" ON "printStart"("confirmationId");

CREATE INDEX "printStart_storyId_idx" ON "printStart"("storyId");

ALTER TABLE "slicedFile" ADD CONSTRAINT "slicedFile_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "story"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printStart" ADD CONSTRAINT "printStart_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "story"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printStart" ADD CONSTRAINT "printStart_slicedFileId_fkey" FOREIGN KEY ("slicedFileId") REFERENCES "slicedFile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printStart" ADD CONSTRAINT "printStart_confirmationId_fkey" FOREIGN KEY ("confirmationId") REFERENCES "printerConfirmation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- What must hold whatever the app does, so it is said here and not only there.
-- Prisma's schema has no words for any of these.

-- One start under way in the whole table: there is one printer. A start whose
-- outcome is not known counts, until somebody finds out.
CREATE UNIQUE INDEX "printStart_one_under_way" ON "printStart" ((true))
    WHERE "state" IN ('sending', 'commanding', 'unknown');

-- Nothing is told to start without the confirmation it spends. That one
-- confirmation is spent once is "printStart_confirmationId_key", above.
ALTER TABLE "printStart" ADD CONSTRAINT "printStart_commanded_has_confirmation"
    CHECK ("state" NOT IN ('commanding', 'unknown', 'printing', 'closed')
           OR ("confirmationId" IS NOT NULL AND "commandedAt" IS NOT NULL));

-- One confirmation that is neither spent nor cancelled. Expiry cannot be in an
-- index, so an expired one is cancelled when the next is made.
CREATE UNIQUE INDEX "printerConfirmation_one_live" ON "printerConfirmation" ((true))
    WHERE "spentAt" IS NULL AND "cancelledAt" IS NULL;

-- One finished file per ticket that has not been replaced or removed.
CREATE UNIQUE INDEX "slicedFile_one_current" ON "slicedFile" ("storyId")
    WHERE "completedAt" IS NOT NULL AND "removedAt" IS NULL;
