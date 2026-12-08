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

// A slow network can time out the voice join. Retry that; fail on anything else.
async function joinWithRetry() {
  while (!voice.destroyed) {
    try {
      return await voice.connect();
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
      logger.warn('Voice join timed out. Retrying...');
      await new Promise((resolve) => setTimeout(resolve, config.reconnectDelay));
    }
  }
  return null;
}

client.once(Events.ClientReady, async () => {
  logger.info('Logged in as ' + client.user.tag);
  client.user.setActivity('AFK in Voice', { type: ActivityType.Custom });
  try {
    // Register commands first, so they get an answer while voice is still joining.
    const target = await client.channels.fetch(config.channelId);
    if (!target?.isVoiceBased()) throw new Error('VOICE_CHANNEL_ID is not a voice channel.');
    await target.guild.commands.set(definitions);
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.guildId === target.guild.id) handler.onInteraction(interaction);
    });
    logger.info('Slash commands registered.');
    if (await joinWithRetry()) logger.info('Ready.');
  } catch (err) {
    logger.error('Startup failed: ' + err.message);
    process.exit(1);
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  handler.onVoiceState(oldState, newState, client.user?.id);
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
