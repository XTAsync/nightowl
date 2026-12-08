// Request shape adapted from cicada (providers.py: shape/audio_part, ling.py: chat).
const { logger } = require('./logger');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class AIClient {
  constructor(config, fetchImpl = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
    this.nextStart = 0;
  }

  _audioPart(wav, model) {
    let data = wav.toString('base64');
    if (this.config.provider === 'ling') {
      return { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,' + data } };
    }
    if (model.split('/').pop().startsWith('qwen')) data = 'data:audio/wav;base64,' + data;
    return { type: 'input_audio', input_audio: { data, format: 'wav' } };
  }

  /** Minimum spacing between request starts. */
  async _gate() {
    const now = Date.now();
    const at = Math.max(now, this.nextStart);
    this.nextStart = at + this.config.spacingMs;
    if (at > now) await sleep(at - now);
  }

  async chat({ system, user, audio, maxTokens = 800, timeoutMs = 20_000 }) {
    const { provider, base, key } = this.config;
    const model = audio ? this.config.hearModel : this.config.textModel;
    const body = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: audio ? [this._audioPart(audio, model), { type: 'text', text: user }] : user },
      ],
      stream: false,
      temperature: 0.2,
      max_tokens: maxTokens,
    };
    if (provider === 'ling') body.thinking = { type: 'disabled' };
    if (provider === 'openrouter') body.reasoning = { enabled: false };

    for (let attempt = 0; ; attempt++) {
      await this._gate();
      const res = await this.fetch(base + 'chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((res.status === 429 || res.status === 503) && attempt < 2) {
        const wait = Number(res.headers.get('retry-after')) || (attempt + 1) * 2;
        logger.warn(`AI service busy (HTTP ${res.status}), retrying in ${wait}s`);
        await sleep(Math.min(wait, 30) * 1000);
        continue;
      }
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`AI service HTTP ${res.status}: ${detail}`);
      }
      const text = (await res.json())?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('AI service returned no text.');
      return text.trim();
    }
  }
}

module.exports = { AIClient };
