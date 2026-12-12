import type { PrismaClient } from '../../../generated/prisma/client';
import type {
  MatchDeliveryRecord,
  MatchDeliveryState,
  PendingDeliveryStats,
} from '../../types/match-delivery.types';

const MAX_LAST_ERROR_LENGTH = 1000;
const ACTIVE_DELIVERY_STATUSES: MatchDeliveryState[] = ['PENDING', 'DELIVERING'];

export class MatchDeliveryRepository {
  public constructor(private readonly prisma: PrismaClient) {}

  public async recordDiscoveredMatches(
    channelId: string,
    matchIds: string[],
    alreadyProcessedIds?: ReadonlySet<string>
  ): Promise<number> {
    const uniqueMatchIds: string[] = [];
    const seen = new Set<string>();

    for (const rawId of matchIds) {
      const matchId = rawId.trim();
      if (!matchId || seen.has(matchId) || alreadyProcessedIds?.has(matchId)) {
        continue;
      }
      seen.add(matchId);
      uniqueMatchIds.push(matchId);
    }

    if (uniqueMatchIds.length === 0) {
      return 0;
    }

    const result = await this.prisma.matchDelivery.createMany({
      data: uniqueMatchIds.map((matchId) => ({
        matchId,
        channelId,
      })),
      skipDuplicates: true,
    });

    return result.count;
  }

  public async findEligibleDeliveries(
    channelId: string,
    now: Date,
    limit: number
  ): Promise<MatchDeliveryRecord[]> {
    if (limit <= 0) {
      return [];
    }

    return this.prisma.matchDelivery.findMany({
      where: {
        channelId,
        status: { in: ACTIVE_DELIVERY_STATUSES },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      orderBy: [{ attempts: 'asc' }, { discoveredAt: 'asc' }],
      take: limit,
    });
  }

  public async findByMatchAndChannel(
    matchId: string,
    channelId: string
  ): Promise<MatchDeliveryRecord | null> {
    return this.prisma.matchDelivery.findUnique({
      where: { matchId_channelId: { matchId, channelId } },
    });
  }

  public async markDelivering(
    matchId: string,
    channelId: string,
    totalBatches: number,
    batchPayload: string
  ): Promise<void> {
    await this.prisma.matchDelivery.update({
      where: { matchId_channelId: { matchId, channelId } },
      data: {
        status: 'DELIVERING',
        batchPayload,
        totalBatches,
      },
    });
  }

  public async recordBatchSent(
    matchId: string,
    channelId: string,
    sentBatchCount: number
  ): Promise<void> {
    await this.prisma.matchDelivery.update({
      where: { matchId_channelId: { matchId, channelId } },
      data: {
        status: 'DELIVERING',
        sentBatchCount,
      },
    });
  }

  public async markCompleted(
    matchId: string,
    channelId: string,
    totalBatches: number
  ): Promise<void> {
    const completedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.matchDelivery.update({
        where: { matchId_channelId: { matchId, channelId } },
        data: {
          status: 'COMPLETED',
          batchPayload: null,
          sentBatchCount: totalBatches,
          totalBatches,
          completedAt,
          lastError: null,
          nextRetryAt: null,
        },
      });

      await tx.processedMatch.upsert({
        where: { matchId },
        update: {},
        create: { matchId },
      });
    });
  }

  public async recordAttemptFailure(
    matchId: string,
    channelId: string,
    errorMessage: string,
    nextRetryAt: Date | null,
    terminal: boolean
  ): Promise<void> {
    const existing = await this.findByMatchAndChannel(matchId, channelId);
    // Discovery alone creates deliveries. A reset or committed completion wins
    // over a late error from an in-flight send.
    if (!existing || !ACTIVE_DELIVERY_STATUSES.includes(existing.status)) return;
    const truncatedError = errorMessage.slice(0, MAX_LAST_ERROR_LENGTH);
    const status: MatchDeliveryState = terminal
      ? 'FAILED'
      : existing.sentBatchCount > 0
        ? 'DELIVERING'
        : 'PENDING';
    const retryAt = terminal ? null : nextRetryAt;

    await this.prisma.matchDelivery.update({
      where: { id: existing.id, status: { in: ACTIVE_DELIVERY_STATUSES } },
      data: {
        attempts: { increment: 1 },
        lastError: truncatedError,
        nextRetryAt: retryAt,
        status,
      },
    });
  }

  public async getPendingStats(
    channelId: string,
    now: Date = new Date()
  ): Promise<PendingDeliveryStats> {
    const [pendingCount, failedCount, oldestPending] = await Promise.all([
      this.prisma.matchDelivery.count({
        where: {
          channelId,
          status: { in: ACTIVE_DELIVERY_STATUSES },
        },
      }),
      this.prisma.matchDelivery.count({
        where: {
          channelId,
          status: 'FAILED',
        },
      }),
      this.prisma.matchDelivery.findFirst({
        where: {
          channelId,
          status: { in: ACTIVE_DELIVERY_STATUSES },
        },
        orderBy: { discoveredAt: 'asc' },
        select: { discoveredAt: true },
      }),
    ]);

    return {
      pendingCount,
      failedCount,
      oldestPendingAgeMs: oldestPending
        ? Math.max(0, now.getTime() - oldestPending.discoveredAt.getTime())
        : null,
    };
  }
}
