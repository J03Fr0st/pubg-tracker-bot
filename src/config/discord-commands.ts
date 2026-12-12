import {
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  SlashCommandBuilder,
} from 'discord.js';
import commandDefinitions from './discord-commands.json';

interface DiscordCommandOptionDefinition {
  name: string;
  description: string;
  required: boolean;
}

interface DiscordCommandDefinition {
  name: string;
  description: string;
  options: DiscordCommandOptionDefinition[];
}

export function buildDiscordSlashCommands(): SlashCommandBuilder[] {
  return (commandDefinitions as DiscordCommandDefinition[]).map((definition) => {
    const builder = new SlashCommandBuilder()
      .setName(definition.name)
      .setDescription(definition.description);

    for (const optionDef of definition.options) {
      builder.addStringOption((option) =>
        option
          .setName(optionDef.name)
          .setDescription(optionDef.description)
          .setRequired(optionDef.required)
      );
    }

    return builder;
  });
}

export function getDiscordSlashCommandPayload(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return buildDiscordSlashCommands().map((command) => command.toJSON());
}
