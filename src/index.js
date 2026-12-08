require('dotenv/config');

const { Client, GatewayIntentBits, ActivityType, Events } = require('discord.js');
const { loadConfig } = require('./config');
const { VoiceManager } = require('./voice');
const { AIClient } = require('./ai');
const { definitions, createHandler } = require('./commands');
const { logger } = require('./logger');

let config;
try {
  config = loadConfig();
} catch (err) {
  logger.error(err.message);
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const voice = new VoiceManager(client, config.channelId, config.reconnectDelay);
const ai = config.ai ? new AIClient(config.ai) : null;
const handler = createHandler({ config, voice, ai });

client.once(Events.ClientReady, async () => {
  logger.info('Logged in as ' + client.user.tag);
  client.user.setActivity('AFK in Voice', { type: ActivityType.Custom });
  try {
    const channel = await voice.connect();
    await channel.guild.commands.set(definitions);
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.guildId === channel.guild.id) handler.onInteraction(interaction);
    });
    logger.info('Ready. Slash commands registered.');
  } catch (err) {
    logger.error('Startup failed: ' + err.message);
    process.exit(1);
  }
});

// If someone moves the bot, stop listening: the people there were never told.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user?.id) return;
  if (newState.channelId && newState.channelId !== config.channelId) {
    handler.endSession().catch((err) => logger.error(err.message));
  }
});

client.on(Events.Error, (err) => logger.error('Client error: ' + err.message));
client.on(Events.Warn, (message) => logger.warn(message));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}, shutting down.`);
  setTimeout(() => process.exit(1), 5000).unref();
  voice.destroy();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await client.destroy();
  process.exit(signal === 'uncaughtException' ? 1 : 0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err);
  shutdown('uncaughtException');
});

client.login(config.token).catch((err) => {
  logger.error('Login failed: ' + err.message);
  process.exit(1);
});
