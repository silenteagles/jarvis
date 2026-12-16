// Voice Hub tests covering OpenRouter live catalog & capability checks, Groq Orpheus preset,
// WAV resampling & MP3/unsupported rejection, IPv6 ::1 URL validation, rate=0, UTF-8 PowerShell
// encoding, TTS timeouts & aborts, and platform gating.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpeaker } from '../speaker.mjs';
import {
  CUSTOM_TTS_PRESETS,
  CUSTOM_TTS_RATE,
  CustomTtsVoice,
  FREE_OPENROUTER_PRESETS,
  GROQ_ORPHEUS_MAX_CHARS,
  VOICEHUB_PROVIDERS,
  WINFREE_MODELS,
  WinFreeVoice,
  buildWindowsSynthCommand,
  clearOpenRouterCatalogCache,
  customOpenRouterModelInfo,
  detectAudioFormat,
  extractFreeOpenRouterPresets,
  extractPcmFromWav,
  fetchCustomTtsPcm,
  fetchOpenRouterCatalog,
  parseWinFreeRate,
  resamplePcm16,
  resolveOpenRouterModel,
  splitTtsChunks,
  stripSpeechCues,
  validateTtsUrl,
} from '../voicehub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeWav({ sampleRate = 24000, channels = 1, bitsPerSample = 16, formatTag = 1, samples = [1000, -1000, 2000, -2000] } = {}) {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(v, i * 2));
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(formatTag, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  wav.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return { wav, pcm };
}

// 1. Speech cue stripping
assert.equal(stripSpeechCues('[warm] Hello   there [laughing]'), 'Hello there');

// 2. TTS URL validation including IPv6 [::1] (bug #10)
assert.equal(validateTtsUrl('https://velona.in/gateway/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://127.0.0.1:8880/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://localhost:5000/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://[::1]:8880/v1/audio/speech').ok, true, 'IPv6 localhost ::1 allowed');
assert.equal(validateTtsUrl('http://example.com/v1/audio/speech').ok, false, 'remote http blocked');
assert.equal(validateTtsUrl('https://user:pass@example.com/v1/audio/speech').ok, false, 'credentials in URL blocked');
assert.equal(validateTtsUrl('not-a-url').ok, false);

// 3. Speed 0 preserved instead of becoming 1 (bug #5)
assert.equal(parseWinFreeRate(0), 0);
assert.equal(parseWinFreeRate('0'), 0);
assert.equal(parseWinFreeRate('rate:0'), 0);
assert.equal(parseWinFreeRate(-2), -2);
assert.equal(parseWinFreeRate(undefined), 1);
assert.equal(parseWinFreeRate(''), 1);

{
  let seenRate = null;
  await new Promise((resolve, reject) => {
    const v = new WinFreeVoice({
      voice: 'default',
      model: 'rate:0',
      synth: async (_text, opts) => { seenRate = opts.rate; return Buffer.from([10, 20, 30, 40]); },
      onAudio: () => {},
      onEnd: resolve,
      onError: reject,
    }).open();
    v.say('Normal speed test');
    v.end();
  });
  assert.equal(seenRate, 0, 'WinFreeVoice passes rate=0 intact');
}

// 4. PowerShell UTF-8 input encoding (bug #6)
{
  const cmd = buildWindowsSynthCommand();
  assert.ok(cmd.includes('[Console]::InputEncoding = [System.Text.Encoding]::UTF8'), 'PowerShell sets UTF-8 InputEncoding');
}

// 5. Fallback FREE_OPENROUTER_PRESETS keeps openrouter/free & current vision+tool models (bug #1)
{
  const ids = FREE_OPENROUTER_PRESETS.map((p) => p.id);
  assert.ok(ids.includes('openrouter/free'), 'keeps openrouter/free');
  assert.ok(!ids.includes('meta-llama/llama-3.3-70b-instruct:free'), 'removed missing Llama 3.3 free preset');
  assert.ok(FREE_OPENROUTER_PRESETS.every((p) => p.supportsImages && p.supportsTools));
}

