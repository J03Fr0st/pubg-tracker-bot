import type { PrismaClient } from '../../../generated/prisma/client';

export class ProcessedMatchRepository {
  public constructor(private readonly prisma: PrismaClient) {}

  public async getProcessedMatches(): Promise<string[]> {
    const matches = await this.prisma.processedMatch.findMany({ select: { matchId: true } });
    return matches.map((m) => m.matchId);
  }

  public async findProcessedMatchIds(candidateIds: string[]): Promise<Set<string>> {
    if (candidateIds.length === 0) {
      return new Set<string>();
    }

    const matches = await this.prisma.processedMatch.findMany({
      where: { matchId: { in: candidateIds } },
      select: { matchId: true },
    });
    return new Set(matches.map((m) => m.matchId));
  }

  public async upsertProcessedMatch(matchId: string): Promise<void> {
    await this.prisma.processedMatch.upsert({
      where: { matchId },
      update: {},
      create: { matchId },
    });
  }

  public async addProcessedMatch(matchId: string): Promise<void> {
    await this.prisma.processedMatch.create({ data: { matchId } });
  }

  public async removeProcessedMatch(matchId: string): Promise<boolean> {
    const [deliveries, markers] = await this.prisma.$transaction([
      this.prisma.matchDelivery.deleteMany({ where: { matchId } }),
      this.prisma.processedMatch.deleteMany({ where: { matchId } }),
    ]);
    return deliveries.count > 0 || markers.count > 0;
  }

  public async getLastProcessedMatch(): Promise<{ matchId: string; processedAt: Date } | null> {
    const last = await this.prisma.processedMatch.findFirst({
      orderBy: { processedAt: 'desc' },
      select: { matchId: true, processedAt: true },
    });
    return last ?? null;
  }
}
