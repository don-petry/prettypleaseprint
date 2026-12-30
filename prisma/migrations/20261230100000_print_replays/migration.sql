-- Replays of prints, which requests were on the plate, and who may watch the
-- camera.
--
-- Additive: two tables and a column without a value. The previous image names
-- none of them and goes on as before.

ALTER TABLE "instanceSettings" ADD COLUMN "cameraAdminsOnly" BOOLEAN;

CREATE TABLE "printReplay" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "received" INTEGER NOT NULL DEFAULT 0,
    "sha256" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "seconds" DOUBLE PRECISION,
    "printedAt" TIMESTAMP(3) NOT NULL,
    "sentBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "printReplay_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "printReplayTicket" (
    "replayId" TEXT NOT NULL,
    "storyId" INTEGER NOT NULL,

    CONSTRAINT "printReplayTicket_pkey" PRIMARY KEY ("replayId","storyId")
);

CREATE UNIQUE INDEX "printReplay_storageKey_key" ON "printReplay"("storageKey");

CREATE INDEX "printReplay_taskId_idx" ON "printReplay"("taskId");

CREATE INDEX "printReplay_printedAt_idx" ON "printReplay"("printedAt");

CREATE INDEX "printReplayTicket_storyId_idx" ON "printReplayTicket"("storyId");

ALTER TABLE "printReplayTicket" ADD CONSTRAINT "printReplayTicket_replayId_fkey" FOREIGN KEY ("replayId") REFERENCES "printReplay"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "printReplayTicket" ADD CONSTRAINT "printReplayTicket_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "story"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One finished replay of a print, and one upload of another at a time. Prisma's
-- schema has no words for either.
CREATE UNIQUE INDEX "printReplay_one_finished" ON "printReplay" ("taskId") WHERE "completedAt" IS NOT NULL;
CREATE UNIQUE INDEX "printReplay_one_upload" ON "printReplay" ("taskId") WHERE "completedAt" IS NULL;
