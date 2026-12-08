# Nightowl

A Discord bot that stays in one voice channel around the clock and, on request, transcribes and translates the people who opt in, then writes meeting notes.

**Status:** the offline tests pass. On a real phone (Termux) the bot has logged in, joined voice, registered commands and captured speech. A successful translation from a real AI service has not been confirmed yet. Docker is untested.

**Commands:** everyone can use `/listen`, `/notes`, `/status`, `/optin` and `/optout`. `/stop` works for whoever started the session, or anyone with Manage Server. Listening also stops when the voice channel has been empty for a minute. Anyone who can start a session can spend your AI quota.

## 1. Verified findings

Sources: `wquguru/cicada` (head `c69f6bf`) and `ditzakira/discord-afk-voice-bot` (single commit `f6da9c3`). Both cloned successfully. I read the files relevant to the merge, not all of Cicada.

### discord-afk-voice-bot (MIT)

Joins one voice channel and plays Opus silence forever.

| Aspect | Detail |
|---|---|
| Runtime | Node.js, CommonJS |
| Entry point | `src/index.js` (`npm start`) |
| Code | `src/index.js` creates the client and `VoiceManager` (`src/voice.js`), which plays `SilenceStream` (`src/silence.js`) and logs through `src/logger.js` |
| Config | `.env.example`: `DISCORD_TOKEN`, `VOICE_CHANNEL_ID`, `RECONNECT_DELAY`, `LOG_LEVEL` |
| Dependencies | `package.json`: discord.js, @discordjs/voice, @snazzah/davey, dotenv, opusscript |
| Deployment | `Dockerfile`, `docker-compose.yml` |

Problems found:

| Problem | Where | How I know |
|---|---|---|
| Docker uses Node 20, but @discordjs/voice 0.19.2 requires Node 22.12 or later | `Dockerfile` | Package `engines` field |
| `npm ci` fails: lockfile out of sync (`opusscript@0.0.8` missing). The Dockerfile hides this by falling back to `npm install` | `package-lock.json` | Ran it |
| `npm audit` reports 4 vulnerabilities (2 high) in locked versions | `package-lock.json` | Ran it |
| First "silence" packet is 65,541 bytes instead of 3 (stream is not in object mode) | `src/silence.js` | Ran it |
| Two separate rejoin paths can both destroy one connection; the library throws on the second, so a rejoin can be lost | `src/index.js`, `src/voice.js` | Code reading, not reproduced |
| Joins self-deafened, so it cannot receive audio | `src/voice.js` | Code |
| README says "zero native dependencies", but @snazzah/davey ships native binaries | `README.md` | Package metadata |
| Health check always succeeds | `Dockerfile` | Code |

### Cicada (Apache-2.0)

**Not a Discord bot.** It is a live-translation and meeting-notes app for Mac, Windows, Linux, Android and iOS that listens to what your device plays. Discord appears as an app it can listen to, not as an API integration. I found no Discord bot code.

| Aspect | Detail |
|---|---|
| Runtimes | Swift (`Sources/`, `Package.swift`), Python (`linux/`), Kotlin (`android/`), plus `windows/`, `ios/`, and a web Worker (`server/`) |
| Relevant code | `linux/cicada/core/`: `segmenter.py` (speech cutting), `providers.py` and `ling.py` (AI requests), `translator.py` (prompt and parsing), `notes.py` (notes prompt) |
| AI pipeline | Audio segment sent to an OpenAI-compatible `chat/completions` endpoint, which returns language, original text and translation |
| Config | In-app settings and key files, not environment variables |

## 2. What overlaps, what clashes, what changed

Nothing overlaps as code: one project is a Node bot, the other is a set of native apps. So the AFK bot is the host, and Cicada's pipeline is **rewritten in JavaScript**, in reduced form.

| Clash | Change made |
|---|---|
| Python/Swift vs Node | Ported the needed logic; no second runtime |
| Self-deafened vs listening | Deaf while AFK; undeafened only during `/listen` |
| Captures system audio vs Discord voice | Per-user Discord streams, which also gives speaker names without voice recognition |
| 16 kHz mono expected, Discord sends 48 kHz stereo | `opusscript` decodes straight to 16 kHz mono; no ffmpeg |
| Complex segmenter | Cut on 600 ms pause or 8 s, with a simple loudness gate |
| Private desktop app vs shared channel | Only users who run `/optin` are captured; consent resets when the session stops |
| Two rejoin paths | One, inside `VoiceManager` |
| Text could ping `@everyone` | All mentions disabled |

**Not ported:** speaking translations back into the call, voice cloning, voiceprints, subtitle overlay, saved records and exports, word lists, live corrections, Google Translate fallback, share links, fishbone diagrams.

## 3. Assumptions

