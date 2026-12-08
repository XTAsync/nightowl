const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, AttachmentBuilder } = require('discord.js');
const { ListenSession } = require('./session');
const { englishName } = require('./heard');
const { logger } = require('./logger');

const command = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);

// Every command is visible to everyone. /stop is restricted when it runs.
const definitions = [
  command('listen', 'Start live translation of people who opt in').addStringOption((o) =>
    o.setName('language').setDescription('Target language code, e.g. en, sw, fr').setMaxLength(12)),
  command('stop', 'Stop listening and post meeting notes (starter or server manager)'),
  command('notes', 'Post notes for the session so far'),
  command('status', 'Show what the bot is doing'),
  command('optin', 'Allow the bot to transcribe your voice this session'),
  command('optout', 'Stop transcribing your voice'),
].map((c) => c.toJSON());

const LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

const quiet = { allowedMentions: { parse: [] } }; // transcripts must never ping anyone

async function sendLong(send, text) {
  if (text.length <= 2000) return send({ content: text, ...quiet });
  const file = new AttachmentBuilder(Buffer.from(text), { name: 'notes.md' });
  return send({ content: 'Meeting notes attached.', files: [file], ...quiet });
}

/** Notes, or the raw transcript if the AI service cannot write them. */
async function deliverNotes(send, session) {
  let text;
  try {
    text = await session.notes();
  } catch (err) {
    logger.error('Notes failed:', err.message);
    const file = new AttachmentBuilder(Buffer.from(session.transcript()), { name: 'transcript.txt' });
    return send({ content: 'Could not write notes. Here is the transcript instead.', files: [file], ...quiet });
  }
  return sendLong(send, text);
}

function createHandler({ config, voice, ai, emptyGraceMs = 60_000 }) {
  let session = null;
  let emptyTimer = null;
  const privately = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  async function endSession() {
    const ended = session;
    if (!ended) return null;
    session = null;
    clearTimeout(emptyTimer);
    emptyTimer = null;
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
      if (session) return privately(interaction, 'Already listening. Run /optin to be transcribed.');
      if (voice.connection?.state.status !== 'ready') {
        return privately(interaction, 'I am still joining the voice channel. Try again in a moment.');
      }
      const target = (interaction.options.getString('language') || config.targetLanguage).trim();
      if (!LANGUAGE_CODE.test(target)) return privately(interaction, 'Use a language code such as en, sw or fr.');
      const canPost = interaction.channel?.isThread?.()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;
      if (!interaction.appPermissions?.has([PermissionFlagsBits.ViewChannel, canPost])) {
        return privately(interaction, 'I cannot post in this channel. Give me View Channel and Send Messages here.');
      }
      const channel = interaction.channel;
      const guild = interaction.guild;
      session = new ListenSession({
        ai,
        target,
        send: (content) => channel.send({ content: content.slice(0, 2000), ...quiet }),
        post: (message) => channel.send(message),
        nameFor: async (id) => (await guild.members.fetch(id)).displayName,
      });
      const current = session;
      current.startedBy = interaction.user.id;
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
      const mayStop = interaction.user.id === session.startedBy ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      if (name === 'stop' && !mayStop) {
        return privately(interaction, 'Only the person who started this session or a server manager can stop it. ' +
          'Run /optout to stop being transcribed.');
      }
      await interaction.deferReply();
      const current = name === 'stop' ? await endSession() : session;
      if (!current) return interaction.editReply('The session has already stopped.');
      return deliverNotes((message) => interaction.editReply(message), current);
    }
  }

  async function stopBecauseEmpty() {
    const ended = await endSession();
    if (!ended) return;
    await ended.send('Everyone left the voice channel, so listening has stopped.');
    if (ended.lines.length) {
      await deliverNotes((message) => ended.post(message), ended);
    }
  }

  /** Stops listening if the bot is moved, or the channel stays empty. */
  function onVoiceState(oldState, newState, botId) {
    const report = (err) => logger.error('Could not stop the session:', err.message);
    if (newState.id === botId) {
      if (newState.channelId && newState.channelId !== config.channelId) endSession().catch(report);
      return;
    }
    if (!session) return;
    const someoneThere = newState.guild.voiceStates.cache.some(
      (s) => s.channelId === config.channelId && s.id !== botId && !s.member?.user.bot);
    if (someoneThere) {
      clearTimeout(emptyTimer);
      emptyTimer = null;
    } else if (!emptyTimer && oldState.channelId === config.channelId) {
      emptyTimer = setTimeout(() => stopBecauseEmpty().catch(report), emptyGraceMs);
    }
  }

  return {
    endSession,
    onVoiceState,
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
