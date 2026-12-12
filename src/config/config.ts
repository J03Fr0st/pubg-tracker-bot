import os from 'node:os';
import path from 'node:path';
import type { Shard } from '@j03fr0st/pubg-ts';
import { success, warn } from '../utils/logger';

const SHARDS = new Set<Shard>([
  'steam',
  'pc-as',
  'pc-eu',
  'pc-jp',
  'pc-kakao',
  'pc-krjp',
  'pc-na',
  'pc-oc',
  'pc-ru',
  'pc-sa',
  'pc-sea',
  'pc-tournament',
  'xbox-as',
  'xbox-eu',
  'xbox-na',
  'xbox-oc',
  'xbox-sa',
  'psn-as',
  'psn-eu',
  'psn-na',
  'psn-oc',
  'stadia-as',
  'stadia-eu',
  'stadia-na',
  'stadia-oc',
  'console',
]);

export const DEFAULT_HEALTH_FILE_PATH = path.join(os.tmpdir(), 'pubg-tracker-bot-health.json');

/**
 * Application configuration
 */
export interface AppConfig {
  // Discord configuration
  discord: {
    token: string;
    clientId: string;
    channelId: string;
    guildId?: string;
    adminRoleIds: string[];
  };

  // PUBG API configuration (rate limiting is managed internally by @j03fr0st/pubg-ts)
  pubg: {
    apiKey: string;
    shard: Shard;
  };

  // Database configuration
  database: {
    url: string;
  };

  // Monitoring configuration
  monitoring: {
    checkIntervalMs: number;
    maxMatchesToProcess: number;
    healthFilePath: string;
    shutdownTimeoutMs: number;
  };

  // LLM coaching configuration
  llm: {
    coachingEnabled: boolean;
    provider: 'openrouter';
    openRouterApiKey?: string;
    openRouterModel?: string;
    timeoutMs: number;
  };
}

/**
 * Validates that a required environment variable exists
 */
function requireEnv(env: NodeJS.ProcessEnv, name: string, defaultValue?: string): string {
  const value = env[name] || defaultValue;
  if (!value) {
    throw new Error(`Required environment variable ${name} is not set`);
  }
  return value;
}

/**
 * Gets a numeric environment variable
 */
function getNumericEnv(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const value = env[name];
  if (!value) {
    return defaultValue;
  }

  const numericValue = Number.parseInt(value, 10);
  if (Number.isNaN(numericValue)) {
    warn(`Environment variable ${name} is not a valid number, using default: ${defaultValue}`);
    return defaultValue;
  }

  return numericValue;
}

function getBooleanEnv(env: NodeJS.ProcessEnv, name: string, defaultValue: boolean): boolean {
  const value = env[name];
  if (!value) {
    return defaultValue;
  }

  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function getStringListEnv(env: NodeJS.ProcessEnv, name: string): string[] {
  const value = env[name];
  if (!value) {
    return [];
  }

  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Loads and validates application configuration from an explicit environment value.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const shardValue = requireEnv(env, 'PUBG_SHARD', 'steam');
  if (!SHARDS.has(shardValue as Shard)) {
    throw new Error(`PUBG_SHARD is invalid: ${shardValue}`);
  }

  const guildId = env.DISCORD_GUILD_ID?.trim() || undefined;

  return validateConfig({
    discord: {
      token: requireEnv(env, 'DISCORD_TOKEN'),
      clientId: requireEnv(env, 'DISCORD_CLIENT_ID'),
      channelId: requireEnv(env, 'DISCORD_CHANNEL_ID'),
      ...(guildId ? { guildId } : {}),
      adminRoleIds: getStringListEnv(env, 'DISCORD_ADMIN_ROLE_IDS'),
    },
    pubg: {
      apiKey: requireEnv(env, 'PUBG_API_KEY'),
      shard: shardValue as Shard,
    },
    database: {
      url: requireEnv(env, 'DATABASE_URL'),
    },
    monitoring: {
      checkIntervalMs: getNumericEnv(env, 'CHECK_INTERVAL_MS', 90000),
      maxMatchesToProcess: getNumericEnv(env, 'MAX_MATCHES_TO_PROCESS', 3),
      healthFilePath: env.HEALTH_FILE_PATH?.trim() || DEFAULT_HEALTH_FILE_PATH,
      shutdownTimeoutMs: getNumericEnv(env, 'SHUTDOWN_TIMEOUT_MS', 15000),
    },
    llm: {
      coachingEnabled: getBooleanEnv(env, 'LLM_COACHING_ENABLED', false),
      provider: 'openrouter',
      openRouterApiKey: env.OPENROUTER_API_KEY,
      openRouterModel: env.OPENROUTER_MODEL,
      timeoutMs: getNumericEnv(env, 'LLM_TIMEOUT_MS', 8000),
    },
  });
}

/**
 * Validates the application configuration
 * @throws Error if the configuration is invalid
 */
export function validateConfig(configValue: AppConfig): AppConfig {
  // Validate Discord configuration
  if (!configValue.discord.token) {
    throw new Error('Discord token is required');
  }

  if (!configValue.discord.clientId) {
    throw new Error('Discord client ID is required');
  }

  if (!configValue.discord.channelId) {
    throw new Error('Discord channel ID is required');
  }

  // Validate PUBG API configuration
  if (!configValue.pubg.apiKey) {
    throw new Error('PUBG API key is required');
  }

  // Validate database configuration
  if (!configValue.database.url) {
    throw new Error('DATABASE_URL is required');
  }

  // Validate monitoring configuration
  if (configValue.monitoring.checkIntervalMs < 5000) {
    warn('Check interval is very low, this may cause rate limiting issues');
  }

  if (configValue.monitoring.maxMatchesToProcess <= 0) {
    throw new Error('Max matches to process must be greater than 0');
  }

  if (configValue.monitoring.shutdownTimeoutMs <= 0) {
    throw new Error('Shutdown timeout must be greater than 0');
  }

  if (configValue.llm.coachingEnabled && !configValue.llm.openRouterApiKey) {
    warn(
      'LLM coaching is enabled but OPENROUTER_API_KEY is missing; coaching will use template narration'
    );
  }

  if (configValue.llm.timeoutMs <= 0) {
    throw new Error('LLM timeout must be greater than 0');
  }

  success('Configuration validated successfully');
  return configValue;
}
