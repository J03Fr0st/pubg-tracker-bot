import fs from 'node:fs';
import path from 'node:path';
import { warn } from './logger';

export interface HealthStatusSnapshot {
  status: 'starting' | 'healthy' | 'unhealthy';
  updatedAt: string;
  discordReady: boolean;
  monitoringActive: boolean;
  checkIntervalMs: number;
  lastCycleCompletedAt?: string;
  lastProgressAt?: string;
  lastError?: string;
}

export interface HealthStatusTrackerOptions {
  filePath: string;
  checkIntervalMs: number;
}

export interface HealthEvaluationResult {
  healthy: boolean;
  reason: string;
}

const MIN_STALE_THRESHOLD_MS = 120_000;
const VALID_STATUSES = new Set<HealthStatusSnapshot['status']>([
  'starting',
  'healthy',
  'unhealthy',
]);

function isHealthStatusSnapshot(value: unknown): value is HealthStatusSnapshot {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.status === 'string' &&
    VALID_STATUSES.has(candidate.status as HealthStatusSnapshot['status']) &&
    typeof candidate.updatedAt === 'string' &&
    typeof candidate.discordReady === 'boolean' &&
    typeof candidate.monitoringActive === 'boolean' &&
    typeof candidate.checkIntervalMs === 'number' &&
    Number.isFinite(candidate.checkIntervalMs)
  );
}

export class HealthStatusTracker {
  private readonly filePath: string;
  private snapshot: HealthStatusSnapshot;

  public constructor(options: HealthStatusTrackerOptions) {
    this.filePath = options.filePath;
    this.snapshot = {
      status: 'starting',
      updatedAt: new Date().toISOString(),
      discordReady: false,
      monitoringActive: false,
      checkIntervalMs: options.checkIntervalMs,
    };
  }

  public markStarting(): void {
    this.snapshot = {
      status: 'starting',
      updatedAt: new Date().toISOString(),
      discordReady: false,
      monitoringActive: false,
      checkIntervalMs: this.snapshot.checkIntervalMs,
    };
    this.persist();
  }

  public markDiscordReady(ready: boolean): void {
    this.snapshot.discordReady = ready;
    this.snapshot.updatedAt = new Date().toISOString();
    this.recomputeStatusFromReadiness();
    this.persist();
  }

  public markMonitoringActive(active: boolean): void {
    this.snapshot.monitoringActive = active;
    this.snapshot.updatedAt = new Date().toISOString();
    this.recomputeStatusFromReadiness();
    this.persist();
  }

  public recordCycleCompleted(now: Date = new Date()): void {
    const timestamp = now.toISOString();
    this.snapshot.lastCycleCompletedAt = timestamp;
    this.snapshot.lastProgressAt = timestamp;
    this.snapshot.updatedAt = timestamp;
    delete this.snapshot.lastError;

    if (this.snapshot.discordReady && this.snapshot.monitoringActive) {
      this.snapshot.status = 'healthy';
    }

    this.persist();
  }

  public recordProgress(now: Date = new Date()): void {
    const timestamp = now.toISOString();
    this.snapshot.lastProgressAt = timestamp;
    this.snapshot.updatedAt = timestamp;

    if (this.snapshot.discordReady && this.snapshot.monitoringActive) {
      this.snapshot.status = 'healthy';
    }

    this.persist();
  }

  public recordCycleError(err: string, now: Date = new Date()): void {
    this.snapshot.lastError = err;
    this.snapshot.updatedAt = now.toISOString();
    this.persist();
  }

  public markUnhealthy(reason?: string): void {
    this.snapshot.status = 'unhealthy';
    this.snapshot.updatedAt = new Date().toISOString();
    if (reason !== undefined) {
      this.snapshot.lastError = reason;
    }
    this.persist();
  }

  public touch(): void {
    this.snapshot.updatedAt = new Date().toISOString();
    this.persist();
  }

  public getSnapshot(): HealthStatusSnapshot {
    return { ...this.snapshot };
  }

  private recomputeStatusFromReadiness(): void {
    if (
      this.snapshot.discordReady &&
      this.snapshot.monitoringActive &&
      (this.snapshot.lastCycleCompletedAt || this.snapshot.lastProgressAt)
    ) {
      this.snapshot.status = 'healthy';
      return;
    }

    if (this.snapshot.status === 'healthy') {
      this.snapshot.status = 'unhealthy';
    }
  }

  private persist(): void {
    try {
      const parentDir = path.dirname(this.filePath);
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.snapshot, null, 2), 'utf8');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warn(`Failed to persist health status to ${this.filePath}: ${message}`);
    }
  }
}

export function readHealthStatusFile(filePath: string): HealthStatusSnapshot | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isHealthStatusSnapshot(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function evaluateHealthStatus(
  snapshot: HealthStatusSnapshot | null,
  nowMs: number = Date.now()
): HealthEvaluationResult {
  if (!snapshot) {
    return { healthy: false, reason: 'Health status file is missing or unreadable' };
  }

  if (snapshot.status !== 'healthy') {
    const detail = snapshot.lastError ? `: ${snapshot.lastError}` : '';
    return { healthy: false, reason: `Service status is ${snapshot.status}${detail}` };
  }

  if (!snapshot.discordReady) {
    return { healthy: false, reason: 'Discord client is not ready' };
  }

  if (!snapshot.monitoringActive) {
    return { healthy: false, reason: 'Match monitoring is not active' };
  }

  const activityTimestamps: number[] = [];
  if (snapshot.lastCycleCompletedAt !== undefined) {
    const cycleMs = Date.parse(snapshot.lastCycleCompletedAt);
    if (Number.isNaN(cycleMs)) {
      return { healthy: false, reason: 'Health status timestamp is invalid' };
    }
    activityTimestamps.push(cycleMs);
  }
  if (snapshot.lastProgressAt !== undefined) {
    const progressMs = Date.parse(snapshot.lastProgressAt);
    if (Number.isNaN(progressMs)) {
      return { healthy: false, reason: 'Health status timestamp is invalid' };
    }
    activityTimestamps.push(progressMs);
  }
  if (activityTimestamps.length === 0) {
    return { healthy: false, reason: 'Health status timestamp is invalid' };
  }

  const lastActivityMs = Math.max(...activityTimestamps);
  const intervalMs =
    typeof snapshot.checkIntervalMs === 'number' && Number.isFinite(snapshot.checkIntervalMs)
      ? snapshot.checkIntervalMs
      : 0;
  const maxAgeMs = Math.max(intervalMs * 2, MIN_STALE_THRESHOLD_MS);
  const ageMs = nowMs - lastActivityMs;

  if (ageMs > maxAgeMs) {
    return {
      healthy: false,
      reason: `Health status is stale (${ageMs}ms old, max ${maxAgeMs}ms)`,
    };
  }

  return { healthy: true, reason: 'Service is healthy' };
}
