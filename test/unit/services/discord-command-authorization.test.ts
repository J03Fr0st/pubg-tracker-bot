import type { PubgClient } from '@j03fr0st/pubg-ts';
import {
  type Client,
  type EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type REST,
} from 'discord.js';
import type { PlayerRepository } from '../../../src/data/repositories/player.repository';
import type { ProcessedMatchRepository } from '../../../src/data/repositories/processed-match.repository';
import { DiscordBotService } from '../../../src/services/discord-bot.service';
import {
  type AuthorizableCommandInteraction,
  authorizeDiscordCommand,
  type CommandAuthorizationPolicy,
  MANAGEMENT_COMMANDS,
} from '../../../src/services/discord-command-authorization';
import type { MatchPresentationService } from '../../../src/services/match-presentation.service';
import type { MatchProcessingService } from '../../../src/services/match-processing.service';

function createPermissions(allowed: bigint[]) {
  const granted = new Set(allowed);
  return {
    has: (permission: bigint) => granted.has(permission),
  };
}

describe('authorizeDiscordCommand', () => {
  const basePolicy: CommandAuthorizationPolicy = {
    authorizedChannelId: 'channel-123',
    authorizedGuildId: 'guild-123',
    adminRoleIds: ['role-admin-1', 'role-admin-2'],
  };

  it('denies commands invoked outside the configured guild when authorizedGuildId is set', () => {
    const decision = authorizeDiscordCommand(
      {
        commandName: 'list',
        guildId: 'other-guild',
        channelId: 'channel-123',
      },
      basePolicy
    );

    expect(decision).toEqual({
      allowed: false,
      reason: 'This command can only be used in the configured Discord server.',
    });
  });

  it('allows commands from any guild when authorizedGuildId is omitted', () => {
    const decision = authorizeDiscordCommand(
      {
        commandName: 'list',
        guildId: 'any-guild',
        channelId: 'channel-123',
      },
      { authorizedChannelId: 'channel-123' }
    );

    expect(decision).toEqual({ allowed: true });
  });

  it('denies commands invoked outside the configured channel', () => {
    const decision = authorizeDiscordCommand(
      {
        commandName: 'list',
        guildId: 'guild-123',
        channelId: 'other-channel',
      },
      basePolicy
    );

    expect(decision).toEqual({
      allowed: false,
      reason: 'This command can only be used in the configured Discord channel.',
    });
  });

  it.each(['list', 'processmatch'])(
    'allows read command /%s for regular members in the authorized guild and channel',
    (commandName) => {
      const decision = authorizeDiscordCommand(
        {
          commandName,
          guildId: 'guild-123',
          channelId: 'channel-123',
          memberPermissions: createPermissions([]),
          member: { roles: ['role-regular'] },
        },
        basePolicy
      );

      expect(decision).toEqual({ allowed: true });
    }
  );

  it.each([...MANAGEMENT_COMMANDS])(
    'allows management command /%s for members with ManageGuild permission',
    (commandName) => {
      const decision = authorizeDiscordCommand(
        {
          commandName,
          guildId: 'guild-123',
          channelId: 'channel-123',
          memberPermissions: createPermissions([PermissionFlagsBits.ManageGuild]),
        },
        basePolicy
      );

      expect(decision).toEqual({ allowed: true });
    }
  );

  it.each([...MANAGEMENT_COMMANDS])(
    'allows management command /%s for members with Administrator permission',
    (commandName) => {
      const decision = authorizeDiscordCommand(
        {
          commandName,
          guildId: 'guild-123',
          channelId: 'channel-123',
          memberPermissions: createPermissions([PermissionFlagsBits.Administrator]),
        },
        basePolicy
      );

      expect(decision).toEqual({ allowed: true });
    }
  );

  it('allows management commands when member roles array contains an authorized admin role ID', () => {
    const interaction: AuthorizableCommandInteraction = {
      commandName: 'add',
      guildId: 'guild-123',
      channelId: 'channel-123',
      memberPermissions: createPermissions([]),
      member: { roles: ['role-member', 'role-admin-2'] },
    };

    expect(authorizeDiscordCommand(interaction, basePolicy)).toEqual({ allowed: true });
  });

  it('allows management commands when GuildMemberRoleManager cache contains an authorized admin role ID', () => {
    const roleSet = new Set(['role-admin-1']);
    const interaction: AuthorizableCommandInteraction = {
      commandName: 'removematch',
      guildId: 'guild-123',
      channelId: 'channel-123',
      memberPermissions: createPermissions([]),
      member: {
        roles: {
          cache: {
            has: (roleId: string) => roleSet.has(roleId),
          },
        },
      },
    };

    expect(authorizeDiscordCommand(interaction, basePolicy)).toEqual({ allowed: true });
  });

  it.each([...MANAGEMENT_COMMANDS])(
    'denies management command /%s for regular members without admin permissions or roles',
    (commandName) => {
      const decision = authorizeDiscordCommand(
        {
          commandName,
          guildId: 'guild-123',
          channelId: 'channel-123',
          memberPermissions: createPermissions([]),
          member: { roles: ['role-regular'] },
        },
        basePolicy
      );

      expect(decision).toEqual({
        allowed: false,
        reason: `You must have Manage Server, Administrator, or an authorized admin role to use /${commandName}.`,
      });
    }
  );

  it('denies management commands when adminRoleIds is empty and member lacks permissions', () => {
    const decision = authorizeDiscordCommand(
      {
        commandName: 'remove',
        guildId: 'guild-123',
        channelId: 'channel-123',
        memberPermissions: null,
        member: { roles: ['role-admin-1'] },
      },
      {
        authorizedChannelId: 'channel-123',
        authorizedGuildId: 'guild-123',
        adminRoleIds: [],
      }
    );

    expect(decision).toEqual({
      allowed: false,
      reason:
        'You must have Manage Server, Administrator, or an authorized admin role to use /remove.',
    });
  });
});