// 6. Dynamic free list from OpenRouter API + fallback on network failure (bug #2)
{
  clearOpenRouterCatalogCache();
  const sampleApi = {
    data: [
      { id: 'vendor/text-only:free', name: 'Vendor: Text Only (free)', context_length: 64000, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'] }, supported_parameters: ['tools'] },
      { id: 'vendor/no-tools:free', name: 'Vendor: No Tools (free)', context_length: 64000, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['temperature'] },
      { id: 'vendor/paid-vl', name: 'Vendor: Paid VL', context_length: 128000, pricing: { prompt: '0.001', completion: '0.002' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'] },
      { id: 'vendor/good-vl:free', name: 'Vendor: Good VL (free)', context_length: 256000, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'reasoning'] },
      { id: 'openrouter/free', name: 'Free Models Router', context_length: 200000, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'] },
    ],
  };

  const presets = extractFreeOpenRouterPresets(sampleApi.data);
  assert.deepEqual(presets.map((p) => p.id), ['openrouter/free', 'vendor/good-vl:free']);

  const catOk = await fetchOpenRouterCatalog({
    force: true,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => sampleApi }),
  });
  assert.equal(catOk.ok, true);
  assert.deepEqual(catOk.freePresets.map((p) => p.id), ['openrouter/free', 'vendor/good-vl:free']);

  clearOpenRouterCatalogCache();
  const catFail = await fetchOpenRouterCatalog({
    force: true,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(catFail.ok, false);
  assert.deepEqual(catFail.freePresets.map((p) => p.id), FREE_OPENROUTER_PRESETS.map((p) => p.id));
}

// 7. customOpenRouterModelInfo & resolveOpenRouterModel use real capabilities & reject unsupported (bug #3)
{
  const unknown = customOpenRouterModelInfo('some/unknown-model:free');
  assert.equal(unknown.supportsImages, false, 'unknown model does not fake supportsImages');
  assert.equal(unknown.supportsTools, false, 'unknown model does not fake supportsTools');

  clearOpenRouterCatalogCache();
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        { id: 'vendor/text-only:free', name: 'Text Only', context_length: 32000, architecture: { input_modalities: ['text'] }, supported_parameters: ['tools'] },
        { id: 'vendor/no-tools:free', name: 'No Tools', context_length: 32000, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: [] },
        { id: 'vendor/good-vl:free', name: 'Good VL', context_length: 256000, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'] },
      ],
    }),
  });

  const r1 = await resolveOpenRouterModel('vendor/text-only:free', { fetchImpl: mockFetch });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /vision|image/i);

  const r2 = await resolveOpenRouterModel('vendor/no-tools:free', { fetchImpl: mockFetch });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /tool/i);

  const r3 = await resolveOpenRouterModel('vendor/missing:free', { fetchImpl: mockFetch });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /not found/i);

  const r4 = await resolveOpenRouterModel('vendor/good-vl:free', { fetchImpl: mockFetch });
  assert.equal(r4.ok, true);
  assert.equal(r4.info.supportsImages, true);
  assert.equal(r4.info.supportsTools, true);
  assert.equal(r4.info.contextWindow, 256000);
}