1. "Combine" means: keep 24/7 presence, add Cicada's translation and notes. Neither repo defines this.
2. One server and one voice channel, as in the original.
3. You supply an AI key. `openrouter` is the default; `ling` and `custom` also work in code.
4. The model must accept audio. `qwen/qwen3.8-omni-flash` was listed on [OpenRouter](https://openrouter.ai/qwen/qwen3.8-omni-flash) at $0.15 input / $0.47 output per million tokens when checked. The `ling` model names come from Cicada's source and are unverified.
5. Transcripts live in memory only. A restart loses the session.

## 4. Biggest risk: receiving voice

Receiving audio under Discord's end-to-end encryption (DAVE) has open reports against `@discordjs/voice`: [decryption not recovering after join](https://github.com/discordjs/discord.js/issues/11653) and [no captured audio](https://github.com/discordjs/discord.js/issues/11419). The AFK feature does not depend on receiving. Translation does, so **test it first**. If you see `Voice receive error` or `DecryptionFailed`, try having people rejoin the channel after the bot is already in it.

## 5. Project structure

```
nightowl/
├── src/
│   ├── index.js       entry point
│   ├── config.js      environment variables
│   ├── voice.js       24/7 connection
│   ├── silence.js     keep-alive packets
│   ├── commands.js    slash commands
│   ├── session.js     audio capture and posting
│   ├── ai.js          AI service client
│   ├── heard.js       prompts and parsing
│   └── logger.js      unchanged from the original
├── test/bot.test.js
├── package.json, package-lock.json
├── .env.example, .gitignore, .dockerignore
├── Dockerfile, docker-compose.yml
└── LICENSE (MIT), LICENSE-APACHE, NOTICE
```

## Setup tutorial

1. **Install Node.js 22.12 or later** from [nodejs.org](https://nodejs.org/), then check with `node -v`.

2. **Unzip and install.**
   ```bash
   git clone https://github.com/XTAsync/nightowl.git && cd nightowl
   npm ci
   npm test
   ```

3. **Create the Discord bot.** In the [Developer Portal](https://discord.com/developers/applications): New Application → **Bot** → Reset Token → copy it. Leave all three Privileged Gateway Intents **off**; the code uses only `Guilds` and `GuildVoiceStates`.

4. **Invite it.** OAuth2 → URL Generator:
   - Scopes: `bot`, `applications.commands`
   - Permissions: View Channels, Send Messages, Attach Files, Connect, Speak

   Open the generated URL and pick your server. Check that channel overrides don't block the bot in your voice or text channel.

5. **Copy the voice channel ID.** Discord Settings → Advanced → Developer Mode on. Right-click the voice channel → Copy Channel ID.

6. **Get an AI key** (skip for AFK only), for example at [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys). Set a spending limit on the key.

7. **Configure.**
   ```bash
   cp .env.example .env
   chmod 600 .env
   nano .env      # fill DISCORD_TOKEN, VOICE_CHANNEL_ID, AI_API_KEY
   ```
   Never commit `.env` or paste the token into a chat. If it leaks, reset it in the portal.

8. **Run it.**
   ```bash
   npm start
   ```
   Expect `Slash commands registered.`, `Voice connection established.` and `Ready.`

9. **Test in this order.**

   | Step | Expected |
   |---|---|
   | `/status` | `Voice: ready. Mode: AFK.` |
   | Disconnect the bot from the channel | It rejoins after about 10 seconds |
   | `/listen language:en` | Public notice; bot is no longer deafened |
   | Speak without opting in | Nothing posted |
   | `/optin`, then say a sentence in another language | Original and translation posted |
   | `/notes` | Notes for the session so far |
   | `/optout`, then speak | Nothing new posted |
   | `/stop` | Final notes; bot is deafened again |

   `/stop` works only for the person who started the session or someone with **Manage Server**.

10. **Deploy 24/7 on a Linux server** (a small VPS such as a DigitalOcean droplet). Install Docker with the Compose plugin ([instructions](https://docs.docker.com/engine/install/)), then:
    ```bash
    # from your computer or Termux
    ssh USER@SERVER_IP
    git clone https://github.com/XTAsync/nightowl.git && cd nightowl
    cp .env.example .env && chmod 600 .env && nano .env
    docker compose up -d --build
    docker compose logs -f
    ```
    `restart: unless-stopped` brings it back after crashes and reboots (with the Docker service enabled). Run only **one** copy per token.

11. **Phone only (Termux).**
    ```bash
    pkg install git nodejs-lts
    node -v                 # needs 22.12+
    # clone into Termux home, not /storage/emulated/0
    cd ~/nightowl && npm ci
    termux-wake-lock && npm start
    ```
    Android may still kill it, and mobile data drops will disconnect it. Use a server for real 24/7.

## Can I run it 24/7 "on Telegram" as a server?

**No.** Telegram is a messaging service and does not host your programs. A Telegram bot also needs a machine of your own running its code. Use a VPS (step 10) or an always-on computer.

Telegram could be a remote control or alert channel (for example, "bot went offline"), but that is extra code and is not included. Running the translator inside Telegram voice chats would be a different project; as far as I know, the ordinary Telegram Bot API can't join them.

## Check before relying on it

1. Real voice receive works in your channel (section 4).
2. Your model accepts the audio format and returns the three-line reply.
3. Docker image builds and runs (no Docker daemon was available to me).
4. Accuracy for your languages. Swahili or Sheng quality is untested.
5. Cost with several speakers: each person's speech is a separate request.
6. Everyone in the channel knows about transcription, and you meet Discord's developer terms and local data protection law (in Kenya, the Data Protection Act).

## Known limits

- If notes fail, the bot attaches the plain transcript instead.
- At most 8 segments wait for the AI service; more are dropped with a warning.
- Only the last 1,500 lines feed the notes.
