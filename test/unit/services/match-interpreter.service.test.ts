import { MatchInterpreter } from '../../../src/services/match-interpreter.service';
import { makeMatchResponse } from '../../fixtures/match-response.fixture';

describe('MatchInterpreter', () => {
  const interpreter = new MatchInterpreter();

  it('normalizes metadata, participants, rosters, and telemetry once', () => {
    const match = interpreter.interpret(makeMatchResponse());

    expect(match).toMatchObject({
      matchId: 'match-xyz',
      mapName: 'Baltic_Main',
      gameMode: 'squad-fpp',
      telemetryUrl: 'https://telemetry.example.com/match.json',
    });
    expect(match.playedAt).toEqual(new Date('2026-07-14T08:00:00.000Z'));
    expect(match.rosters[0].participantIds).toEqual(['participant-1', 'participant-2']);
    expect(match.participants.map((player) => player.name)).toEqual([
      'Player1',
      'TeamMate',
      'Opponent',
    ]);
  });

  it('omits telemetry when the match has no telemetry asset', () => {
    const response = makeMatchResponse();
    response.included = response.included.filter((item) => item.type !== 'asset');

    const match = interpreter.interpret(response);

    expect(match).not.toHaveProperty('telemetryUrl');
  });

  it('builds a summary containing the monitored roster and full lobby', () => {
    const summary = interpreter.createSummary(interpreter.interpret(makeMatchResponse()), [
      'Player1',
    ]);

    expect(summary?.players.map((player) => player.name)).toEqual(['Player1', 'TeamMate']);
    expect(summary?.lobbyPlayers).toHaveLength(3);
    expect(summary?.teamRank).toBe(3);
  });

  it('returns null when no monitored player participated', () => {
    const summary = interpreter.createSummary(interpreter.interpret(makeMatchResponse()), [
      'Absent',
    ]);

    expect(summary).toBeNull();
  });

  it('includes a monitored participant without a roster', () => {
    const response = makeMatchResponse();
    const roster = response.included.find(
      (item) => item.type === 'roster' && item.id === 'roster-1'
    );
    if (roster?.type === 'roster') {
      roster.relationships.participants.data = roster.relationships.participants.data.filter(
        (participant) => participant.id !== 'participant-1'
      );
    }

    const summary = interpreter.createSummary(interpreter.interpret(response), ['Player1']);

    expect(summary?.players.map((player) => player.name)).toEqual(['Player1']);
    expect(summary?.teamRank).toBe(3);
  });

  it('deduplicates monitored names while selecting every monitored roster', () => {
    const summary = interpreter.createSummary(interpreter.interpret(makeMatchResponse()), [
      'Player1',
      'Player1',
      'Opponent',
    ]);

    expect(summary?.players.map((player) => player.name)).toEqual([
      'Player1',
      'TeamMate',
      'Opponent',
    ]);
  });

  it('omits team rank when monitored players have different placements', () => {
    const summary = interpreter.createSummary(interpreter.interpret(makeMatchResponse()), [
      'Player1',
      'Opponent',
    ]);

    expect(summary?.teamRank).toBeUndefined();
  });

  it('selects monitored players by accountId even when their display name changed', () => {
    const response = makeMatchResponse();
    const p1 = response.included.find(
      (item) => item.type === 'participant' && item.id === 'participant-1'
    );
    if (p1?.type === 'participant') {
      p1.attributes.stats.name = 'RenamedPlayer1';
    }

    const summary = interpreter.createSummary(interpreter.interpret(response), ['account.1']);

    expect(summary).not.toBeNull();
    expect(summary?.monitoredAccountIds).toEqual(['account.1']);
    expect(summary?.players.map((player) => player.name)).toEqual(['RenamedPlayer1', 'TeamMate']);
    expect(summary?.rosters).toEqual([
      expect.objectContaining({
        rosterId: 'roster-1',
        teamRank: 3,
        won: false,
        monitoredAccountIds: ['account.1'],
        players: [
          expect.objectContaining({ pubgId: 'account.1', name: 'RenamedPlayer1' }),
          expect.objectContaining({ pubgId: 'account.2', name: 'TeamMate' }),
        ],
      }),
    ]);
  });

  it('separates multiple monitored rosters sorted by teamRank and distinguishes monitored vs unmonitored teammates', () => {
    const response = makeMatchResponse();
    // Reverse roster order in included so sorting by teamRank ascending is verified
    response.included = [
      ...response.included.filter((item) => item.type === 'roster').reverse(),
      ...response.included.filter((item) => item.type !== 'roster'),
    ];

    const summary = interpreter.createSummary(interpreter.interpret(response), [
      'account.3',
      'account.1',
    ]);

    expect(summary).not.toBeNull();
    expect(summary?.teamRank).toBeUndefined();
    expect(summary?.monitoredAccountIds).toEqual(['account.1', 'account.3']);
    expect(summary?.rosters).toHaveLength(2);
    expect(summary?.rosters?.[0]).toMatchObject({
      rosterId: 'roster-1',
      teamRank: 3,
      won: false,
      monitoredAccountIds: ['account.1'],
    });
    expect(summary?.rosters?.[0].players.map((p) => p.pubgId)).toEqual(['account.1', 'account.2']);
    expect(summary?.rosters?.[1]).toMatchObject({
      rosterId: 'roster-2',
      teamRank: 10,
      won: false,
      monitoredAccountIds: ['account.3'],
    });
    expect(summary?.rosters?.[1].players.map((p) => p.pubgId)).toEqual(['account.3']);
    expect(summary?.players.map((p) => p.pubgId)).toEqual(['account.1', 'account.2', 'account.3']);
  });

  it('builds a fallback single-player roster for a monitored participant missing from rosters', () => {
    const response = makeMatchResponse();
    const roster = response.included.find(
      (item) => item.type === 'roster' && item.id === 'roster-1'
    );
    if (roster?.type === 'roster') {
      roster.relationships.participants.data = roster.relationships.participants.data.filter(
        (participant) => participant.id !== 'participant-1'
      );
    }

    const summary = interpreter.createSummary(interpreter.interpret(response), ['account.1']);

    expect(summary?.rosters).toEqual([
      {
        rosterId: 'participant-1',
        teamRank: 3,
        won: false,
        players: [expect.objectContaining({ pubgId: 'account.1', name: 'Player1' })],
        monitoredAccountIds: ['account.1'],
      },
    ]);
  });
});
