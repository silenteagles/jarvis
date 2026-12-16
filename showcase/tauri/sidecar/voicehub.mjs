// Voice Hub: Free Windows SAPI/Neural TTS (no key, unlimited), Universal Custom TTS API
// (OpenAI-compatible /audio/speech, Velona TTS, Groq Orpheus, Kokoro, Piper, ElevenLabs), and
// live OpenRouter :free / custom model helpers.
import { spawn } from 'node:child_process';
import { CUE } from './speech.mjs';

export const CUSTOM_TTS_SECRET = 'custom-tts-key';
export const WINFREE_RATE = 22050;
export const CUSTOM_TTS_RATE = 24000;
export const DEFAULT_TTS_TIMEOUT_MS = 20_000;
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export const CUSTOM_TTS_PRESETS = [
  { id: 'velona', label: 'Velona TTS', url: 'https://velona.in/gateway/v1/audio/speech', model: 'gpt-4o-mini-tts', voice: 'alloy', needsKey: true },
  { id: 'openai', label: 'OpenAI TTS', url: 'https://api.openai.com/v1/audio/speech', model: 'gpt-4o-mini-tts', voice: 'alloy', needsKey: true },
  { id: 'groq', label: 'Groq TTS (Orpheus)', url: 'https://api.groq.com/openai/v1/audio/speech', model: 'canopylabs/orpheus-v1-english', voice: 'daniel', needsKey: true },
  { id: 'elevenlabs', label: 'ElevenLabs', url: 'https://api.elevenlabs.io/v1/text-to-speech', model: 'eleven_flash_v2_5', voice: 'JBFqnCBsd6RMkjVDRZzb', needsKey: true },
  { id: 'kokoro', label: 'Local Kokoro', url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart', needsKey: false },
];

// Fallback list of verified OpenRouter free models that accept image input and support tool calling.
export const FREE_OPENROUTER_PRESETS = [
  { id: 'openrouter/free', label: 'OpenRouter Auto Free', contextWindow: 200_000, maxOutputTokens: 4096, supportsImages: true, supportsTools: true, supportsThinking: false },
  { id: 'google/gemma-4-26b-a4b-it:free', label: 'Gemma 4 26B A4B (Free)', contextWindow: 262_144, maxOutputTokens: 4096, supportsImages: true, supportsTools: true, supportsThinking: false },
  { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (Free)', contextWindow: 262_144, maxOutputTokens: 4096, supportsImages: true, supportsTools: true, supportsThinking: false },
  { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (Free)', contextWindow: 1_000_000, maxOutputTokens: 4096, supportsImages: true, supportsTools: true, supportsThinking: true },
  { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni (Free)', contextWindow: 256_000, maxOutputTokens: 4096, supportsImages: true, supportsTools: true, supportsThinking: true },
];

export function stripSpeechCues(text) {
  return String(text ?? '')
    .replace(CUE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parses Windows SAPI speech rate (-5..6), preserving 0 (Normal) instead of falling back to 1. */
export function parseWinFreeRate(val, fallback = 1) {
  if (val === '' || val === null || val === undefined) return fallback;
  const raw = typeof val === 'string' ? val.trim().replace(/^rate:/i, '') : val;
  if (raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(-5, Math.min(6, Math.round(n))) : fallback;
}

/** Validates a TTS endpoint URL: https:// for remote hosts, http:// allowed only for localhost/127.0.0.1/::1. */
export function validateTtsUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { return { ok: false, error: 'Enter a valid URL starting with https:// or http://127.0.0.1' }; }
  if (u.username || u.password) return { ok: false, error: 'Do not put credentials in the URL; use the API key field.' };
  const host = u.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal)) {
    return { ok: false, error: 'Remote TTS servers must use https:// (http:// is allowed only for localhost).' };
  }
  return { ok: true, url: u.toString().replace(/\/+$/, '') };
}

/** Detects audio/error payloads from Content-Type and clear file signatures (never guessing on raw PCM bytes). */
export function detectAudioFormat(buf, contentType = '') {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const ct = String(contentType ?? '').toLowerCase();
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (ct.includes('audio/mpeg') || ct.includes('audio/mp3') || (b.length >= 3 && b.toString('ascii', 0, 3) === 'ID3')) return 'mp3';
  if (ct.includes('audio/ogg') || (b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS')) return 'ogg';
  if (ct.includes('audio/flac') || (b.length >= 4 && b.toString('ascii', 0, 4) === 'fLaC')) return 'flac';
  if (ct.includes('audio/mp4') || ct.includes('audio/aac') || (b.length >= 8 && b.toString('ascii', 4, 8) === 'ftyp')) return 'mp4';
  if (ct.includes('audio/webm')) return 'webm';
  if (ct.includes('application/json') || ct.includes('text/html') || ct.includes('text/plain')) return 'text';
  return 'pcm';
}

/** Extracts raw 16-bit PCM bytes and format metadata from a WAV buffer (or returns raw buffer if already raw PCM). */
export function extractPcmFromWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    return { isWav: false, pcm: b, sampleRate: null, channels: 1, bitsPerSample: 16, formatTag: 1 };
  }
  let sampleRate = null;
  let channels = 1;
  let bitsPerSample = 16;
  let formatTag = 1;
  let offset = 12;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === 'fmt ' && dataStart + 16 <= b.length) {
      formatTag = b.readUInt16LE(dataStart);
      channels = b.readUInt16LE(dataStart + 2) || 1;
      sampleRate = b.readUInt32LE(dataStart + 4) || null;
      bitsPerSample = b.readUInt16LE(dataStart + 14) || 16;
    } else if (id === 'data') {
      const end = Math.min(b.length, dataStart + size);
      return { isWav: true, pcm: b.subarray(dataStart, end), sampleRate, channels, bitsPerSample, formatTag };
    }
    offset = dataStart + size + (size % 2);
  }
  return { isWav: true, pcm: b.subarray(44), sampleRate, channels, bitsPerSample, formatTag };
}

/** Converts mono/multi-channel 16-bit signed LE PCM to mono at targetRate using linear interpolation. */
export function resamplePcm16(pcm, fromRate, toRate = CUSTOM_TTS_RATE, channels = 1) {
  const b = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const ch = Math.max(1, Math.round(Number(channels) || 1));
  const frameBytes = ch * 2;
  const inFrames = Math.floor(b.length / frameBytes);
  if (inFrames === 0) return Buffer.alloc(0);

  // Downmix multi-channel to mono first when needed.
  let mono;
  if (ch === 1) {
    mono = new Int16Array(inFrames);
    for (let i = 0; i < inFrames; i++) mono[i] = b.readInt16LE(i * 2);
  } else {
    mono = new Int16Array(inFrames);
    for (let i = 0; i < inFrames; i++) {
      let sum = 0;
      for (let c = 0; c < ch; c++) sum += b.readInt16LE((i * ch + c) * 2);
      mono[i] = Math.max(-32768, Math.min(32767, Math.round(sum / ch)));
    }
  }

  if (!fromRate || fromRate === toRate) {
    if (ch === 1) return b.subarray(0, inFrames * 2);
    const outBuf = Buffer.alloc(inFrames * 2);
    for (let i = 0; i < inFrames; i++) outBuf.writeInt16LE(mono[i], i * 2);
    return outBuf;
  }

  const ratio = fromRate / toRate;
  const outFrames = Math.max(1, Math.round(inFrames / ratio));
  const outBuf = Buffer.alloc(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[Math.min(idx, inFrames - 1)];
    const s1 = mono[Math.min(idx + 1, inFrames - 1)];
    const val = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    outBuf.writeInt16LE(val, i * 2);
  }
  return outBuf;
}

// ---------- OpenRouter Live Catalog & Capability Verification ----------

const CATALOG_TTL_MS = 15 * 60_000;
let catalogCache = { at: 0, byId: null, freePresets: null };

export function clearOpenRouterCatalogCache() {
  catalogCache = { at: 0, byId: null, freePresets: null };
}

function isFreeOpenRouterEntry(raw) {
  const id = String(raw?.id ?? '');
  if (id === 'openrouter/free' || id.endsWith(':free')) return true;
  const p = raw?.pricing;
  return p && String(p.prompt) === '0' && String(p.completion) === '0';
}

function shortOpenRouterLabel(raw) {
  const id = String(raw?.id ?? '');
  if (id === 'openrouter/free') return 'OpenRouter Auto Free';
  const name = String(raw?.name ?? '').replace(/^[^:]+:\s*/, '').replace(/\s+/g, ' ').trim();
  return name || `${id.split('/').pop()} (Free)`;
}

/** Builds a runtime ModelInfo object from real OpenRouter catalog metadata (or verified fallback preset). */
export function customOpenRouterModelInfo(modelId, rawModel = null) {
  const id = String(modelId ?? '').trim();
  if (!id || !/^[a-z0-9._:/-]{3,120}$/i.test(id)) return null;

  if (rawModel && typeof rawModel === 'object') {
    const inMod = Array.isArray(rawModel.architecture?.input_modalities) ? rawModel.architecture.input_modalities : [];
    const params = Array.isArray(rawModel.supported_parameters) ? rawModel.supported_parameters : [];
    return {
      id,
      name: shortOpenRouterLabel({ id, name: rawModel.name }),
      provider: 'openrouter',
      contextWindow: Number(rawModel.context_length) > 0 ? Number(rawModel.context_length) : 128_000,
      maxOutputTokens: Number(rawModel.top_provider?.max_completion_tokens) > 0 ? Number(rawModel.top_provider.max_completion_tokens) : 4096,
      supportsImages: inMod.includes('image'),
      supportsTools: params.includes('tools'),
      supportsThinking: params.includes('reasoning') || params.includes('include_reasoning'),
    };
  }

  const preset = FREE_OPENROUTER_PRESETS.find((p) => p.id === id);
  if (preset) {
    return {
      id: preset.id,
      name: preset.label,
      provider: 'openrouter',
      contextWindow: preset.contextWindow ?? 128_000,
      maxOutputTokens: preset.maxOutputTokens ?? 4096,
      supportsImages: !!preset.supportsImages,
      supportsTools: !!preset.supportsTools,
      supportsThinking: !!preset.supportsThinking,
    };
  }

  // Unknown model without live metadata: never fake vision or tool support.
  return {
    id,
    name: `${id.split('/').pop()} (Custom)`,
    provider: 'openrouter',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    supportsImages: false,
    supportsTools: false,
    supportsThinking: false,
  };
}

/** Extracts free OpenRouter models that accept image input and support tool calling, keeping openrouter/free first. */
export function extractFreeOpenRouterPresets(rawList) {
  if (!Array.isArray(rawList)) return [...FREE_OPENROUTER_PRESETS];
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (!raw?.id || !isFreeOpenRouterEntry(raw)) continue;
    const info = customOpenRouterModelInfo(raw.id, raw);
    if (!info || !info.supportsImages || !info.supportsTools) continue;
    if (seen.has(info.id)) continue;
    seen.add(info.id);
    out.push({
      id: info.id,
      label: info.name,
      contextWindow: info.contextWindow,
      maxOutputTokens: info.maxOutputTokens,
      supportsImages: info.supportsImages,
      supportsTools: info.supportsTools,
      supportsThinking: info.supportsThinking,
    });
  }
  out.sort((a, b) => {
    if (a.id === 'openrouter/free') return -1;
    if (b.id === 'openrouter/free') return 1;
    return (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
  });
  return out.length ? out : [...FREE_OPENROUTER_PRESETS];
}

/** Fetches and caches OpenRouter's live model catalog, falling back to FREE_OPENROUTER_PRESETS on error. */
export async function fetchOpenRouterCatalog({ fetchImpl = globalThis.fetch, timeoutMs = 10_000, force = false } = {}) {
  if (!force && catalogCache.byId && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return { ok: true, byId: catalogCache.byId, freePresets: catalogCache.freePresets };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(OPENROUTER_MODELS_URL, { headers: { Accept: 'application/json' }, signal: ac.signal });
    if (!res.ok) throw new Error(`OpenRouter catalog HTTP ${res.status}`);
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const byId = new Map();
    for (const item of list) if (item?.id) byId.set(item.id, item);
    const freePresets = extractFreeOpenRouterPresets(list);
    catalogCache = { at: Date.now(), byId, freePresets };
    return { ok: true, byId, freePresets };
  } catch (e) {
    return { ok: false, error: e?.message || 'Could not reach OpenRouter', byId: catalogCache.byId, freePresets: catalogCache.freePresets ?? [...FREE_OPENROUTER_PRESETS] };
  } finally {
    clearTimeout(timer);
  }
}

export function getCachedFreeOpenRouterPresets() {
  return catalogCache.freePresets ?? [...FREE_OPENROUTER_PRESETS];
}

/** Validates an OpenRouter model ID against real capabilities before registering or switching to it. */
export async function resolveOpenRouterModel(modelId, { fetchImpl = globalThis.fetch, existingModel = null, timeoutMs = 10_000 } = {}) {
  const id = String(modelId ?? '').trim();
  if (!id || !/^[a-z0-9._:/-]{3,120}$/i.test(id)) {
    return { ok: false, error: 'Enter a valid OpenRouter model ID (like openrouter/free or google/gemma-4-31b-it:free).' };
  }

  let info = null;
  if (existingModel && existingModel.provider === 'openrouter') {
    info = existingModel;
  } else {
    const cat = await fetchOpenRouterCatalog({ fetchImpl, timeoutMs });
    if (cat.byId) {
      const raw = cat.byId.get(id);
      if (!raw) return { ok: false, error: `Model "${id}" was not found on OpenRouter.` };
      info = customOpenRouterModelInfo(id, raw);
    } else {
      const preset = FREE_OPENROUTER_PRESETS.find((p) => p.id === id);
      if (!preset) {
        return { ok: false, error: `Could not verify "${id}" because OpenRouter's model list is unreachable right now.` };
      }
      info = customOpenRouterModelInfo(id);
    }
  }

  if (!info.supportsImages) {
    return { ok: false, error: `Jarvis needs vision (image input), which "${id}" does not support.` };
  }
  if (!info.supportsTools) {
    return { ok: false, error: `Jarvis needs tool calling, which "${id}" does not support.` };
  }
  return { ok: true, info };
}

// ---------- Free Windows System Voice (Zero API key, offline, unlimited) ----------

export function buildWindowsSynthCommand() {
  return [
    'Add-Type -AssemblyName System.Speech',
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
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
}

export function synthWindowsWav(text, { voice = 'default', rate = 1, timeoutMs = DEFAULT_TTS_TIMEOUT_MS } = {}, signal) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('Free Windows Voice is available on Windows only.'));
    const safeRate = parseWinFreeRate(rate, 1);
    const ps = buildWindowsSynthCommand();
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      env: { ...process.env, JARVIS_TTS_VOICE: String(voice || 'default'), JARVIS_TTS_RATE: String(safeRate) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '', settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => { try { child.kill(); } catch {} finish(reject, new Error('aborted')); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, new Error(`Windows voice synthesis timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (code !== 0) return finish(reject, new Error(err.trim() || `PowerShell TTS exited ${code}`));
      try { finish(resolve, Buffer.from(out.trim(), 'base64')); } catch (e) { finish(reject, e); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text, 'utf8');
  });
}

export class WinFreeVoice {
  constructor({ voice = 'default', model = 'rate:1', timeoutMs = DEFAULT_TTS_TIMEOUT_MS, onAudio = () => {}, onEnd = () => {}, onError = () => {}, synth = synthWindowsWav } = {}) {
    this.voice = voice || 'default';
    this.rate = parseWinFreeRate(model, 1);
    this.timeoutMs = timeoutMs;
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
        const wav = await this.synth(text, { voice: this.voice, rate: this.rate, timeoutMs: this.timeoutMs }, this._ac.signal);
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

// ---------- Universal Custom TTS API (OpenAI-compatible / Velona / Groq Orpheus / ElevenLabs / Kokoro) ----------

export const GROQ_ORPHEUS_MAX_CHARS = 200;

export function isGroqOrpheusTts(url, model = '') {
  return /api\.groq\.com/i.test(String(url ?? '')) || /^canopylabs\/orpheus/i.test(String(model ?? ''));
}

/** Splits text into chunks of at most maxChars at sentence or word boundaries, preserving order. */
export function splitTtsChunks(text, maxChars = GROQ_ORPHEUS_MAX_CHARS) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const out = [];
  let rest = clean;
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars + 1);
    let cut = -1;
    // Prefer the last sentence boundary within maxChars.
    const sentRe = /[.!?…]+["'”’)\]]*(?=\s)/g;
    let m;
    while ((m = sentRe.exec(slice)) !== null) {
      const end = m.index + m[0].length;
      if (end <= maxChars) cut = end;
    }
    // Fall back to the last word boundary within maxChars.
    if (cut <= 0) {
      const sp = slice.lastIndexOf(' ');
      if (sp > 0 && sp <= maxChars) cut = sp;
    }
    // Last resort: hard split a single token longer than maxChars.
    if (cut <= 0) cut = maxChars;
    const chunk = rest.slice(0, cut).trim();
    if (chunk) out.push(chunk);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

export async function fetchCustomTtsPcm(text, { url, apiKey = '', model = 'gpt-4o-mini-tts', voice = 'alloy', fetchImpl = globalThis.fetch, signal, timeoutMs = DEFAULT_TTS_TIMEOUT_MS } = {}) {
  const v = validateTtsUrl(url);
  if (!v.ok) throw new Error(v.error);
  const endpoint = v.url;
  const isEleven = /api\.elevenlabs\.io/i.test(endpoint);
  const isGroqOrpheus = isGroqOrpheusTts(endpoint, model);

  if (isGroqOrpheus && String(text ?? '').length > GROQ_ORPHEUS_MAX_CHARS) {
    const chunks = splitTtsChunks(text, GROQ_ORPHEUS_MAX_CHARS);
    const parts = [];
    for (const chunk of chunks) {
      parts.push(await fetchCustomTtsPcm(chunk, { url: endpoint, apiKey, model, voice, fetchImpl, signal, timeoutMs }));
    }
    return Buffer.concat(parts);
  }

  let reqUrl = endpoint;
  const headers = { 'Content-Type': 'application/json' };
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
    body = JSON.stringify({
      model: model || 'gpt-4o-mini-tts',
      input: text,
      voice: voice || 'alloy',
      response_format: isGroqOrpheus ? 'wav' : 'pcm',
    });
  }

  const ac = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => ac.abort();
  if (signal?.aborted) throw new Error('aborted');
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);

  let res;
  let ab;
  try {
    res = await fetchImpl(reqUrl, { method: 'POST', headers, body, signal: ac.signal });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      const err = new Error(`Custom TTS HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    ab = await res.arrayBuffer();
  } catch (e) {
    if (signal?.aborted) throw new Error('aborted');
    if (timedOut) throw new Error(`Custom TTS request timed out after ${timeoutMs}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  const rawBuf = Buffer.from(ab);
  const contentType = res.headers?.get?.('content-type') ?? '';
  const fmt = detectAudioFormat(rawBuf, contentType);
  if (fmt !== 'wav' && fmt !== 'pcm') {
    throw new Error(`Custom TTS returned unsupported audio format (${fmt.toUpperCase()}). Endpoint must return WAV or 16-bit PCM.`);
  }

  if (fmt === 'wav') {
    const parsed = extractPcmFromWav(rawBuf);
    if (parsed.formatTag !== 1 || parsed.bitsPerSample !== 16) {
      throw new Error(`Custom TTS returned unsupported WAV encoding (format=${parsed.formatTag}, bits=${parsed.bitsPerSample}). Only 16-bit PCM WAV is supported.`);
    }
    return resamplePcm16(parsed.pcm, parsed.sampleRate, CUSTOM_TTS_RATE, parsed.channels);
  }

  return rawBuf;
}

export class CustomTtsVoice {
  constructor({ key = '', voice = 'alloy', model = 'gpt-4o-mini-tts', timeoutMs = DEFAULT_TTS_TIMEOUT_MS, onAudio = () => {}, onEnd = () => {}, onError = () => {}, fetchImpl = globalThis.fetch } = {}) {
    let cfg = {};
    try { cfg = typeof key === 'string' && key.startsWith('{') ? JSON.parse(key) : { apiKey: key }; } catch { cfg = { apiKey: key }; }
    this.url = cfg.url || '';
    this.apiKey = cfg.apiKey || '';
    this.model = cfg.model || model || 'gpt-4o-mini-tts';
    this.voice = cfg.voice || voice || 'alloy';
    this.timeoutMs = timeoutMs;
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
    if (isGroqOrpheusTts(this.url, this.model) && clean.length > GROQ_ORPHEUS_MAX_CHARS) {
      for (const chunk of splitTtsChunks(clean, GROQ_ORPHEUS_MAX_CHARS)) this._queue.push(chunk);
    } else {
      this._queue.push(clean);
    }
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
          timeoutMs: this.timeoutMs,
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

export const WINFREE_MODELS = Array.from({ length: 12 }, (_, i) => `rate:${i - 5}`);

export const VOICEHUB_PROVIDERS = {
  winfree: {
    id: 'winfree',
    name: 'Free Windows Voice',
    Voice: WinFreeVoice,
    account: async () => ({ ok: true, credit: null }),
    models: WINFREE_MODELS,
    pick: 'rate:1',
    freeModel: null,
    rate: WINFREE_RATE,
    defaultVoice: 'default',
    warmDelay: 600_000,
    noFallback: true,
  },
  customtts: {
    id: 'customtts',
    name: 'Custom TTS API',
    Voice: CustomTtsVoice,
    account: async () => ({ ok: true, credit: null }),
    models: ['custom'],
    pick: 'custom',
    freeModel: null,
    rate: CUSTOM_TTS_RATE,
    defaultVoice: 'alloy',
    warmDelay: 600_000,
  },
};
