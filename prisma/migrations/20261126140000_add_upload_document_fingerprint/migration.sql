ALTER TABLE "Upload"
ADD COLUMN "documentFingerprint" TEXT;

CREATE INDEX "Upload_userId_documentFingerprint_createdAt_idx"
ON "Upload"("userId", "documentFingerprint", "createdAt");
