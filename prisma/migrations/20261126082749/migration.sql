-- AlterTable
ALTER TABLE "Project" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "User" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- CreateTable
CREATE TABLE "ExtensionError" (
    "id" TEXT NOT NULL,
    "email" TEXT,
    "jobId" TEXT,
    "level" TEXT NOT NULL DEFAULT 'error',
    "message" TEXT NOT NULL,
    "details" JSONB,
    "addonVersion" TEXT,
    "blenderVersion" TEXT,
    "os" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExtensionError_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExtensionError_createdAt_idx" ON "ExtensionError"("createdAt");

-- CreateIndex
CREATE INDEX "ExtensionError_level_idx" ON "ExtensionError"("level");
