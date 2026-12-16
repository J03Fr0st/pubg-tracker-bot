import type { Player, PubgClient } from '@j03fr0st/pubg-ts';
import {
  type Channel,
  ChannelType,
  type ChatInputCommandInteraction,
  type Client,
  EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type REST,
  Routes,
  type TextBasedChannel,
} from 'discord.js';
import { getDiscordSlashCommandPayload } from '../config/discord-commands';
import type { PlayerRepository } from '../data/repositories/player.repository';
import type { ProcessedMatchRepository } from '../data/repositories/processed-match.repository';
import type { AnalyzedMatch } from '../types/match.types';
import { createEmbedBatches } from '../utils/embed-batching.util';
import type { HealthStatusTracker } from '../utils/health-status.util';
import { debug, error, success, warn } from '../utils/logger';
import { authorizeDiscordCommand } from './discord-command-authorization';
import { renderMatchMap } from './match-map.service';
import type { MatchEmbed, MatchPresentationService } from './match-presentation.service';
import type { MatchProcessingService } from './match-processing.service';
import { renderMatchReplay } from './match-replay.service';

type SendableTextChannel = TextBasedChannel & {
  send(options: {
    embeds?: EmbedBuilder[];
    files?: { attachment: Buffer; name: string }[];
  }): Promise<unknown>;
};

interface ChannelPermissionSnapshot {
  has(permission: bigint): boolean;
}

interface ChannelWithPermissionResolver {
  permissionsFor(user: unknown): ChannelPermissionSnapshot | null;
}

const DISCORD_MISSING_ACCESS = 50001;
const DISCORD_MISSING_PERMISSIONS = 50013;
const DISCORD_UNKNOWN_INTERACTION = 10062;
const DISCORD_STARTUP_ATTEMPTS = 3;
const DISCORD_RETRY_DELAY_MS = 1000;

export interface DiscordBotDependencies {
  replayEnabled?: boolean;
  client: Client;
  rest: REST;
  token: string;
  clientId: string;
  authorizedChannelId: string;
  authorizedGuildId?: string;
  adminRoleIds?: string[];
  pubgClient: PubgClient;
  playerRepository: PlayerRepository;
  processedMatchRepository: ProcessedMatchRepository;
  matchProcessing: MatchProcessingService;
  matchPresentation: MatchPresentationService;
  healthTracker?: HealthStatusTracker;
}

export class DiscordBotService {
  private readonly deps: DiscordBotDependencies;

  public constructor(deps: DiscordBotDependencies) {
    this.deps = deps;
    this.setupEventHandlers();
  }

  public async initialize(): Promise<void> {
    await this.registerCommandsWithRetry();
    await this.loginWithRetry();
    this.deps.healthTracker?.markDiscordReady(true);
  }

  public async destroy(): Promise<void> {
    this.deps.healthTracker?.markDiscordReady(false);
    if (typeof this.deps.client.destroy === 'function') {
      await this.deps.client.destroy();
    }
  }

  private async registerCommandsWithRetry(): Promise<void> {
    debug('Started refreshing application (/) commands.');
    const commandPayload = getDiscordSlashCommandPayload();
    for (let attempt = 1; attempt <= DISCORD_STARTUP_ATTEMPTS; attempt += 1) {
      try {
        await this.deps.rest.put(Routes.applicationCommands(this.deps.clientId), {
          body: commandPayload,
        });
        success('Successfully reloaded application (/) commands.');
        return;
      } catch (err) {
        if (attempt === DISCORD_STARTUP_ATTEMPTS || !this.isTransientDiscordStartupError(err)) {
          error('Error registering slash commands:', err as Error);
          return;
        }
        warn(
          `Discord command registration failed transiently; retrying (${attempt}/${DISCORD_STARTUP_ATTEMPTS}).`
        );
        await new Promise((resolve) => setTimeout(resolve, DISCORD_RETRY_DELAY_MS));
      }
    }
  }

  private async loginWithRetry(): Promise<void> {
    for (let attempt = 1; attempt <= DISCORD_STARTUP_ATTEMPTS; attempt += 1) {
      try {
        await this.deps.client.login(this.deps.token);
        return;
      } catch (err) {
        if (attempt === DISCORD_STARTUP_ATTEMPTS || !this.isTransientDiscordStartupError(err)) {
          throw err;
        }
        warn(
          `Discord gateway login failed transiently; retrying (${attempt}/${DISCORD_STARTUP_ATTEMPTS}).`
        );
        await new Promise((resolve) => setTimeout(resolve, DISCORD_RETRY_DELAY_MS));
      }
    }
  }

