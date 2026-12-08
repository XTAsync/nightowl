const { EndBehaviorType } = require('@discordjs/voice');
const OpusScript = require('opusscript');
const heard = require('./heard');
const { logger } = require('./logger');

const RATE = 16000;
const PAUSE_MS = 600; // cicada Segmenter.pause
const MAX_SECONDS = 8; // cicada Segmenter.max_length
const MIN_SPEECH_SECONDS = 0.25; // cicada Segmenter.min_speech
const THRESHOLD = 0.01; // cicada Segmenter.threshold
const FRAME = 480;
const MAX_PENDING = 8;
const MAX_LINES = 1500;

/** A short reason that is safe to show in Discord (the full error is only logged). */
function explain(message) {
  if (/HTTP (401|403)/.test(message)) return 'the AI key was rejected';
  if (/HTTP 402/.test(message)) return 'the AI account has no credit';
  if (/HTTP 404/.test(message)) return 'the AI model or address was not found';
  if (/HTTP 429/.test(message)) return 'the AI request limit was reached';
  return 'the AI service returned an error or could not be reached';
}

function isSpeech(pcm) {
  let loud = 0;
  for (let at = 0; at + FRAME * 2 <= pcm.length; at += FRAME * 2) {
    let sum = 0;
    for (let i = 0; i < FRAME; i++) {
      const sample = pcm.readInt16LE(at + i * 2) / 32768;
      sum += sample * sample;
    }
    if (Math.sqrt(sum / FRAME) >= THRESHOLD) loud++;
  }
  return (loud * FRAME) / RATE >= MIN_SPEECH_SECONDS;
}

function toWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** One listening session: per-user audio in, translated lines out. */
class ListenSession {
  constructor({ ai, target, send, post, nameFor }) {
    this.post = post;
    this.warned = false; // one notice per run of failures
    this.ai = ai;
    this.target = target;
    this.send = send;
    this.nameFor = nameFor;
    this.consented = new Set(); // only these users are ever subscribed to
    this.active = new Map(); // userId -> stream
    this.lines = [];
    this.pending = 0;
    this.tail = Promise.resolve();
    this.receiver = null;
    this.stopped = false;
    this.onStart = (userId) => this._capture(userId);
  }

  attach(connection) {
    this.detach();
    this.receiver = connection.receiver;
    this.receiver.speaking.on('start', this.onStart);
  }

  detach() {
    this.receiver?.speaking.off('start', this.onStart);
    this.receiver = null;
    // Streams from an old connection never end on their own.
    for (const stream of this.active.values()) stream.destroy();
  }

  optOut(userId) {
    this.consented.delete(userId);
    this.active.get(userId)?.destroy();
  }

  _capture(userId) {
    if (this.stopped || !this.consented.has(userId) || this.active.has(userId)) return;

    // libopus decodes Discord's 48 kHz stereo straight to 16 kHz mono.
    const decoder = new OpusScript(RATE, 1);
    const stream = this.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: PAUSE_MS },
    });
    this.active.set(userId, stream);

    let chunks = [];
    let size = 0;
    const flush = () => {
      if (!size) return;
      const pcm = Buffer.concat(chunks);
      chunks = [];
      size = 0;
      if (this.consented.has(userId)) this._submit(userId, pcm);
    };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      flush();
      this.active.delete(userId);
      decoder.delete();
    };

    stream.on('data', (packet) => {
      if (done) return;
      try {
        const pcm = decoder.decode(packet);
        chunks.push(Buffer.from(pcm));
        size += pcm.length;
      } catch (err) {
        logger.debug('Opus decode failed:', err.message);
      }
      if (size >= MAX_SECONDS * RATE * 2) flush();
    });
    stream.on('error', (err) => logger.warn('Voice receive error:', err.message));
    stream.once('end', finish);
    stream.once('close', finish);
  }

  _submit(userId, pcm) {
    if (!isSpeech(pcm)) return;
    if (this.pending >= MAX_PENDING) {
      logger.warn('AI service is behind; dropping one audio segment.');
      return;
    }
    this.pending++;

    const request = this.ai
      .chat({
        system: heard.hearPrompt(this.target),
        user: heard.hearInstruction(this.target),
        audio: toWav(pcm),
      })
      .then((reply) => {
        this.warned = false;
        return heard.parseHeard(reply, this.target);
      })
      .catch(async (err) => {
        logger.error('Transcription failed:', err.message);
        if (!this.warned) {
          this.warned = true;
          await this.send(`⚠️ Translation is failing: ${explain(err.message)}.`)
            .catch((e) => logger.error('Could not post a warning:', e.message));
        }
        return null;
      });

    // Requests run in parallel; messages are posted in speaking order.
    this.tail = this.tail.then(async () => {
      const result = await request;
      this.pending--;
      if (!result || !this.consented.has(userId)) return; // opted out while waiting
      try {
        const speaker = await this.nameFor(userId);
        this.lines.push({ speaker, ...result });
        if (this.lines.length > MAX_LINES) this.lines.shift();
        const quote = result.translation ? `\n> ${result.translation}` : '';
        await this.send(`**${speaker}** (${result.lang}): ${result.original}${quote}`);
      } catch (err) {
        logger.error('Could not post a line:', err.message);
      }
    });
  }

  transcript() {
    return this.lines
      .map((l) => `${l.speaker}: ${l.original}${l.translation ? ` (${l.translation})` : ''}`)
      .join('\n');
  }

  async notes() {
    if (!this.lines.length) return 'Nothing has been transcribed yet.';
    const reply = await this.ai.chat({
      system: heard.NOTES_SYSTEM,
      user: heard.notesPrompt(this.lines, this.target),
      maxTokens: 2000,
      timeoutMs: 90_000,
    });
    return heard.renderNotes(reply);
  }

  async stop() {
    this.stopped = true;
    this.detach();
    await new Promise((resolve) => setImmediate(resolve)); // let 'close' flush
    await this.tail;
  }
}

module.exports = { ListenSession, isSpeech, toWav };