// 8. WAV sample-rate resampling, stereo downmix, and MP3/unsupported rejection (bug #8)
{
  // 12000 Hz -> 24000 Hz should double frame count
  const { wav } = makeWav({ sampleRate: 12000, channels: 1, samples: [0, 1000, 2000, 3000] });
  const parsed = extractPcmFromWav(wav);
  assert.equal(parsed.isWav, true);
  assert.equal(parsed.sampleRate, 12000);
  const resampled = resamplePcm16(parsed.pcm, 12000, CUSTOM_TTS_RATE, 1);
  assert.equal(resampled.length, 8 * 2);

  // Stereo downmix
  const stereo = Buffer.alloc(8);
  stereo.writeInt16LE(1000, 0); stereo.writeInt16LE(3000, 2);
  stereo.writeInt16LE(-1000, 4); stereo.writeInt16LE(-3000, 6);
  const mono = resamplePcm16(stereo, 24000, 24000, 2);
  assert.equal(mono.readInt16LE(0), 2000);
  assert.equal(mono.readInt16LE(2), -2000);

  // Format detection: clear signatures + Content-Type only (never misclassify raw PCM bytes)
  assert.equal(detectAudioFormat(Buffer.from('ID3\x03\x00\x00\x00'), ''), 'mp3');
  assert.equal(detectAudioFormat(Buffer.from([0xff, 0xff, 0x00, 0x00]), ''), 'pcm', 'raw PCM 0xFF 0xFF is not mp3');
  assert.equal(detectAudioFormat(Buffer.from([0x7b, 0x00, 0x01, 0x02]), ''), 'pcm', 'raw PCM starting with "{" is not text');
  assert.equal(detectAudioFormat(Buffer.from([0xff, 0xfb, 0x90, 0x00]), 'audio/mpeg'), 'mp3', 'audio/mpeg content-type detected as mp3');
  assert.equal(detectAudioFormat(Buffer.from('OggS\x00'), ''), 'ogg');
  assert.equal(detectAudioFormat(Buffer.from('fLaC\x00'), ''), 'flac');
  assert.equal(detectAudioFormat(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), ''), 'mp4');
  assert.equal(detectAudioFormat(Buffer.from('{"error":"bad"}'), 'application/json'), 'text');

  // fetchCustomTtsPcm resamples WAV to 24kHz and rejects MP3
  const pcmFromWav = await fetchCustomTtsPcm('Hello', {
    url: 'https://velona.in/gateway/v1/audio/speech',
    apiKey: 'sk_test',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
    }),
  });
  assert.equal(pcmFromWav.length, 8 * 2);

  await assert.rejects(
    () => fetchCustomTtsPcm('Hello', {
      url: 'https://velona.in/gateway/v1/audio/speech',
      apiKey: 'sk_test',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'audio/mpeg' }),
        arrayBuffer: async () => Buffer.from('ID3\x03\x00\x00\x00').buffer,
      }),
    }),
    /unsupported audio format \(MP3\)/i,
  );
}

// 9. Groq TTS preset uses Orpheus and requests wav (bug #9)
{
  const groq = CUSTOM_TTS_PRESETS.find((p) => p.id === 'groq');
  assert.ok(groq, 'Groq preset exists');
  assert.equal(groq.model, 'canopylabs/orpheus-v1-english');
  assert.notEqual(groq.model, 'playai-tts');

  let sentBody = null;
  const { wav } = makeWav({ sampleRate: 24000, samples: [100, 200] });
  await fetchCustomTtsPcm('Hi', {
    url: groq.url,
    apiKey: 'gsk_test',
    model: groq.model,
    voice: groq.voice,
    fetchImpl: async (_u, init) => {
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'audio/wav' }),
        arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
      };
    },
  });
  assert.equal(sentBody.response_format, 'wav', 'Groq Orpheus requests wav format');
}

// 10. TTS timeout and external abort behavior (bug #11)
{
  // Timeout triggers when fetch hangs
  await assert.rejects(
    () => fetchCustomTtsPcm('Slow', {
      url: 'https://velona.in/gateway/v1/audio/speech',
      apiKey: 'sk_test',
      timeoutMs: 30,
      fetchImpl: (_u, init) => new Promise((_res, rej) => {
        init.signal.addEventListener('abort', () => rej(new Error('fetch aborted')), { once: true });
      }),
    }),
    /timed out/i,
  );

  // External abort still rejects as 'aborted'
  const ac = new AbortController();
  const p = fetchCustomTtsPcm('Abort me', {
    url: 'https://velona.in/gateway/v1/audio/speech',
    apiKey: 'sk_test',
    timeoutMs: 5000,
    signal: ac.signal,
    fetchImpl: (_u, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new Error('fetch aborted')), { once: true });
    }),
  });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(() => p, /aborted/i);
}

