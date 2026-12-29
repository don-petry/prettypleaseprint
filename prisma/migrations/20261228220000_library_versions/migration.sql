-- An entry's file can be replaced, and every file it had before is kept.
--
-- Additive: four columns that are empty or have a default, and one new table.
-- The previous image names none of them. It goes on adding, editing, retiring
-- and requesting, and the current file is where it always was, on the entry.
-- What it cannot do is replace a file, so nothing it does makes a version that
-- is not recorded here.
--
-- The table holds the files an entry has had, not the one it has. So an entry
-- from before this, or one added by the previous image after a rollback, needs
-- no row to be version 1.
ALTER TABLE "libraryModel" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
                           ADD COLUMN "versionNote" TEXT,
                           ADD COLUMN "versionAt" TIMESTAMP(3),
                           ADD COLUMN "tokenAdded" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "libraryVersion" (
    "id" SERIAL NOT NULL,
    "modelId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "note" TEXT,
    "sha256" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "libraryVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "libraryVersion_storageKey_key" ON "libraryVersion"("storageKey");
CREATE UNIQUE INDEX "libraryVersion_modelId_version_key" ON "libraryVersion"("modelId", "version");

ALTER TABLE "libraryVersion" ADD CONSTRAINT "libraryVersion_modelId_fkey"
    FOREIGN KEY ("modelId") REFERENCES "libraryModel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Which entries the request token added, from the trail. It may change those
-- and no others, so a doubtful one is left as nobody's: an admin can still
-- change it.
--
-- The token's rows have no "actorId" and the words 'request token' where an
-- address goes. No "actorId" alone is not enough: a person's rows lose theirs
-- when the account is deleted, and keep the address. The row must also be no
-- older than the entry, and no other row may say somebody else added it, in
-- case a number was ever used twice.
UPDATE "libraryModel" AS m
   SET "tokenAdded" = true
 WHERE EXISTS (
         SELECT 1 FROM "auditEvent" AS e
          WHERE e."action" = 'library.added'
            AND e."subject" = 'library:' || m."id"
            AND e."actorId" IS NULL
            AND e."actorEmail" = 'request token'
            AND e."at" >= m."createdAt")
   AND NOT EXISTS (
         SELECT 1 FROM "auditEvent" AS e
          WHERE e."action" = 'library.added'
            AND e."subject" = 'library:' || m."id"
            AND (e."actorId" IS NOT NULL OR e."actorEmail" IS DISTINCT FROM 'request token'));
