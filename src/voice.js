const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  NoSubscriberBehavior,
  StreamType,
} = require('@discordjs/voice');
const { SilenceStream } = require('./silence');
const { logger } = require('./logger');

/** Owns the single voice connection. It is the only code that reconnects. */
class VoiceManager {
  constructor(client, channelId, reconnectDelay = 5000) {
    this.client = client;
    this.channelId = channelId;
    this.reconnectDelay = reconnectDelay;
    this.connection = null;
    this.listening = false;
    this.destroyed = false;
    this.reconnecting = false;
    this.onConnection = null; // called with every new connection

    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    this.player.on(AudioPlayerStatus.Idle, () => this._playSilence());
    this.player.on('error', (err) => logger.error('Audio player error:', err.message));
  }

  async connect() {
    const channel = await this.client.channels.fetch(this.channelId);
    if (!channel || !channel.isVoiceBased()) {
      throw new Error(`Channel ${this.channelId} is not a voice channel the bot can see.`);
    }

    logger.info(`Joining ${channel.name} in ${channel.guild.name}`);
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: !this.listening,
      selfMute: false,
    });
    this.connection = connection;
    connection.on('error', (err) => logger.error('Voice connection error:', err.message));
    connection.on(VoiceConnectionStatus.Disconnected, () => this._onDisconnected(connection));

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    } catch (err) {
      this._drop(connection);
      throw err;
    }
    connection.subscribe(this.player);
    this._playSilence();
    this.onConnection?.(connection);
    logger.info('Voice connection established.');
    return channel;
  }

  /** Deafened while idle; undeafened only while a listening session runs. */
  setListening(on) {
    this.listening = on;
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.rejoin({ ...this.connection.joinConfig, selfDeaf: !on });
    }
  }

  _playSilence() {
    if (this.destroyed) return;
    this.player.play(createAudioResource(new SilenceStream(), { inputType: StreamType.Opus }));
  }

  _drop(connection) {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }

  async _onDisconnected(connection) {
    if (this.destroyed || connection !== this.connection) return;
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      this._drop(connection);
      await this._reconnect();
    }
  }

  async _reconnect() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    while (!this.destroyed) {
      await new Promise((resolve) => setTimeout(resolve, this.reconnectDelay));
      if (this.destroyed) break;
      try {
        await this.connect();
        break;
      } catch (err) {
        logger.error('Rejoin failed:', err.message);
      }
    }
    this.reconnecting = false;
  }

  destroy() {
    this.destroyed = true;
    this.player.stop(true);
    if (this.connection) this._drop(this.connection);
  }
}

module.exports = { VoiceManager };
