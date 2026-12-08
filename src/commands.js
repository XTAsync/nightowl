const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, AttachmentBuilder } = require('discord.js');
const { ListenSession } = require('./session');
const { englishName } = require('./heard');
const { logger } = require('./logger');

const admin = (name, description) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

const definitions = [
  admin('listen', 'Start live translation of people who opt in').addStringOption((o) =>
    o.setName('language').setDescription('Target language code, e.g. en, sw, fr').setMaxLength(12)),
  admin('stop', 'Stop listening and post meeting notes'),
  admin('notes', 'Post notes for the session so far'),
  admin('status', 'Show what the bot is doing'),
  new SlashCommandBuilder().setName('optin').setDescription('Allow the bot to transcribe your voice this session'),
  new SlashCommandBuilder().setName('optout').setDescription('Stop transcribing your voice'),
].map((c) => c.toJSON());

const quiet = { allowedMentions: { parse: [] } }; // transcripts must never ping anyone

async function sendLong(send, text) {
  if (text.length <= 2000) return send({ content: text, ...quiet });
  const file = new AttachmentBuilder(Buffer.from(text), { name: 'notes.md' });
  return send({ content: 'Meeting notes attached.', files: [file], ...quiet });
}

function createHandler({ config, voice, ai }) {
  let session = null;
  const privately = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  async function endSession() {
    const ended = session;
    if (!ended) return null;
    session = null;
    voice.onConnection = null;
    voice.setListening(false);
    await ended.stop();
    return ended;
  }

  async function handle(interaction) {
    if (!interaction.isChatInputCommand()) return;
    const name = interaction.commandName;

    if (name === 'status') {
      const state = voice.connection?.state.status ?? 'not connected';
      const mode = session ? `listening (${session.consented.size} opted in, ${session.lines.length} lines)` : 'AFK';
      return privately(interaction, `Voice: ${state}. Mode: ${mode}. AI: ${ai ? 'configured' : 'not configured'}.`);
    }

    if (name === 'listen') {
      if (!ai) return privately(interaction, 'Set AI_API_KEY in .env and restart to enable listening.');
      if (session) return privately(interaction, 'Already listening.');
      const target = interaction.options.getString('language') || config.targetLanguage;
      const channel = interaction.channel;
      const guild = interaction.guild;
      session = new ListenSession({
        ai,
        target,
        send: (content) => channel.send({ content: content.slice(0, 2000), ...quiet }),
        nameFor: async (id) => (await guild.members.fetch(id)).displayName,
      });
      const current = session;
      voice.onConnection = (connection) => current.attach(connection);
      voice.setListening(true);
      current.attach(voice.connection);
      return interaction.reply({
        content: `🎙️ Live translation into **${englishName(target)}** is on for <#${config.channelId}>. ` +
          'Only people who run `/optin` are transcribed. Their audio is sent to a third-party AI service ' +
          'and the text is posted in this channel. Run `/optout` at any time.',
        ...quiet,
      });
    }

    if (name === 'optin' || name === 'optout') {
      if (!session) return privately(interaction, 'The bot is not listening right now.');
      if (name === 'optout') {
        session.optOut(interaction.user.id);
        return privately(interaction, 'You are no longer transcribed.');
      }
      session.consented.add(interaction.user.id);
      return privately(interaction, 'You are opted in until the session stops. Run /optout to withdraw.');
    }

    if (name === 'notes' || name === 'stop') {
      if (!session) return privately(interaction, 'The bot is not listening right now.');
      await interaction.deferReply();
      const current = name === 'stop' ? await endSession() : session;
      if (!current) return interaction.editReply('The session has already stopped.');
      const text = await current.notes();
      return sendLong((message) => interaction.editReply(message), text);
    }
  }

  return {
    endSession,
    async onInteraction(interaction) {
      try {
        await handle(interaction);
      } catch (err) {
        logger.error('Command failed:', err.message);
        const content = 'That command failed. Check the bot logs.';
        if (interaction.deferred || interaction.replied) await interaction.editReply(content).catch(() => {});
        else await privately(interaction, content).catch(() => {});
      }
    },
  };
}

module.exports = { definitions, createHandler };
