const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const commandDefinitions = require('../src/config/discord-commands.json');

function buildCommandPayload() {
  return commandDefinitions.map((definition) => {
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

    return builder.toJSON();
  });
}

async function updateCommands() {
  const rest = new REST().setToken(process.env.DISCORD_TOKEN);
  const commands = buildCommandPayload();

  try {
    console.log('🔄 Started refreshing application (/) commands...');

    // Register global commands
    const data = await rest.put(Routes.applicationCommands(process.env.DISCORD_CLIENT_ID), {
      body: commands,
    });

    console.log(`✅ Successfully reloaded ${data.length} global application (/) commands:`);
    for (const cmd of data) {
      console.log(`   - /${cmd.name}: ${cmd.description}`);
    }

    // Also register guild-specific commands if DISCORD_GUILD_ID is provided
    if (process.env.DISCORD_GUILD_ID) {
      console.log('\n🔄 Also registering guild-specific commands...');
      const guildData = await rest.put(
        Routes.applicationGuildCommands(
          process.env.DISCORD_CLIENT_ID,
          process.env.DISCORD_GUILD_ID
        ),
        { body: commands }
      );

      console.log(
        `✅ Successfully reloaded ${guildData.length} guild-specific commands for guild ${process.env.DISCORD_GUILD_ID}`
      );
    }

    console.log('\n🎉 Commands updated!');
    console.log('📝 Note: Global commands can take up to 1 hour to appear in Discord.');
    console.log(
      '💡 For instant updates, set DISCORD_GUILD_ID in your .env file for guild-specific commands.'
    );
  } catch (error) {
    console.error('❌ Error updating commands:', error);
    if (error.code === 50001) {
      console.error('💡 Missing Access: Make sure your bot has the "applications.commands" scope.');
    }
    process.exit(1);
  }
}

module.exports = {
  buildCommandPayload,
  updateCommands,
};

if (require.main === module) {
  require('dotenv').config();

  if (!process.env.DISCORD_TOKEN) {
    console.error('❌ DISCORD_TOKEN environment variable is required');
    process.exit(1);
  }

  if (!process.env.DISCORD_CLIENT_ID) {
    console.error('❌ DISCORD_CLIENT_ID environment variable is required');
    process.exit(1);
  }

  updateCommands();
}
