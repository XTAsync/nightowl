const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const { EventEmitter, once } = require('node:events');
const OpusScript = require('opusscript');
const { createAudioResource, StreamType } = require('@discordjs/voice');

const { loadConfig } = require('../src/config');
const { AIClient } = require('../src/ai');
const { ListenSession, isSpeech } = require('../src/session');
const { parseHeard, renderNotes } = require('../src/heard');
const { SilenceStream } = require('../src/silence');
const { definitions, createHandler } = require('../src/commands');

const BASE = { DISCORD_TOKEN: 't', VOICE_CHANNEL_ID: '1' };

function tonePackets(count) {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const pcm = Buffer.alloc(960 * 4);
  return Array.from({ length: count }, (_, n) => {
    for (let i = 0; i < 960; i++) {
      const v = Math.round(8000 * Math.sin((2 * Math.PI * 440 * (n * 960 + i)) / 48000));
      pcm.writeInt16LE(v, i * 4);
      pcm.writeInt16LE(v, i * 4 + 2);
    }
    return Buffer.from(encoder.encode(pcm, 960));
  });
}

test('config: AI is optional, placeholders and bad custom setups are rejected', () => {
  assert.strictEqual(loadConfig(BASE).ai, null);
  assert.throws(() => loadConfig({ ...BASE, DISCORD_TOKEN: 'PASTE_X' }), /DISCORD_TOKEN/);
  assert.throws(() => loadConfig({ ...BASE, AI_API_KEY: 'k', AI_PROVIDER: 'custom' }), /AI_BASE_URL/);
});

test('silence is emitted as separate 3-byte packets from the first one', async () => {
  const resource = createAudioResource(new SilenceStream(), { inputType: StreamType.Opus });
  await once(resource.playStream, 'readable');
  for (let i = 0; i < 3; i++) assert.strictEqual(resource.read().length, 3);
  resource.playStream.destroy();
});

test('reply parsing and notes rendering', () => {
  const reply = 'LANG: sw\nORIGINAL: Habari za asubuhi\nTRANSLATION: Good morning';
  assert.strictEqual(parseHeard(reply, 'en').translation, 'Good morning');
  assert.strictEqual(parseHeard('LANG: en\nORIGINAL: um, uh', 'en'), null);
  assert.match(renderNotes('{"title":"T","summary":"S","todos":[{"text":"ship","owner":"A"}]}'), /ship \(A\)/);
  assert.strictEqual(isSpeech(Buffer.alloc(32000)), false);
});

test('audio from an opted-in user reaches the AI and is posted; others are ignored', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ url: req.url, body: JSON.parse(body) });
      const content = 'LANG: ja\nORIGINAL: こんにちは\nTRANSLATION: Hello';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  server.listen(0);
  await once(server, 'listening');

  const config = loadConfig({
    ...BASE, AI_API_KEY: 'k', AI_PROVIDER: 'custom', AI_HEAR_MODEL: 'h', AI_TEXT_MODEL: 't',
    AI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  });
  const posted = [];
  const session = new ListenSession({
    ai: new AIClient(config.ai), target: 'en',
    send: async (m) => posted.push(m), nameFor: async () => 'Amina',
  });
  let stream;
  const speaking = new EventEmitter();
  const subscribed = [];
  session.attach({ receiver: { speaking, subscribe: (id) => { subscribed.push(id); return (stream = new PassThrough({ objectMode: true })); } } });

  speaking.emit('start', 'stranger');
  assert.deepStrictEqual(subscribed, []);

  session.consented.add('u1');
  speaking.emit('start', 'u1');
  for (const packet of tonePackets(50)) stream.write(packet);
  stream.end();
  await once(stream, 'end');
  await session.stop();
  server.close();

  assert.strictEqual(requests[0].url, '/v1/chat/completions');
  const audio = requests[0].body.messages[1].content[0].input_audio;
  assert.strictEqual(Buffer.from(audio.data, 'base64').toString('ascii', 0, 4), 'RIFF');
  assert.deepStrictEqual(posted, ['**Amina** (ja): こんにちは\n> Hello']);
});

test('commands: listen undeafens, opt-in works, stop deafens again', async () => {
  assert.deepStrictEqual(definitions.map((d) => d.name), ['listen', 'stop', 'notes', 'status', 'optin', 'optout']);
  const states = [];
  const connection = { receiver: { speaking: new EventEmitter() }, state: { status: 'ready' } };
  const voice = { connection, setListening: (on) => states.push(on) };
  const handler = createHandler({ config: { targetLanguage: 'en', channelId: '1' }, voice, ai: {} });
  const replies = [];
  const run = (commandName) => handler.onInteraction({
    commandName, user: { id: 'u1' }, channel: {}, guild: {}, options: { getString: () => null },
    appPermissions: { has: () => true },
    isChatInputCommand: () => true,
    reply: async (m) => replies.push(m.content),
    deferReply: async () => {},
    editReply: async (m) => replies.push(m.content),
  });
  for (const name of ['listen', 'optin', 'stop']) await run(name);
  assert.deepStrictEqual(states, [true, false]);
  assert.strictEqual(replies.at(-1), 'Nothing has been transcribed yet.');
});

