import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateHealthStatus,
  type HealthStatusSnapshot,
  HealthStatusTracker,
  readHealthStatusFile,
} from '../../../src/utils/health-status.util';

describe('health-status.util', () => {
  let tempDir: string;
  let healthFilePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pubg-health-status-'));
    healthFilePath = path.join(tempDir, 'nested', 'health.json');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('HealthStatusTracker', () => {
    it('tracks starting -> healthy -> unhealthy transitions and persists to disk', () => {
      const tracker = new HealthStatusTracker({
        filePath: healthFilePath,
        checkIntervalMs: 90_000,
      });

      tracker.markStarting();
      const starting = readHealthStatusFile(healthFilePath);
      expect(starting).toMatchObject({
        status: 'starting',
        discordReady: false,
        monitoringActive: false,
        checkIntervalMs: 90_000,
      });
      expect(evaluateHealthStatus(starting).healthy).toBe(false);

      tracker.markDiscordReady(true);
      const halfReady = readHealthStatusFile(healthFilePath);
      expect(halfReady).toMatchObject({
        status: 'starting',
        discordReady: true,
        monitoringActive: false,
      });
      expect(evaluateHealthStatus(halfReady).healthy).toBe(false);

      tracker.markMonitoringActive(true);
      expect(evaluateHealthStatus(tracker.getSnapshot()).healthy).toBe(false);
      tracker.recordCycleCompleted();
      const healthy = readHealthStatusFile(healthFilePath);
      expect(healthy).toMatchObject({
        status: 'healthy',
        discordReady: true,
        monitoringActive: true,
      });
      expect(evaluateHealthStatus(healthy)).toEqual({
        healthy: true,
        reason: 'Service is healthy',
      });

      const cycleTime = new Date('2026-12-12T06:00:00.000Z');
      tracker.recordCycleError('PUBG API 503', cycleTime);
      expect(tracker.getSnapshot()).toMatchObject({
        status: 'healthy',
        lastError: 'PUBG API 503',
        updatedAt: cycleTime.toISOString(),
      });

      const completedTime = new Date('2026-12-12T06:01:30.000Z');
      tracker.recordCycleCompleted(completedTime);
      expect(tracker.getSnapshot()).toMatchObject({
        status: 'healthy',
        lastCycleCompletedAt: completedTime.toISOString(),
        updatedAt: completedTime.toISOString(),
      });
      expect(tracker.getSnapshot().lastError).toBeUndefined();

      tracker.markUnhealthy('Shutting down');
      const unhealthy = readHealthStatusFile(healthFilePath);
      expect(unhealthy).toMatchObject({
        status: 'unhealthy',
        lastError: 'Shutting down',
      });
      expect(evaluateHealthStatus(unhealthy)).toEqual({
        healthy: false,
        reason: 'Service status is unhealthy: Shutting down',
      });
    });

    it('marks unhealthy when readiness drops after becoming healthy and touch preserves state', () => {
      const tracker = new HealthStatusTracker({
        filePath: healthFilePath,
        checkIntervalMs: 60_000,
      });

      tracker.markDiscordReady(true);
      tracker.markMonitoringActive(true);
      expect(evaluateHealthStatus(tracker.getSnapshot()).healthy).toBe(false);
      tracker.recordCycleCompleted();
      expect(tracker.getSnapshot().status).toBe('healthy');

      tracker.markDiscordReady(false);
      expect(tracker.getSnapshot()).toMatchObject({
        status: 'unhealthy',
        discordReady: false,
        monitoringActive: true,
      });

      const beforeTouch = tracker.getSnapshot();
      tracker.touch();
      const afterTouch = tracker.getSnapshot();
      expect(afterTouch.status).toBe(beforeTouch.status);
      expect(afterTouch.discordReady).toBe(beforeTouch.discordReady);
      expect(afterTouch.monitoringActive).toBe(beforeTouch.monitoringActive);
    });

    it('catches and warns on persistence errors without throwing', () => {
      const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw new Error('disk full');
      });

      const tracker = new HealthStatusTracker({
        filePath: healthFilePath,
        checkIntervalMs: 90_000,
      });

      expect(() => tracker.markStarting()).not.toThrow();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    });
  });

  describe('readHealthStatusFile', () => {
    it('returns null for missing, corrupt, or invalid health files', () => {
      expect(readHealthStatusFile(path.join(tempDir, 'missing.json'))).toBeNull();

      const corruptPath = path.join(tempDir, 'corrupt.json');
      fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
      expect(readHealthStatusFile(corruptPath)).toBeNull();

      const invalidShapePath = path.join(tempDir, 'invalid-shape.json');
      fs.writeFileSync(invalidShapePath, JSON.stringify({ status: 'unknown' }), 'utf8');
      expect(readHealthStatusFile(invalidShapePath)).toBeNull();
    });
  });

  describe('evaluateHealthStatus', () => {
    const baseNowMs = Date.parse('2026-12-12T06:10:00.000Z');

    function makeSnapshot(overrides: Partial<HealthStatusSnapshot> = {}): HealthStatusSnapshot {
      return {
        status: 'healthy',
        updatedAt: new Date(baseNowMs).toISOString(),
        discordReady: true,
        monitoringActive: true,
        checkIntervalMs: 90_000,
        lastCycleCompletedAt: overrides.updatedAt ?? new Date(baseNowMs).toISOString(),
        ...overrides,
      };
    }

    it('does not let repeated errors or reconnects refresh a stale cycle', () => {
      const tracker = new HealthStatusTracker({ filePath: healthFilePath, checkIntervalMs: 60000 });
      tracker.markDiscordReady(true);
      tracker.markMonitoringActive(true);
      expect(evaluateHealthStatus(tracker.getSnapshot()).healthy).toBe(false);
      tracker.recordCycleCompleted();
      tracker.recordCycleCompleted(new Date(Date.now() - 150000));
      tracker.recordCycleError('database unavailable');
      tracker.markDiscordReady(true);
      expect(evaluateHealthStatus(tracker.getSnapshot()).healthy).toBe(false);
      tracker.recordCycleCompleted();
      expect(evaluateHealthStatus(tracker.getSnapshot()).healthy).toBe(true);
    });

    it('keeps a long multi-match cycle healthy when real progress is recorded and fails if progress stalls', () => {
      const tracker = new HealthStatusTracker({ filePath: healthFilePath, checkIntervalMs: 90_000 });
      const t0 = Date.parse('2026-12-12T07:00:00.000Z');
      tracker.markDiscordReady(true);
      tracker.markMonitoringActive(true);
      tracker.recordCycleCompleted(new Date(t0));

      // 200s after previous cycle (past 180s max), match 1 completes at t0 + 160s
      tracker.recordProgress(new Date(t0 + 160_000));
      expect(evaluateHealthStatus(tracker.getSnapshot(), t0 + 200_000)).toEqual({
        healthy: true,
        reason: 'Service is healthy',
      });

      // If no further progress occurs for > 180s after lastProgressAt, health check fails as stale
      expect(evaluateHealthStatus(tracker.getSnapshot(), t0 + 340_001)).toEqual({
        healthy: false,
        reason: 'Health status is stale (180001ms old, max 180000ms)',
      });
    });

    it('reports unhealthy for invalid lastProgressAt timestamps', () => {
      expect(
        evaluateHealthStatus(makeSnapshot({ lastProgressAt: 'not-a-date' }), baseNowMs)
      ).toEqual({
        healthy: false,
        reason: 'Health status timestamp is invalid',
      });
    });

    it('reports unhealthy when snapshot is null', () => {
      expect(evaluateHealthStatus(null, baseNowMs)).toEqual({
        healthy: false,
        reason: 'Health status file is missing or unreadable',
      });
    });

    it('reports unhealthy for starting, unhealthy, unready discord, or inactive monitoring', () => {
      expect(evaluateHealthStatus(makeSnapshot({ status: 'starting' }), baseNowMs).healthy).toBe(
        false
      );
      expect(evaluateHealthStatus(makeSnapshot({ status: 'unhealthy' }), baseNowMs).healthy).toBe(
        false
      );
      expect(evaluateHealthStatus(makeSnapshot({ discordReady: false }), baseNowMs)).toEqual({
        healthy: false,
        reason: 'Discord client is not ready',
      });
      expect(evaluateHealthStatus(makeSnapshot({ monitoringActive: false }), baseNowMs)).toEqual({
        healthy: false,
        reason: 'Match monitoring is not active',
      });
    });

    it('reports unhealthy for invalid cycle timestamps', () => {
      expect(evaluateHealthStatus(makeSnapshot({ updatedAt: 'not-a-date' }), baseNowMs)).toEqual({
        healthy: false,
        reason: 'Health status timestamp is invalid',
      });
    });

    it('enforces staleness threshold of max(checkIntervalMs * 2, 120_000)', () => {
      // checkIntervalMs = 90_000 => threshold = 180_000
      const atBoundary = makeSnapshot({
        checkIntervalMs: 90_000,
        updatedAt: new Date(baseNowMs - 180_000).toISOString(),
      });
      expect(evaluateHealthStatus(atBoundary, baseNowMs).healthy).toBe(true);

      const pastBoundary = makeSnapshot({
        checkIntervalMs: 90_000,
        updatedAt: new Date(baseNowMs - 180_001).toISOString(),
      });
      expect(evaluateHealthStatus(pastBoundary, baseNowMs)).toEqual({
        healthy: false,
        reason: 'Health status is stale (180001ms old, max 180000ms)',
      });

      // checkIntervalMs = 30_000 => threshold floors at 120_000
      const atFloorBoundary = makeSnapshot({
        checkIntervalMs: 30_000,
        updatedAt: new Date(baseNowMs - 120_000).toISOString(),
      });
      expect(evaluateHealthStatus(atFloorBoundary, baseNowMs).healthy).toBe(true);

      const pastFloorBoundary = makeSnapshot({
        checkIntervalMs: 30_000,
        updatedAt: new Date(baseNowMs - 120_001).toISOString(),
      });
      expect(evaluateHealthStatus(pastFloorBoundary, baseNowMs)).toEqual({
        healthy: false,
        reason: 'Health status is stale (120001ms old, max 120000ms)',
      });
    });
  });
});