describe('DiscordBotService command authorization enforcement', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('rejects unauthorized management commands ephemerally without mutating repositories or calling PUBG', async () => {
    let interactionHandler: ((interaction: unknown) => Promise<void>) | undefined;
    const client = {
      on: jest.fn((event: string, handler: (interaction: unknown) => Promise<void>) => {
        if (event === Events.InteractionCreate) {
          interactionHandler = handler;
        }
      }),
    };
    const pubgClient = {
      players: { getPlayerByName: jest.fn() },
    };
    const playerRepository = {
      savePlayer: jest.fn(),
      removePlayer: jest.fn(),
      getAllPlayers: jest.fn(),
    };
    const processedMatchRepository = {
      removeProcessedMatch: jest.fn(),
    };

    new DiscordBotService({
      client: client as unknown as Client,
      rest: {} as REST,
      token: 'token',
      clientId: 'client-id',
      authorizedChannelId: 'channel-123',
      authorizedGuildId: 'guild-123',
      adminRoleIds: ['role-admin'],
      pubgClient: pubgClient as unknown as PubgClient,
      playerRepository: playerRepository as unknown as PlayerRepository,
      processedMatchRepository: processedMatchRepository as unknown as ProcessedMatchRepository,
      matchProcessing: {} as MatchProcessingService,
      matchPresentation: {} as MatchPresentationService,
    });

    const reply = jest.fn().mockResolvedValue(undefined);
    const interaction = {
      isChatInputCommand: () => true,
      commandName: 'add',
      channelId: 'channel-123',
      guildId: 'guild-123',
      user: { id: 'user-42', username: 'RegularUser' },
      memberPermissions: createPermissions([]),
      member: { roles: ['role-regular'] },
      options: { getString: jest.fn(() => 'SomePlayer') },
      reply,
      deferReply: jest.fn(),
    };

    expect(interactionHandler).toBeDefined();
    await interactionHandler?.(interaction);

    expect(reply).toHaveBeenCalledTimes(1);
    const replyPayload = reply.mock.calls[0][0] as { embeds: EmbedBuilder[]; flags: number };
    expect(replyPayload.flags).toBe(MessageFlags.Ephemeral);
    expect(replyPayload.embeds[0]?.toJSON().description).toContain('authorized admin role');
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(pubgClient.players.getPlayerByName).not.toHaveBeenCalled();
    expect(playerRepository.savePlayer).not.toHaveBeenCalled();
    expect(processedMatchRepository.removeProcessedMatch).not.toHaveBeenCalled();
  });
});
