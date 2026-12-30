-- What the operator token needs: who asked for a start and under what name, and
-- a record of each print at the printer with the requests that were on its plate.
--
-- Additive: a type, two tables and two columns with a default or none. The previous
-- image names none of them and goes on as before.

ALTER TABLE "printStart" ADD COLUMN "viaOperator" BOOLEAN NOT NULL DEFAULT false,
                         ADD COLUMN "requestId" TEXT;

CREATE UNIQUE INDEX "printStart_requestId_key" ON "printStart"("requestId");

CREATE TYPE "PrintJobState" AS ENUM ('attached', 'printing', 'finished', 'failed', 'cancelled', 'replaced');

CREATE TABLE "printJob" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "about" JSONB NOT NULL,
    "plateSize" INTEGER NOT NULL DEFAULT 1,
    "byId" TEXT NOT NULL,
    "byName" TEXT NOT NULL,
    "confirmationId" TEXT,
    "startId" TEXT,
    "printerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "printingAt" TIMESTAMP(3),
    "lastLayer" INTEGER,

    CONSTRAINT "printJob_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "printJobTicket" (
    "jobId" TEXT NOT NULL,
    "storyId" INTEGER NOT NULL,
    "modelSha256" TEXT NOT NULL,
    "copies" INTEGER,
    "state" "PrintJobState" NOT NULL DEFAULT 'attached',
    "note" TEXT,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "printJobTicket_pkey" PRIMARY KEY ("jobId", "storyId")
);

CREATE UNIQUE INDEX "printJob_taskId_key" ON "printJob"("taskId");

CREATE UNIQUE INDEX "printJob_confirmationId_key" ON "printJob"("confirmationId");

CREATE UNIQUE INDEX "printJob_startId_key" ON "printJob"("startId");

CREATE INDEX "printJobTicket_storyId_idx" ON "printJobTicket"("storyId");

ALTER TABLE "printJob" ADD CONSTRAINT "printJob_confirmationId_fkey" FOREIGN KEY ("confirmationId") REFERENCES "printerConfirmation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "printJob" ADD CONSTRAINT "printJob_startId_fkey" FOREIGN KEY ("startId") REFERENCES "printStart"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printJobTicket" ADD CONSTRAINT "printJobTicket_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "printJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printJobTicket" ADD CONSTRAINT "printJobTicket_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "story"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What must hold whatever the app does. Prisma's schema has no words for these.

-- One print of a ticket that has not ended.
CREATE UNIQUE INDEX "printJobTicket_one_open" ON "printJobTicket" ("storyId")
    WHERE "state" IN ('attached', 'printing');

-- None was seen printing without what it was started on.
ALTER TABLE "printJob" ADD CONSTRAINT "printJob_printing_has_confirmation"
    CHECK ("printingAt" IS NULL OR "confirmationId" IS NOT NULL OR "startId" IS NOT NULL);
