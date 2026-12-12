import { config } from 'dotenv';
import { type Application, createApplication } from './app';
import { loadConfig } from './config/config';
import { database, discord, error, monitor, shutdown, startup, warn } from './utils/logger';

let shuttingDown = false;

async function main(): Promise<void> {
  let app: Application | undefined;

  try {
    config();
    const appConfig = loadConfig(process.env);
    app = createApplication(appConfig);
    app.healthTracker.markStarting();

    startup('Starting PUBG Tracker Bot...');

    database('Connecting to PostgreSQL...');
    await app.prisma.$connect();
    database('Connected to PostgreSQL successfully');

    discord('Initializing Discord bot...');
    await app.discordBot.initialize();

    setupGracefulShutdown(app, appConfig.monitoring.shutdownTimeoutMs);

    monitor('Starting match monitoring...');
    await app.matchMonitor.startMonitoring();
  } catch (err) {
    const errObj = err instanceof Error ? err : new Error(String(err));
    app?.healthTracker.markUnhealthy(errObj.message);
    error('Fatal error during startup:', errObj);
    process.exit(1);
  }
}

function setupGracefulShutdown(app: Application, shutdownTimeoutMs: number): void {
  process.on('SIGINT', () => {
    void handleShutdown(app, shutdownTimeoutMs, 0);
  });
  process.on('SIGTERM', () => {
    void handleShutdown(app, shutdownTimeoutMs, 0);
  });

  process.on('uncaughtException', (err) => {
    error('Uncaught exception:', err);
    void handleShutdown(app, shutdownTimeoutMs, 1);
  });

  process.on('unhandledRejection', (reason) => {
    error('Unhandled rejection:', reason as Error);
    void handleShutdown(app, shutdownTimeoutMs, 1);
  });
}

async function handleShutdown(
  app: Application,
  shutdownTimeoutMs: number,
  exitCode: number
): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  shutdown('Shutting down gracefully...');

  const hardDeadlineTimer = setTimeout(() => {
    error('Shutdown exceeded bounded deadline; forcing exit', { shutdownTimeoutMs });
    process.exit(1);
  }, shutdownTimeoutMs);
  hardDeadlineTimer.unref?.();

  try {
    const stoppedCleanly = await app.matchMonitor.stopAndWait(shutdownTimeoutMs);
    if (!stoppedCleanly) {
      warn('Match monitor did not stop cleanly within shutdown timeout', { shutdownTimeoutMs });
    }

    await app.discordBot.destroy();
    app.healthTracker.markUnhealthy('Application shutting down');
    await app.prisma.$disconnect();
    clearTimeout(hardDeadlineTimer);
    shutdown('Shutdown complete');
    process.exit(exitCode);
  } catch (err) {
    clearTimeout(hardDeadlineTimer);
    error('Error during shutdown:', err as Error);
    process.exit(1);
  }
}

main().catch((err) => {
  error('Unhandled error in main:', err as Error);
  process.exit(1);
});