  private isTransientDiscordStartupError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const value = err as { code?: unknown; message?: unknown };
    const code = typeof value.code === 'string' ? value.code : '';
    const message = typeof value.message === 'string' ? value.message.toLowerCase() : '';
    return (
      ['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT'].includes(code) ||
      message.includes('opening handshake has timed out')
    );
  }

  private async matchMessage(embeds: MatchEmbed[], canAttach = true) {
    const source = embeds[0]?.mapSource;
    if (!source || !canAttach) return { payload: { embeds } };
    const { summary, events } = source;
    const { assets } = this.deps.pubgClient;
    try {
      const map = await renderMatchMap(summary, events, assets);
      if (!map) return { payload: { embeds } };
      const main = new EmbedBuilder(embeds[0].toJSON()).setImage('attachment://match-map.png');
      return {
        payload: {
          embeds: [main, ...embeds.slice(1)],
          files: [{ attachment: map, name: 'match-map.png' }],
        },
        replayContext: { source, map },
      };
    } catch (err) {
      warn(`Skipping map for ${summary.matchId}: ${(err as Error).message}`);
      return { payload: { embeds } };
    }
  }

  private async sendReplayAttachment(
    replayContext: { source: NonNullable<MatchEmbed['mapSource']>; map: Buffer } | undefined,
    send: (options: { files: { attachment: Buffer; name: string }[] }) => Promise<unknown>
  ): Promise<void> {
    if (!this.deps.replayEnabled || !replayContext) return;
    const { summary, events } = replayContext.source;
    try {
      const video = await renderMatchReplay(
        summary,
        events,
        this.deps.pubgClient.assets,
        replayContext.map
      );
      if (video) {
        await send({ files: [{ attachment: video, name: 'match-replay.mp4' }] });
      }
    } catch (err) {
      warn(`Skipping replay for ${summary.matchId}: ${(err as Error).message}`);
    }
  }

  public async sendEmbedBatches(
    channelId: string,
    batches: EmbedBuilder[][],
    options?: {
      startBatchIndex?: number;
      onBatchSent?: (sentBatchCount: number) => Promise<void>;
    }
  ): Promise<void> {
    const channel = await this.fetchTextChannel(channelId);
    const startIndex = Math.max(0, options?.startBatchIndex ?? 0);
    let pendingReplay: { source: NonNullable<MatchEmbed['mapSource']>; map: Buffer } | undefined;

    for (let index = startIndex; index < batches.length; index += 1) {
      try {
        const canAttach = this.getBotChannelPermissions(channel)?.has(
          PermissionFlagsBits.AttachFiles
        );
        const { payload, replayContext } = await this.matchMessage(batches[index], canAttach);
        if (replayContext) pendingReplay = replayContext;
        await channel.send(payload);
      } catch (err) {
        this.throwDiscordChannelAccessError(channelId, err, channel);
      }

      // Residual distributed-systems risk: if Discord accepts a batch request but its
      // acknowledgement is lost before onBatchSent persists, that single batch may be
      // resent once because Discord and PostgreSQL cannot share a transaction.
      await options?.onBatchSent?.(index + 1);
    }

    await this.sendReplayAttachment(pendingReplay, (msg) => channel.send(msg));
  }

  public async sendAnalyzedMatch(
    channelId: string,
    analyzedMatch: AnalyzedMatch,
    options?: {
      startBatchIndex?: number;
      onBatchSent?: (sentBatchCount: number) => Promise<void>;
    }
  ): Promise<number> {
    const embeds = this.deps.matchPresentation.createEmbeds(analyzedMatch);
    if (embeds.length === 0) {
      error('No embeds were created for match summary');
      return 0;
    }

    const batches = createEmbedBatches(embeds);
    await this.sendEmbedBatches(channelId, batches, options);
    return batches.length;
  }

  public async validateChannelAccess(channelId: string): Promise<void> {
    await this.fetchTextChannel(channelId);
  }

  private async fetchTextChannel(channelId: string): Promise<SendableTextChannel> {
    try {
      const channel = await this.deps.client.channels.fetch(channelId);
      if (!channel) {
        throw new Error(`Could not find channel with ID ${channelId}`);
      }

      if (!channel.isTextBased()) {
        throw new Error(
          `Configured Discord channel ${channelId} is not a text-based channel. Resolved type=${channel.type}.`
        );
      }

      if (channel.type !== ChannelType.GuildText) {
        throw new Error(
          `Configured Discord channel ${channelId} must be a normal guild text channel. Resolved type=${channel.type}.`
        );
      }

      if (typeof (channel as { send?: unknown }).send !== 'function') {
        throw new Error(
          `Configured Discord channel ${channelId} is text-based but does not support sending messages. Resolved type=${channel.type}.`
        );
      }

      const sendableChannel = channel as SendableTextChannel;
      this.throwIfMissingRequiredChannelPermissions(channelId, sendableChannel);

      return sendableChannel;
    } catch (err) {
      this.throwDiscordChannelAccessError(channelId, err);
    }
  }

  private throwIfMissingRequiredChannelPermissions(
    channelId: string,
    channel: SendableTextChannel
  ): void {
    const missingPermissions = this.getMissingRequiredChannelPermissions(channel);
    if (missingPermissions.length === 0) {
      return;
    }

    throw new Error(
      `Discord bot is missing required channel permissions for ${channelId}: ${missingPermissions.join(', ')}. ${this.formatDiscordChannelDiagnostics(channel)}`
    );
  }

  private getMissingRequiredChannelPermissions(channel: SendableTextChannel): string[] {
    const permissions = this.getBotChannelPermissions(channel);
    if (!permissions) {
      return [];
    }

    const requiredPermissions = [
      ['ViewChannel', PermissionFlagsBits.ViewChannel],
      ['SendMessages', PermissionFlagsBits.SendMessages],
      ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
    ] as const;

    return requiredPermissions
      .filter(([, permission]) => !permissions.has(permission))
      .map(([name]) => name);
  }

  private throwDiscordChannelAccessError(
    channelId: string,
    err: unknown,
    channel?: Channel | TextBasedChannel | SendableTextChannel
  ): never {
    if (this.isDiscordAccessError(err)) {
      throw new Error(
        `Discord bot cannot access channel ${channelId}. ${[
          this.formatDiscordError(err),
          this.formatDiscordChannelDiagnostics(channel),
        ]
          .filter(Boolean)
          .join(' ')}`
      );
    }

    throw err;
  }

  private isDiscordAccessError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
      return false;
    }

    const code = (err as { code?: unknown }).code;
    return code === DISCORD_MISSING_ACCESS || code === DISCORD_MISSING_PERMISSIONS;
  }

  private isUnknownInteraction(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === DISCORD_UNKNOWN_INTERACTION
    );
  }

  private formatDiscordError(err: unknown): string {
    const discordError = err as { code?: unknown; message?: unknown };
    const code = discordError.code ? `${discordError.code}` : 'unknown';
    const message =
      typeof discordError.message === 'string' && discordError.message
        ? discordError.message
        : 'Unknown Discord error';

    return `Discord error ${code} ${message}.`;
  }

  private formatDiscordChannelDiagnostics(channel?: Channel | TextBasedChannel): string {
    const botUser = this.deps.client.user;
    const channelLike = channel as
      | {
          id?: string;
          name?: string;
          guild?: { id?: string; name?: string };
          permissionsFor?: unknown;
          type?: unknown;
        }
      | undefined;

    const bot = botUser ? `Bot=${botUser.tag ?? 'unknown'} (${botUser.id}).` : 'Bot=not logged in.';
    const channelInfo = channelLike
      ? `Channel=#${channelLike.name ?? 'unknown'} (${channelLike.id ?? 'unknown'}, type=${channelLike.type ?? 'unknown'}).`
      : 'Channel=unresolved.';
    const guildInfo = channelLike?.guild
      ? `Guild=${channelLike.guild.name ?? 'unknown'} (${channelLike.guild.id ?? 'unknown'}).`
      : 'Guild=unknown.';

    return `${bot} ${channelInfo} ${guildInfo} ${this.formatBotChannelPermissions(channelLike)}`;
  }

  private getBotChannelPermissions(channel?: unknown): ChannelPermissionSnapshot | null {
    if (!this.hasPermissionResolver(channel) || !this.deps.client.user) {
      return null;
    }

    return channel.permissionsFor(this.deps.client.user);
  }

  private hasPermissionResolver(channel: unknown): channel is ChannelWithPermissionResolver {
    return (
      !!channel &&
      typeof channel === 'object' &&
      typeof (channel as { permissionsFor?: unknown }).permissionsFor === 'function'
    );
  }

  private formatBotChannelPermissions(channel?: unknown): string {
    try {
      const permissions = this.getBotChannelPermissions(channel);
      if (!permissions) {
        return 'Permissions: unknown.';
      }

      const checks = [
        ['ViewChannel', PermissionFlagsBits.ViewChannel],
        ['SendMessages', PermissionFlagsBits.SendMessages],
        ['SendMessagesInThreads', PermissionFlagsBits.SendMessagesInThreads],
        ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
        ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
      ] as const;

      return `Permissions: ${checks
        .map(([name, permission]) => `${name}=${permissions.has(permission) ? 'yes' : 'no'}`)
        .join(', ')}.`;
    } catch (err) {
      return `Permissions: unavailable (${(err as Error).message}).`;
    }
  }

  private setupEventHandlers(): void {
    this.deps.client.on(Events.ShardDisconnect, () => {
      warn('Discord gateway shard disconnected');
      this.deps.healthTracker?.markDiscordReady(false);
    });
    this.deps.client.on(Events.Invalidated, () => {
      warn('Discord gateway session invalidated');
      this.deps.healthTracker?.markDiscordReady(false);
    });
    this.deps.client.on(Events.ShardResume, () => {
      this.deps.healthTracker?.markDiscordReady(true);
    });
    this.deps.client.on(Events.ShardReady, () => {
      this.deps.healthTracker?.markDiscordReady(true);
    });

    this.deps.client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isChatInputCommand()) return;

      const decision = authorizeDiscordCommand(interaction, {
        authorizedChannelId: this.deps.authorizedChannelId,
        authorizedGuildId: this.deps.authorizedGuildId,
        adminRoleIds: this.deps.adminRoleIds,
      });

      if (!decision.allowed) {
        warn('Unauthorized Discord command rejected', {
          commandName: interaction.commandName,
          userId: interaction.user?.id,
          channelId: interaction.channelId,
          guildId: interaction.guildId,
          reason: decision.reason,
        });

        const unauthorizedEmbed = new EmbedBuilder()
          .setColor(0xff0000)
          .setTitle('⛔ Unauthorized')
          .setDescription(decision.reason)
          .setTimestamp()
          .setFooter({ text: 'PUBG Tracker Bot' });

        try {
          await interaction.reply({ embeds: [unauthorizedEmbed], flags: MessageFlags.Ephemeral });
        } catch (responseErr) {
          warn(
            `Unable to deliver unauthorized Discord command response: ${this.formatDiscordError(responseErr)}`
          );
        }
        return;
      }

      try {
        switch (interaction.commandName) {
          case 'add':
            await this.handleAddPlayer(interaction);
            break;
          case 'remove':
            await this.handleRemovePlayer(interaction);
            break;
          case 'list':
            await this.handleListPlayers(interaction);
            break;
          case 'removelastmatch':
            await this.handleRemoveLastMatch(interaction);
            break;
          case 'removematch':
            await this.handleRemoveMatch(interaction);
            break;
          case 'processmatch':
            await this.handleProcessMatch(interaction);
            break;
        }
      } catch (err) {
        error('Error handling command:', err as Error);
        if (this.isUnknownInteraction(err)) {
          warn('Discord interaction expired before it could be acknowledged.');
          return;
        }
        const errorEmbed = new EmbedBuilder()
          .setColor(0xff0000)
          .setTitle('❌ Error')
          .setDescription('An unexpected error occurred while processing your command.')
          .setTimestamp();

        try {
          if (interaction.replied || interaction.deferred) {
            await interaction.followUp({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral });
          } else {
            await interaction.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral });
          }
        } catch (responseErr) {
          warn(
            `Unable to deliver Discord command error response: ${this.formatDiscordError(responseErr)}`
          );
        }
      }
    });
  }

  private async handleAddPlayer(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const playerName = interaction.options.getString('playername', true);

    try {
      const playerResponse = await this.deps.pubgClient.players.getPlayerByName(playerName);
      const player = Array.isArray(playerResponse.data)
        ? playerResponse.data[0]
        : (playerResponse.data as Player);

      await this.deps.playerRepository.savePlayer({
        id: player.id,
        type: player.type,
        attributes: player.attributes,
        relationships: player.relationships,
      });

      const successEmbed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle('✅ Player Added')
        .setDescription(`Successfully added **${playerName}** to monitoring list`)
        .addFields(
          { name: 'Player ID', value: player.id, inline: true },
          { name: 'Platform', value: 'Steam', inline: true }
        )
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });

      await interaction.editReply({ embeds: [successEmbed] });
    } catch (error) {
      const err = error as Error;
      const errorEmbed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('❌ Error Adding Player')
        .setDescription(`Failed to add player **${playerName}**`)
        .addFields({ name: 'Error Details', value: err.message })
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });

      await interaction.editReply({ embeds: [errorEmbed] });
    }
  }

  private async handleRemovePlayer(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const playerName = interaction.options.getString('playername', true);

    try {
      await this.deps.playerRepository.removePlayer(playerName);
      const successEmbed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle('✅ Player Removed')
        .setDescription(`Successfully removed **${playerName}** from monitoring list`)
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });

      await interaction.editReply({ embeds: [successEmbed] });
    } catch (error) {
      const err = error as Error;
      const errorEmbed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('❌ Error Removing Player')
        .setDescription(`Failed to remove player **${playerName}**`)
        .addFields({ name: 'Error Details', value: err.message })
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });

      await interaction.editReply({ embeds: [errorEmbed] });
    }
  }

  private async handleListPlayers(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const players = await this.deps.playerRepository.getAllPlayers();

    const embed = new EmbedBuilder()
      .setColor(0x0099ff)
      .setTitle('📋 Monitored Players')
      .setTimestamp()
      .setFooter({ text: 'PUBG Tracker Bot' });

    if (players.length === 0) {
      embed.setDescription('No players are currently being monitored');
    } else {
      const playerList = players.map((p, index) => `${index + 1}. ${p.name}`).join('\n');
      embed
        .setDescription(playerList)
        .addFields({ name: 'Total Players', value: players.length.toString(), inline: true });
    }

    await interaction.editReply({ embeds: [embed] });
  }

  private async handleRemoveLastMatch(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const userName = interaction.user.username;
    debug(`User ${userName} requested to remove last match`);

    try {
      const lastMatch = await this.deps.processedMatchRepository.getLastProcessedMatch();

      if (!lastMatch) {
        debug(`No matches found to remove for user ${userName}`);
        const noMatchEmbed = new EmbedBuilder()
          .setColor(0xffa500)
          .setTitle('⚠️ No Matches Found')
          .setDescription('There are no processed matches to remove.')
          .setTimestamp()
          .setFooter({ text: 'PUBG Tracker Bot' });

        await interaction.editReply({ embeds: [noMatchEmbed] });
        return;
      }

      debug(
        `Found last match to remove: ${lastMatch.matchId} processed at ${lastMatch.processedAt}`
      );

      const removedMatchId = lastMatch.matchId;
      if (await this.deps.processedMatchRepository.removeProcessedMatch(removedMatchId)) {
        success(`Successfully removed last match ${removedMatchId} by user ${userName}`);
        const successEmbed = new EmbedBuilder()
          .setColor(0x00ff00)
          .setTitle('✅ Last Match Removed')
          .setDescription('Successfully removed the last processed match from tracking.')
          .addFields(
            { name: 'Match ID', value: removedMatchId, inline: true },
            {
              name: 'Processed At',
              value: lastMatch.processedAt.toLocaleString('en-ZA', {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: 'Africa/Johannesburg',
              }),
              inline: true,
            }
          )
          .setTimestamp()
          .setFooter({ text: 'PUBG Tracker Bot' });

        await interaction.editReply({ embeds: [successEmbed] });
      } else {
        throw new Error('Failed to remove the match from database');
      }
    } catch (err) {
      const errorObj = err as Error;
      error(`Error removing last match for user ${userName}: ${errorObj.message}`);
      const errorEmbed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('❌ Error Removing Match')
        .setDescription('Failed to remove the last processed match.')
        .addFields({ name: 'Error Details', value: errorObj.message })
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });

      await interaction.editReply({ embeds: [errorEmbed] });
    }
  }

  private async handleRemoveMatch(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const userName = interaction.user.username;
    const matchId = interaction.options.getString('matchid', true);
    debug(`User ${userName} requested to remove match ${matchId}`);

    try {
      const deleted = await this.deps.processedMatchRepository.removeProcessedMatch(matchId);

      if (deleted) {
        const successEmbed = new EmbedBuilder()
          .setColor(0x00ff00)
          .setTitle('✅ Match Removed')
          .setDescription('Successfully removed the processed match from tracking.')
          .addFields({ name: 'Match ID', value: matchId, inline: true })
          .setTimestamp()
          .setFooter({ text: 'PUBG Tracker Bot' });
        await interaction.editReply({ embeds: [successEmbed] });
      } else {
        const notFoundEmbed = new EmbedBuilder()
          .setColor(0xffa500)
          .setTitle('⚠️ Match Not Found')
          .setDescription('No processed match with that matchId exists.')
          .addFields({ name: 'Match ID', value: matchId, inline: true })
          .setTimestamp()
          .setFooter({ text: 'PUBG Tracker Bot' });
        await interaction.editReply({ embeds: [notFoundEmbed] });
      }
    } catch (err) {
      const errorObj = err as Error;
      error(`Error removing match ${matchId} for user ${userName}: ${errorObj.message}`);
      const errorEmbed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('❌ Error Removing Match')
        .setDescription('Failed to remove the processed match.')
        .addFields({ name: 'Error Details', value: errorObj.message })
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });
      await interaction.editReply({ embeds: [errorEmbed] });
    }
  }

  private async handleProcessMatch(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    const userName = interaction.user.username;
    const matchId = interaction.options.getString('matchid', true);
    debug(`User ${userName} requested to process match ${matchId}`);

    let firstBatchSent = false;

    try {
      const monitoredPlayers = await this.deps.playerRepository.getAllPlayers();
      const result = await this.deps.matchProcessing.loadAndAnalyzeMatch(
        matchId,
        monitoredPlayers.map((player) => player.pubgId)
      );

      if (!result.analyzedMatch) {
        await interaction.editReply({ embeds: [this.createNoMonitoredPlayersEmbed(matchId)] });
        return;
      }

      debug(
        `Built match summary with ${result.analyzedMatch.summary.players.length} roster players for ${matchId}`
      );
      const embeds = this.deps.matchPresentation.createEmbeds(result.analyzedMatch);

      if (embeds.length > 0) {
        const batches = createEmbedBatches(embeds);
        let pendingReplay:
          | { source: NonNullable<MatchEmbed['mapSource']>; map: Buffer }
          | undefined;
        for (const [index, batch] of batches.entries()) {
          if (index === 0) {
            const { payload, replayContext } = await this.matchMessage(
              batch,
              interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)
            );
            pendingReplay = replayContext;
            await interaction.editReply(payload);
            firstBatchSent = true;
          } else {
            await interaction.followUp({ embeds: batch });
          }
        }
        await this.sendReplayAttachment(pendingReplay, (msg) => interaction.followUp(msg));

        success(`Successfully processed match ${matchId} for user ${userName}`);
      } else {
        throw new Error('Failed to create match summary embeds');
      }
    } catch (err) {
      const rawMessage = err instanceof Error && err.message ? err.message : String(err || '');
      const safeDetails = rawMessage.trim().slice(0, 1000) || 'Unknown error';
      error(`Error processing match ${matchId} for user ${userName}: ${safeDetails}`);
      const errorEmbed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('❌ Error Processing Match')
        .setDescription('Failed to process the specified match.')
        .addFields(
          { name: 'Match ID', value: matchId, inline: true },
          { name: 'Error Details', value: safeDetails, inline: false }
        )
        .setTimestamp()
        .setFooter({ text: 'PUBG Tracker Bot' });
      if (firstBatchSent) {
        await interaction.followUp({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral });
      } else {
        await interaction.editReply({ embeds: [errorEmbed] });
      }
    }
  }

  private createNoMonitoredPlayersEmbed(matchId: string): EmbedBuilder {
    return new EmbedBuilder()
      .setColor(0xffa500)
      .setTitle('⚠️ No Monitored Players Found')
      .setDescription('None of your monitored players participated in this match.')
      .addFields({ name: 'Match ID', value: matchId, inline: true })
      .setTimestamp()
      .setFooter({ text: 'PUBG Tracker Bot' });
  }
}