// 11. CustomTtsVoice & ElevenLabs format still work end-to-end
{
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/octet-stream' }), arrayBuffer: async () => new Uint8Array([9, 8, 7, 6]).buffer };
  };
  const pcm2 = await fetchCustomTtsPcm('Hi Jarvis', {
    url: 'https://api.elevenlabs.io/v1/text-to-speech',
    apiKey: 'xi_test_123',
    model: 'eleven_flash_v2_5',
    voice: 'VOICE123',
    fetchImpl,
  });
  assert.deepEqual(pcm2, Buffer.from([9, 8, 7, 6]));
  assert.ok(calls[0].url.includes('/VOICE123?output_format=pcm_24000'));
  assert.equal(calls[0].headers['xi-api-key'], 'xi_test_123');

  const got = [];
  await new Promise((resolve, reject) => {
    const cv = new CustomTtsVoice({
      key: JSON.stringify({ url: 'https://api.openai.com/v1/audio/speech', apiKey: 'sk_1', model: 'gpt-4o-mini-tts', voice: 'alloy' }),
      fetchImpl,
      onAudio: (b) => got.push(b),
      onEnd: resolve,
      onError: reject,
    }).open();
    cv.say('Testing custom voice');
    cv.end();
  });
  assert.equal(got.length, 1);
}

// 12. Wiring checks in sidekick.mjs and panel.js (bugs #4, #7, #12)
{
  const sidekickSrc = fs.readFileSync(path.join(HERE, '..', 'sidekick.mjs'), 'utf8');
  const useWinfreeBlock = sidekickSrc.slice(sidekickSrc.indexOf("if (m.op === 'use_winfree')"), sidekickSrc.indexOf("else if (m.op === 'save_custom_tts')"));
  assert.ok(useWinfreeBlock.includes('agentStale = true'), 'use_winfree sets agentStale = true');
  assert.ok(useWinfreeBlock.includes('parseWinFreeRate'), 'use_winfree uses parseWinFreeRate');

  const saveCustomBlock = sidekickSrc.slice(sidekickSrc.indexOf("else if (m.op === 'save_custom_tts')"), sidekickSrc.indexOf("else if (m.op === 'remove_custom_tts_key')"));
  assert.ok(saveCustomBlock.includes('agentStale = true'), 'save_custom_tts sets agentStale = true');

  const useOrBlock = sidekickSrc.slice(sidekickSrc.indexOf("else if (m.op === 'use_openrouter_model')"), sidekickSrc.indexOf("else if (m.op === 'remove_openrouter_model')"));
  assert.ok(useOrBlock.includes('await refreshAuth()'), 'use_openrouter_model refreshes auth');
  assert.ok(useOrBlock.includes("signedIn.get('openrouter')"), 'use_openrouter_model checks OpenRouter sign-in');
  assert.ok(useOrBlock.includes("canRun('openrouter'"), 'use_openrouter_model checks canRun before switching');

  assert.ok(sidekickSrc.includes("winFreeAvailable: process.platform === 'win32'"), 'voiceHubState exposes winFreeAvailable');

  const panelSrc = fs.readFileSync(path.join(HERE, '..', '..', '..', 'panel', 'panel.js'), 'utf8');
  assert.ok(panelSrc.includes('winFreeAvailable'), 'panel.js gates Free Windows Voice by platform');
}


