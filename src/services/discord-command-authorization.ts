import { PermissionFlagsBits } from 'discord.js';

export interface CommandAuthorizationPolicy {
  authorizedChannelId: string;
  authorizedGuildId?: string;
  adminRoleIds?: readonly string[];
}

export type CommandAuthorizationDecision = { allowed: true } | { allowed: false; reason: string };

export const MANAGEMENT_COMMANDS: ReadonlySet<string> = new Set([
  'add',
  'remove',
  'removematch',
  'removelastmatch',
]);

export interface AuthorizableCommandInteraction {
  commandName: string;
  channelId?: string | null;
  guildId?: string | null;
  memberPermissions?: { has(permission: bigint): boolean } | null;
  member?: { roles?: unknown } | null;
}

function hasAuthorizedRole(roles: unknown, adminRoleIds: readonly string[]): boolean {
  if (!roles || adminRoleIds.length === 0) {
    return false;
  }

  if (Array.isArray(roles)) {
    return adminRoleIds.some((roleId) => roles.includes(roleId));
  }

  if (typeof roles === 'object') {
    const cache = (roles as { cache?: unknown }).cache;
    if (
      cache &&
      typeof cache === 'object' &&
      typeof (cache as { has?: unknown }).has === 'function'
    ) {
      const roleCache = cache as { has(roleId: string): boolean };
      return adminRoleIds.some((roleId) => roleCache.has(roleId));
    }
  }

  return false;
}

export function authorizeDiscordCommand(
  interaction: AuthorizableCommandInteraction,
  policy: CommandAuthorizationPolicy
): CommandAuthorizationDecision {
  if (policy.authorizedGuildId && interaction.guildId !== policy.authorizedGuildId) {
    return {
      allowed: false,
      reason: 'This command can only be used in the configured Discord server.',
    };
  }

  if (policy.authorizedChannelId && interaction.channelId !== policy.authorizedChannelId) {
    return {
      allowed: false,
      reason: 'This command can only be used in the configured Discord channel.',
    };
  }

  if (MANAGEMENT_COMMANDS.has(interaction.commandName)) {
    const hasAdminPermission =
      Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) ||
      Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));

    if (hasAdminPermission) {
      return { allowed: true };
    }

    if (
      policy.adminRoleIds &&
      policy.adminRoleIds.length > 0 &&
      hasAuthorizedRole(interaction.member?.roles, policy.adminRoleIds)
    ) {
      return { allowed: true };
    }

    return {
      allowed: false,
      reason: `You must have Manage Server, Administrator, or an authorized admin role to use /${interaction.commandName}.`,
    };
  }

  return { allowed: true };
}
