// Voice Hub: Free Windows SAPI/Neural TTS (no key, unlimited), Universal Custom TTS API
// (OpenAI-compatible /audio/speech, Velona TTS, Groq, Kokoro, Piper, ElevenLabs), and
// custom OpenRouter :free model helpers.
import { spawn } from 'node:child_process';
import { CUE } from './speech.mjs';

export const CUSTOM_TTS_SECRET = 'custom-tts-key';
export const WINFREE_RATE = 22050;
export const CUSTOM_TTS_RATE = 24000;

export const CUSTOM_TTS_PRESETS = [
  { id: 'velona', label: 'Velona TTS', url: 'https://velona.in/gateway/v1/audio/speech', model: 'gpt-4o-mini-tts', voice: 'alloy', needsKey: true },
  { id: 'openai', label: 'OpenAI TTS', url: 'https://api.openai.com/v1/audio/speech', model: 'gpt-4o-mini-tts', voice: 'alloy', needsKey: true },
  { id: 'groq', label: 'Groq TTS', url: 'https://api.groq.com/openai/v1/audio/speech', model: 'playai-tts', voice: 'Fritz-PlayAI', needsKey: true },
  { id: 'elevenlabs', label: 'ElevenLabs', url: 'https://api.elevenlabs.io/v1/text-to-speech', model: 'eleven_flash_v2_5', voice: 'JBFqnCBsd6RMkjVDRZzb', needsKey: true },
  { id: 'kokoro', label: 'Local Kokoro', url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart', needsKey: false },
];

export const FREE_OPENROUTER_PRESETS = [
  { id: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (Free)' },
  { id: 'google/gemma-3-27b-it:free', label: 'Gemma 3 27B (Free)' },
  { id: 'deepseek/deepseek-chat-v3-0324:free', label: 'DeepSeek V3 (Free)' },
  { id: 'qwen/qwen3-235b-a22b:free', label: 'Qwen3 235B (Free)' },
  { id: 'openrouter/free', label: 'OpenRouter Auto Free' },
];

export function stripSpeechCues(text) {
  return String(text ?? '')
    .replace(CUE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Validates a TTS endpoint URL: https:// for remote hosts, http:// allowed only for localhost/127.0.0.1. */
export function validateTtsUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { return { ok: false, error: 'Enter a valid URL starting with https:// or http://127.0.0.1' }; }
  if (u.username || u.password) return { ok: false, error: 'Do not put credentials in the URL; use the API key field.' };
  const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal)) {
    return { ok: false, error: 'Remote TTS servers must use https:// (http:// is allowed only for localhost).' };
  }
  return { ok: true, url: u.toString().replace(/\/+$/, '') };
}

/** Extracts raw 16-bit PCM bytes from a WAV buffer (or returns raw buffer if already raw PCM). */
export function extractPcmFromWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    return { pcm: b, sampleRate: null };
  }
  let sampleRate = null;
  let offset = 12;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === 'fmt ' && dataStart + 8 <= b.length) {
      sampleRate = b.readUInt32LE(dataStart + 4);
    } else if (id === 'data') {
      const end = Math.min(b.length, dataStart + size);
      return { pcm: b.subarray(dataStart, end), sampleRate };
    }
    offset = dataStart + size + (size % 2);
  }
  return { pcm: b.subarray(44), sampleRate };
}

/** Builds a runtime ModelInfo object so any OpenRouter :free or custom model ID can be registered in Jarvis. */
export function customOpenRouterModelInfo(modelId) {
  const id = String(modelId ?? '').trim();
  if (!id || !/^[a-z0-9._:/-]{3,120}$/i.test(id)) return null;
  const preset = FREE_OPENROUTER_PRESETS.find((p) => p.id === id);
  const shortName = preset?.label ?? `${id.split('/').pop()} (Custom)`;
  return {
    id,
    name: shortName,
    provider: 'openrouter',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    supportsTools: true,
    supportsImages: true,
    supportsThinking: false,
  };
}

// ---------- Free Windows System Voice (Zero API key, offline, unlimited) ----------

