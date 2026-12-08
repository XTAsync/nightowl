// Provider defaults follow cicada/linux/cicada/core/providers.py.
const PROVIDERS = {
  openrouter: {
    base: 'https://openrouter.ai/api/v1/',
    hear: 'qwen/qwen3.8-omni-flash',
    text: 'qwen/qwen3.8-omni-flash',
    spacingMs: 100,
  },
  ling: {
    base: 'https://api.ant-ling.com/v1/',
    hear: 'Ming-3.0-audio-flash',
    text: 'Ling-3.1-flash',
    spacingMs: 600,
  },
  custom: { base: '', hear: '', text: '', spacingMs: 100 },
};

function loadConfig(env = process.env) {
  const need = (name) => {
    const value = (env[name] || '').trim();
    if (!value || value.startsWith('PASTE_')) throw new Error(`${name} is not set. Check your .env file.`);
    return value;
  };

  const config = {
    token: need('DISCORD_TOKEN'),
    channelId: need('VOICE_CHANNEL_ID'),
    reconnectDelay: parseInt(env.RECONNECT_DELAY, 10) || 5000,
    targetLanguage: (env.TARGET_LANGUAGE || 'en').trim(),
    ai: null,
  };

  const key = (env.AI_API_KEY || '').trim();
  if (!key) return config;

  const provider = (env.AI_PROVIDER || 'openrouter').trim().toLowerCase();
  const preset = PROVIDERS[provider];
  if (!preset) throw new Error('AI_PROVIDER must be openrouter, ling or custom.');

  let base = provider === 'custom' ? (env.AI_BASE_URL || '').trim() : preset.base;
  if (base && !base.endsWith('/')) base += '/';

  config.ai = {
    provider,
    key,
    base,
    hearModel: (env.AI_HEAR_MODEL || '').trim() || preset.hear,
    textModel: (env.AI_TEXT_MODEL || '').trim() || preset.text,
    spacingMs: preset.spacingMs,
  };
  if (!config.ai.base || !config.ai.hearModel || !config.ai.textModel) {
    throw new Error('Custom provider needs AI_BASE_URL, AI_HEAR_MODEL and AI_TEXT_MODEL.');
  }
  return config;
}

module.exports = { loadConfig };
