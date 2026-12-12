import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../generated/prisma/client';
import type { InterpretedMatch } from '../../types/match.types';

export class MatchRepository {
  public constructor(private readonly prisma: PrismaClient) {}

  public async saveMatch(match: InterpretedMatch): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.match.upsert({
        where: { matchId: match.matchId },
        update: {},
        create: {
          matchId: match.matchId,
          gameMode: match.gameMode,
          mapName: match.mapName,
          duration: match.duration,
          isCustomMatch: match.isCustomMatch,
          seasonState: match.seasonState,
          shardId: match.shardId,
          telemetryUrl: match.telemetryUrl ?? '',
          playedAt: match.playedAt,
        },
      });

      await tx.participant.deleteMany({ where: { matchId: match.matchId } });
      await tx.roster.deleteMany({ where: { matchId: match.matchId } });

      const participantsById = new Map(
        match.participants.map((participant) => [participant.participantId, participant])
      );

      const rosterRows: Prisma.RosterCreateManyInput[] = [];
      const participantRows: Prisma.ParticipantCreateManyInput[] = [];

      for (const roster of match.rosters) {
        const rosterId = randomUUID();
        rosterRows.push({
          id: rosterId,
          matchId: match.matchId,
          rank: roster.rank,
          won: roster.won,
        });

        for (const participantId of roster.participantIds) {
          const participant = participantsById.get(participantId);
          if (!participant) continue;

          participantRows.push({
            matchId: match.matchId,
            rosterId,
            pubgId: participant.pubgId,
            name: participant.name,
            kills: participant.stats.kills,
            DBNOs: participant.stats.DBNOs,
            damageDealt: participant.stats.damageDealt,
            headshotKills: participant.stats.headshotKills,
            assists: participant.stats.assists,
            revives: participant.stats.revives,
            timeSurvived: participant.stats.timeSurvived,
            walkDistance: participant.stats.walkDistance,
            longestKill: participant.stats.longestKill,
            winPlace: participant.stats.winPlace,
            killPlace: participant.stats.killPlace,
            killStreaks: participant.stats.killStreaks,
            boosts: participant.stats.boosts,
            heals: participant.stats.heals,
            rideDistance: participant.stats.rideDistance,
            swimDistance: participant.stats.swimDistance,
            roadKills: participant.stats.roadKills,
            teamKills: participant.stats.teamKills,
            vehicleDestroys: participant.stats.vehicleDestroys,
            weaponsAcquired: participant.stats.weaponsAcquired,
            deathType: participant.stats.deathType,
          });
        }
      }

      if (rosterRows.length > 0) {
        await tx.roster.createMany({ data: rosterRows });
      }

      if (participantRows.length > 0) {
        await tx.participant.createMany({ data: participantRows });
      }
    });
  }

  public async findMatch(matchId: string) {
    return this.prisma.match.findUnique({
      where: { matchId },
      include: { participants: true, rosters: true },
    });
  }

  public async getAllMatchesWithRosters() {
    return this.prisma.match.findMany({
      include: { participants: true, rosters: true },
      orderBy: { playedAt: 'asc' },
    });
  }
}