function synthWindowsWav(text, { voice = 'default', rate = 1 } = {}, signal) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('Free Windows Voice is available on Windows only.'));
    const safeRate = Math.max(-5, Math.min(6, Math.round(Number(rate) || 1)));
    const ps = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      '$s.Rate = [int]$env:JARVIS_TTS_RATE',
      '$v = $env:JARVIS_TTS_VOICE',
      'if ($v -and $v -ne "default") { try { $s.SelectVoice($v) } catch {} }',
      '$ms = New-Object System.IO.MemoryStream',
      '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(22050, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)',
      '$s.SetOutputToAudioStream($ms, $fmt)',
      '$text = [Console]::In.ReadToEnd()',
      '$s.Speak($text)',
      '$s.Dispose()',
      '[Console]::Write([Convert]::ToBase64String($ms.ToArray()))',
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      env: { ...process.env, JARVIS_TTS_VOICE: String(voice || 'default'), JARVIS_TTS_RATE: String(safeRate) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const onAbort = () => { try { child.kill(); } catch {} reject(new Error('aborted')); };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e); });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code !== 0) return reject(new Error(err.trim() || `PowerShell TTS exited ${code}`));
      try { resolve(Buffer.from(out.trim(), 'base64')); } catch (e) { reject(e); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

export class WinFreeVoice {
  constructor({ voice = 'default', model = 'rate:1', onAudio = () => {}, onEnd = () => {}, onError = () => {}, synth = synthWindowsWav } = {}) {
    this.voice = voice || 'default';
    const parsedRate = Number(String(model || 'rate:1').replace(/^rate:/, '')); this.rate = Number.isFinite(parsedRate) ? parsedRate : 1;
    this.onAudio = onAudio;
    this.onEnd = onEnd;
    this.onError = onError;
    this.synth = synth;
    this._queue = [];
    this._ended = false;
    this._aborted = false;
    this._running = false;
    this._ac = new AbortController();
  }
  open() { return this; }
  say(text) {
    const clean = stripSpeechCues(text);
    if (!clean || this._aborted) return;
    this._queue.push(clean);
    this._pump();
  }
  end() {
    this._ended = true;
    this._pump();
  }
  abort() {
    this._aborted = true;
    this._queue = [];
    try { this._ac.abort(); } catch {}
  }
  async _pump() {
    if (this._running || this._aborted) return;
    this._running = true;
    try {
      while (this._queue.length && !this._aborted) {
        const text = this._queue.shift();
        const wav = await this.synth(text, { voice: this.voice, rate: this.rate }, this._ac.signal);
        if (this._aborted) return;
        const { pcm } = extractPcmFromWav(wav);
        if (pcm.length) this.onAudio(pcm);
      }
      if (this._ended && !this._aborted) this.onEnd();
    } catch (e) {
      if (!this._aborted) this.onError(e);
    } finally {
      this._running = false;
    }
  }
}

// ---------- Universal Custom TTS API (OpenAI-compatible / Velona / Groq / ElevenLabs / Kokoro) ----------

export async function fetchCustomTtsPcm(text, { url, apiKey = '', model = 'gpt-4o-mini-tts', voice = 'alloy', fetchImpl = globalThis.fetch, signal } = {}) {
  const v = validateTtsUrl(url);
  if (!v.ok) throw new Error(v.error);
  const endpoint = v.url;
  const isEleven = /api\.elevenlabs\.io/i.test(endpoint);

  let reqUrl = endpoint;
  let headers = { 'Content-Type': 'application/json' };
  let body;

  if (isEleven) {
    const base = endpoint.replace(/\/+$/, '');
    reqUrl = base.endsWith('/text-to-speech')
      ? `${base}/${encodeURIComponent(voice || 'JBFqnCBsd6RMkjVDRZzb')}?output_format=pcm_24000`
      : `${base}${base.includes('?') ? '&' : '?'}output_format=pcm_24000`;
    if (apiKey) headers['xi-api-key'] = apiKey;
    body = JSON.stringify({ text, model_id: model || 'eleven_flash_v2_5' });
  } else {
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    body = JSON.stringify({ model: model || 'gpt-4o-mini-tts', input: text, voice: voice || 'alloy', response_format: 'pcm' });
  }

  const res = await fetchImpl(reqUrl, { method: 'POST', headers, body, signal });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    const err = new Error(`Custom TTS HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    err.status = res.status;
    throw err;
  }
  const ab = await res.arrayBuffer();
  const { pcm } = extractPcmFromWav(Buffer.from(ab));
  return pcm;
}

export class CustomTtsVoice {
  constructor({ key = '', voice = 'alloy', model = 'gpt-4o-mini-tts', onAudio = () => {}, onEnd = () => {}, onError = () => {}, fetchImpl = globalThis.fetch } = {}) {
    let cfg = {};
    try { cfg = typeof key === 'string' && key.startsWith('{') ? JSON.parse(key) : { apiKey: key }; } catch { cfg = { apiKey: key }; }
    this.url = cfg.url || '';
    this.apiKey = cfg.apiKey || '';
    this.model = cfg.model || model || 'gpt-4o-mini-tts';
    this.voice = cfg.voice || voice || 'alloy';
    this.fetchImpl = fetchImpl;
    this.onAudio = onAudio;
    this.onEnd = onEnd;
    this.onError = onError;
    this._queue = [];
    this._ended = false;
    this._aborted = false;
    this._running = false;
    this._ac = new AbortController();
  }
  open() { return this; }
  say(text) {
    const clean = stripSpeechCues(text);
    if (!clean || this._aborted) return;
    this._queue.push(clean);
    this._pump();
  }
  end() {
    this._ended = true;
    this._pump();
  }
  abort() {
    this._aborted = true;
    this._queue = [];
    try { this._ac.abort(); } catch {}
  }
  async _pump() {
    if (this._running || this._aborted) return;
    this._running = true;
    try {
      while (this._queue.length && !this._aborted) {
        const text = this._queue.shift();
        const pcm = await fetchCustomTtsPcm(text, {
          url: this.url,
          apiKey: this.apiKey,
          model: this.model,
          voice: this.voice,
          fetchImpl: this.fetchImpl,
          signal: this._ac.signal,
        });
        if (this._aborted) return;
        if (pcm.length) this.onAudio(pcm);
      }
      if (this._ended && !this._aborted) this.onEnd();
    } catch (e) {
      if (!this._aborted) this.onError(e);
    } finally {
      this._running = false;
    }
  }
}

export const VOICEHUB_PROVIDERS = {
  winfree: {
    id: 'winfree',
    name: 'Free Windows Voice',
    Voice: WinFreeVoice,
    account: async () => ({ ok: true, free: false }),
    models: ['rate:-2', 'rate:-1', 'rate:0', 'rate:1', 'rate:2', 'rate:3', 'rate:4'],
    pick: 'rate:1',
    freeModel: null,
    rate: WINFREE_RATE,
    defaultVoice: 'default',
    warmDelay: 600_000,
  },
  customtts: {
    id: 'customtts',
    name: 'Custom TTS API',
    Voice: CustomTtsVoice,
    account: async () => ({ ok: true, free: false }),
    models: ['custom'],
    pick: 'custom',
    freeModel: null,
    rate: CUSTOM_TTS_RATE,
    defaultVoice: 'alloy',
    warmDelay: 600_000,
  },
};
