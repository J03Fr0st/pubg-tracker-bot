export type MatchDeliveryState = 'PENDING' | 'DELIVERING' | 'COMPLETED' | 'FAILED';

export interface MatchDeliveryRecord {
  id: string;
  matchId: string;
  channelId: string;
  status: MatchDeliveryState;
  sentBatchCount: number;
  batchPayload: string | null;
  totalBatches: number | null;
  attempts: number;
  nextRetryAt: Date | null;
  lastError: string | null;
  discoveredAt: Date;
  completedAt: Date | null;
  updatedAt: Date;
}

export interface PendingDeliveryStats {
  pendingCount: number;
  failedCount: number;
  oldestPendingAgeMs: number | null;
}
