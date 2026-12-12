-- CreateEnum
CREATE TYPE "MatchDeliveryStatus" AS ENUM ('PENDING', 'DELIVERING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "match_deliveries" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "status" "MatchDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "sentBatchCount" INTEGER NOT NULL DEFAULT 0,
    "totalBatches" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "lastError" TEXT,
    "discoveredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "match_deliveries_channelId_status_nextRetryAt_idx" ON "match_deliveries"("channelId", "status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "match_deliveries_matchId_channelId_key" ON "match_deliveries"("matchId", "channelId");
