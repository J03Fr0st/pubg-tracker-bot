import { getDiscordSlashCommandPayload } from '../../../src/config/discord-commands';

const { buildCommandPayload } = require('../../../scripts/update-discord-commands') as {
  buildCommandPayload: () => ReturnType<typeof getDiscordSlashCommandPayload>;
};

describe('discord slash command definitions', () => {
  it('keeps runtime command payload and update-discord-commands script payload identical', () => {
    const runtimePayload = getDiscordSlashCommandPayload();
    const scriptPayload = buildCommandPayload();

    expect(scriptPayload).toEqual(runtimePayload);
  });

  it('includes all 6 canonical commands including /processmatch', () => {
    const payload = getDiscordSlashCommandPayload();
    const names = payload.map((command) => command.name);

    expect(names).toEqual([
      'add',
      'remove',
      'list',
      'removelastmatch',
      'removematch',
      'processmatch',
    ]);

    const processMatch = payload.find((command) => command.name === 'processmatch');
    expect(processMatch).toMatchObject({
      name: 'processmatch',
      description: 'Process and display a specific match by matchId',
      options: [
        expect.objectContaining({
          name: 'matchid',
          required: true,
        }),
      ],
    });
  });
});