test('after a reconnect, a user who was mid-sentence can be captured again', async () => {
  const session = new ListenSession({ ai: {}, target: 'en', send: async () => {}, nameFor: async () => 'x' });
  const subscribed = [];
  const connection = () => ({
    receiver: { speaking: new EventEmitter(), subscribe: () => { const s = new PassThrough({ objectMode: true }); subscribed.push(s); return s; } },
  });
  session.consented.add('u1');
  const first = connection();
  session.attach(first);
  first.receiver.speaking.emit('start', 'u1');
  const second = connection();
  session.attach(second);
  await once(subscribed[0], 'close');
  second.receiver.speaking.emit('start', 'u1');
  assert.strictEqual(subscribed.length, 2);
  await session.stop();
});

// A handler with a fake Discord around it.
function harness({ ai = {}, state = 'ready', emptyGraceMs = 10 } = {}) {
  const sent = [];
  const channel = { send: async (m) => sent.push(m) };
  const states = [];
  const speaking = new EventEmitter();
  const voice = { connection: { receiver: { speaking }, state: { status: state } }, setListening: (on) => states.push(on) };
  const handler = createHandler({ config: { targetLanguage: 'en', channelId: 'vc' }, voice, ai, emptyGraceMs });
  const run = async (commandName, { user = 'starter', manager = false, language = null, canPost = true } = {}) => {
    let reply;
    await handler.onInteraction({
      commandName, user: { id: user }, channel, guild: {}, options: { getString: () => language },
      appPermissions: { has: () => canPost }, memberPermissions: { has: () => manager },
      isChatInputCommand: () => true,
      reply: async (m) => (reply = m), deferReply: async () => {}, editReply: async (m) => (reply = m),
    });
    return reply;
  };
  return { handler, run, sent, states };
}

test('every command is visible to everyone', () => {
  for (const definition of definitions) assert.ok(!definition.default_member_permissions, definition.name);
});

test('/stop: only the starter or a server manager', async () => {
  const { run, states } = harness();
  await run('listen');
  assert.match((await run('stop', { user: 'other' })).content, /Only the person who started/);
  assert.deepStrictEqual(states, [true]);
  await run('stop', { user: 'other', manager: true });
  assert.deepStrictEqual(states, [true, false]);
});

test('/listen refuses when not ready, on a bad language, or when it cannot post', async () => {
  assert.match((await harness({ state: 'connecting' }).run('listen')).content, /still joining/);
  assert.match((await harness().run('listen', { language: 'say hi!' })).content, /language code/);
  assert.match((await harness().run('listen', { canPost: false })).content, /cannot post/);
});

test('an empty channel stops the session; someone returning cancels that', async () => {
  const { handler, run, states, sent } = harness();
  await run('listen');
  const voiceState = (people) => ({
    id: 'u', channelId: null,
    guild: { voiceStates: { cache: { some: (fn) => people.map((id) => ({ id, channelId: 'vc' })).some(fn) } } },
  });
  handler.onVoiceState({ channelId: 'vc' }, voiceState(['bot']), 'bot');
  handler.onVoiceState({ channelId: null }, voiceState(['bot', 'u']), 'bot');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(states, [true]);
  handler.onVoiceState({ channelId: 'vc' }, voiceState(['bot']), 'bot');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(states, [true, false]);
  assert.match(sent[0].content, /Everyone left/);
});

test('failures are reported once in Discord without the raw error', async () => {
  const posted = [];
  const ai = { chat: async () => { throw new Error('AI service HTTP 402: secret-detail'); } };
  const session = new ListenSession({ ai, target: 'en', send: async (m) => posted.push(m), nameFor: async () => 'x' });
  const loud = Buffer.alloc(32000);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 ? 8000 : -8000, i);
  session.consented.add('u1');
  session._submit('u1', loud);
  session._submit('u1', loud);
  await session.tail;
  assert.deepStrictEqual(posted, ['⚠️ Translation is failing: the AI account has no credit.']);
});

test('a line still in flight is dropped after /optout; failed notes give the transcript', async () => {
  let release;
  const ai = { chat: () => new Promise((r) => (release = r)) };
  const posted = [];
  const session = new ListenSession({ ai, target: 'en', send: async (m) => posted.push(m), nameFor: async () => 'x' });
  const loud = Buffer.alloc(32000);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 ? 8000 : -8000, i);
  session.consented.add('u1');
  session._submit('u1', loud);
  session.optOut('u1');
  release('**LANG:** sw\n**ORIGINAL:** Habari\n**TRANSLATION:** Hello');
  await session.tail;
  assert.deepStrictEqual(posted, []);
  assert.strictEqual(parseHeard('**LANG:** sw\n**ORIGINAL:** Habari\n**TRANSLATION:** Hello', 'en').translation, 'Hello');
  session.lines.push({ speaker: 'A', original: 'Habari', translation: 'Hello' });
  assert.strictEqual(session.transcript(), 'A: Habari (Hello)');
});