// 13. VOICEHUB_PROVIDERS.winfree.models (rate:-5..rate:6) through createSpeaker().setModel + warmDelay
{
  assert.deepEqual(
    VOICEHUB_PROVIDERS.winfree.models,
    ['rate:-5', 'rate:-4', 'rate:-3', 'rate:-2', 'rate:-1', 'rate:0', 'rate:1', 'rate:2', 'rate:3', 'rate:4', 'rate:5', 'rate:6'],
  );
  assert.deepEqual(WINFREE_MODELS, VOICEHUB_PROVIDERS.winfree.models);
  assert.equal(VOICEHUB_PROVIDERS.winfree.warmDelay, 600_000);
  assert.equal(VOICEHUB_PROVIDERS.customtts.warmDelay, 600_000);

  const sp = createSpeaker({ emit: () => {}, providers: VOICEHUB_PROVIDERS });
  sp.setProvider('winfree');
  assert.equal(sp.model, 'rate:1');
  for (const r of ['rate:-5', 'rate:0', 'rate:2', 'rate:6']) {
    sp.setModel(r);
    assert.equal(sp.model, r, `createSpeaker().setModel accepts ${r}`);
  }
  sp.setModel('rate:99');
  assert.equal(sp.model, 'rate:6', 'createSpeaker().setModel ignores out-of-range rate');
}

// 14. Groq Orpheus splits text into <=200 char chunks at sentence/word boundaries and plays in order
{
  const longText = [
    'First sentence explains how Jarvis listens on Windows without needing any extra cloud voice key.',
    'Second sentence describes how Groq Orpheus expects short text segments under two hundred characters so every single request succeeds cleanly.',
    'Third sentence confirms playback order is preserved end to end.',
  ].join(' ');
  assert.ok(longText.length > GROQ_ORPHEUS_MAX_CHARS);

  const chunks = splitTtsChunks(longText, GROQ_ORPHEUS_MAX_CHARS);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= GROQ_ORPHEUS_MAX_CHARS, `chunk <= 200 chars: ${c.length}`);
  assert.equal(chunks.join(' '), longText, 'chunking preserves all words in order');

  // Verify CustomTtsVoice sends each <=200-char chunk to Groq Orpheus in order and emits audio in order
  const sentInputs = [];
  const emittedMarkers = [];
  await new Promise((resolve, reject) => {
    const cv = new CustomTtsVoice({
      key: JSON.stringify({
        url: 'https://api.groq.com/openai/v1/audio/speech',
        apiKey: 'gsk_test',
        model: 'canopylabs/orpheus-v1-english',
        voice: 'daniel',
      }),
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.response_format, 'wav');
        assert.ok(body.input.length <= GROQ_ORPHEUS_MAX_CHARS);
        sentInputs.push(body.input);
        const marker = sentInputs.length * 1000;
        const { wav } = makeWav({ sampleRate: 24000, samples: [marker, marker] });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'audio/wav' }),
          arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
        };
      },
      onAudio: (buf) => emittedMarkers.push(buf.readInt16LE(0)),
      onEnd: resolve,
      onError: reject,
    }).open();
    cv.say(longText);
    cv.end();
  });
  assert.deepEqual(sentInputs, chunks, 'Groq Orpheus received chunks in exact order');
  assert.deepEqual(emittedMarkers, chunks.map((_, i) => (i + 1) * 1000), 'Groq Orpheus emitted audio in exact order');
}


// 15. WinFree failure does not step through other speech rates; keeps rate and reports error once
{
  const attemptedModels = [];
  const problems = [];
  class FailingWinFreeVoice extends WinFreeVoice {
    constructor(opts) {
      attemptedModels.push(opts.model);
      super({
        ...opts,
        synth: async () => { throw new Error('SAPI unavailable'); },
      });
    }
  }
  const sp = createSpeaker({
    emit: () => {},
    onProblem: (msg) => problems.push(msg),
    providers: {
      ...VOICEHUB_PROVIDERS,
      winfree: { ...VOICEHUB_PROVIDERS.winfree, Voice: FailingWinFreeVoice },
    },
  });
  sp.setProvider('winfree');
  sp.setModel('rate:0');
  sp.setKey('winfree');
  const reply = sp.start();
  reply.say('Hello world.');
  reply.end();
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(attemptedModels, ['rate:0'], 'never falls back to rate:1..rate:6 on failure');
  assert.equal(sp.model, 'rate:0', 'keeps chosen speech rate after failure');
  assert.deepEqual(problems, ['SAPI unavailable'], 'reports error exactly once');
}

console.log('voicehub tests: passed');
