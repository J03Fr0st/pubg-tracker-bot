import { PubgClient } from '@j03fr0st/pubg-ts';
import { Client, GatewayIntentBits, REST } from 'discord.js';
import type { PrismaClient } from '../generated/prisma/client';
import type { AppConfig } from './config/config';
import { createPrismaClient } from './data/prisma.client';
import { MatchRepository } from './data/repositories/match.repository';
import { MatchDeliveryRepository } from './data/repositories/match-delivery.repository';
import { PlayerRepository } from './data/repositories/player.repository';
import { ProcessedMatchRepository } from './data/repositories/processed-match.repository';
import { SeasonCacheRepository } from './data/repositories/season-cache.repository';
import { TelemetryRepository } from './data/repositories/telemetry.repository';
import { DiscordBotService } from './services/discord-bot.service';
import { MatchAnalysisService } from './services/match-analysis.service';
import { MatchInterpreter } from './services/match-interpreter.service';
import { MatchMonitorService } from './services/match-monitor.service';
import { MatchPresentationService } from './services/match-presentation.service';
import { MatchProcessingService } from './services/match-processing.service';
import { PlayerStatsService } from './services/player-stats.service';
import { TelemetryProcessorService } from './services/telemetry-processor.service';
import { HealthStatusTracker } from './utils/health-status.util';

export interface Application {
  prisma: PrismaClient;
  discordBot: DiscordBotService;
  matchMonitor: MatchMonitorService;
  healthTracker: HealthStatusTracker;
}

export function createApplication(config: AppConfig): Application {
  const prisma = createPrismaClient(config.database.url);
  const pubgClient = new PubgClient({
    apiKey: config.pubg.apiKey,
    shard: config.pubg.shard,
  });

  const playerRepository = new PlayerRepository(prisma);
  const processedMatchRepository = new ProcessedMatchRepository(prisma);
  const matchRepository = new MatchRepository(prisma);
  const matchDeliveryRepository = new MatchDeliveryRepository(prisma);
  const telemetryRepository = new TelemetryRepository(prisma);
  const seasonCacheRepository = new SeasonCacheRepository(prisma);

  const playerStatsService = new PlayerStatsService(
    pubgClient,
    config.pubg.shard,
    seasonCacheRepository
  );
  const telemetryProcessor = new TelemetryProcessorService(pubgClient.assets);
  const matchInterpreter = new MatchInterpreter();
  const matchAnalysis = new MatchAnalysisService({
    pubgClient,
    telemetryRepository,
    telemetryProcessor,
    playerStatsService,
  });
  const matchProcessing = new MatchProcessingService({
    pubgClient,
    matchRepository,
    matchInterpreter,
    matchAnalysis,
  });
  const matchPresentation = new MatchPresentationService(pubgClient.assets);
  const healthTracker = new HealthStatusTracker({
    filePath: config.monitoring.healthFilePath,
    checkIntervalMs: config.monitoring.checkIntervalMs,
  });

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });
  const rest = new REST().setToken(config.discord.token);
  const discordBot = new DiscordBotService({
    client,
    rest,
    token: config.discord.token,
    clientId: config.discord.clientId,
    authorizedChannelId: config.discord.channelId,
    replayEnabled: config.pubg.replayEnabled,
    authorizedGuildId: config.discord.guildId,
    adminRoleIds: config.discord.adminRoleIds,
    pubgClient,
    playerRepository,
    processedMatchRepository,
    matchProcessing,
    matchPresentation,
    healthTracker,
  });
  const matchMonitor = new MatchMonitorService({
    discordBot,
    pubgClient,
    playerRepository,
    processedMatchRepository,
    matchDeliveryRepository,
    matchProcessing,
    matchPresentation,
    healthTracker,
    options: {
      checkIntervalMs: config.monitoring.checkIntervalMs,
      channelId: config.discord.channelId,
      maxMatchesToProcess: config.monitoring.maxMatchesToProcess,
    },
  });

  return { prisma, discordBot, matchMonitor, healthTracker };
}
