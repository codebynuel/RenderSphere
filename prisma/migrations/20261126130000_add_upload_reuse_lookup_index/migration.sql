CREATE INDEX "Upload_userId_contentHash_fileSizeBytes_createdAt_idx"
ON "Upload"("userId", "contentHash", "fileSizeBytes", "createdAt");
