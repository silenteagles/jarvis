// Voice Hub tests: URL safety validation, WAV-to-PCM extraction, Free Windows Voice,
// Universal Custom TTS (OpenAI/Velona + ElevenLabs), and custom OpenRouter :free model info.
import assert from 'node:assert/strict';
import {
  CustomTtsVoice,
  WinFreeVoice,
  customOpenRouterModelInfo,
  extractPcmFromWav,
  fetchCustomTtsPcm,
  stripSpeechCues,
  validateTtsUrl,
} from '../voicehub.mjs';

// 1. Speech cue stripping
assert.equal(stripSpeechCues('[warm] Hello   there [laughing]'), 'Hello there');

// 2. TTS URL validation
assert.equal(validateTtsUrl('https://velona.in/gateway/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://127.0.0.1:8880/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://localhost:5000/v1/audio/speech').ok, true);
assert.equal(validateTtsUrl('http://example.com/v1/audio/speech').ok, false, 'remote http blocked');
assert.equal(validateTtsUrl('https://user:pass@example.com/v1/audio/speech').ok, false, 'credentials in URL blocked');
assert.equal(validateTtsUrl('not-a-url').ok, false);

// 3. WAV header extraction
{
  const pcmData = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const wav = Buffer.alloc(44 + pcmData.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcmData.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(22050, 24);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcmData.length, 40);
  pcmData.copy(wav, 44);

  const out = extractPcmFromWav(wav);
  assert.equal(out.sampleRate, 22050);
  assert.deepEqual(out.pcm, pcmData);

  const raw = extractPcmFromWav(pcmData);
  assert.equal(raw.sampleRate, null);
  assert.deepEqual(raw.pcm, pcmData);
}

// 4. Custom OpenRouter :free model info
{
  const info = customOpenRouterModelInfo('meta-llama/llama-3.3-70b-instruct:free');
  assert.equal(info.provider, 'openrouter');
  assert.equal(info.id, 'meta-llama/llama-3.3-70b-instruct:free');
  assert.equal(info.supportsTools, true);
  assert.equal(info.supportsImages, true);
  assert.equal(customOpenRouterModelInfo(''), null);
  assert.equal(customOpenRouterModelInfo('bad model id with spaces'), null);
}

// 5. WinFreeVoice queues text and emits extracted PCM
{
  const chunks = [];
  let ended = false;
  await new Promise((resolve, reject) => {
    const v = new WinFreeVoice({
      voice: 'default',
      model: 'rate:2',
      synth: async (text, opts) => {
        assert.equal(text, 'Hello world');
        assert.equal(opts.rate, 2);
        return Buffer.from([10, 20, 30, 40]);
      },
      onAudio: (buf) => chunks.push(buf),
      onEnd: () => { ended = true; resolve(); },
      onError: reject,
    }).open();
    v.say('[warm] Hello world');
    v.end();
  });
  assert.equal(ended, true);
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0], Buffer.from([10, 20, 30, 40]));
}

// 6. CustomTtsVoice: OpenAI/Velona format and ElevenLabs format
{
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 8, 7, 6]).buffer };
  };

  // Velona / OpenAI compatible
  const pcm1 = await fetchCustomTtsPcm('Hi Jarvis', {
    url: 'https://velona.in/gateway/v1/audio/speech',
    apiKey: 'sk_test_123',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
    fetchImpl,
  });
  assert.deepEqual(pcm1, Buffer.from([9, 8, 7, 6]));
  assert.equal(calls[0].headers.Authorization, 'Bearer sk_test_123');
  assert.equal(calls[0].body.response_format, 'pcm');

  // ElevenLabs auto-detected
  const pcm2 = await fetchCustomTtsPcm('Hi Jarvis', {
    url: 'https://api.elevenlabs.io/v1/text-to-speech',
    apiKey: 'xi_test_123',
    model: 'eleven_flash_v2_5',
    voice: 'VOICE123',
    fetchImpl,
  });
  assert.deepEqual(pcm2, Buffer.from([9, 8, 7, 6]));
  assert.ok(calls[1].url.includes('/VOICE123?output_format=pcm_24000'));
  assert.equal(calls[1].headers['xi-api-key'], 'xi_test_123');

  // CustomTtsVoice class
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

console.log('voicehub tests: passed');
