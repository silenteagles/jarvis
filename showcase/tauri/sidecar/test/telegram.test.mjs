// Telegram bridge tests: password hashing, Chat ID allowlist, /auth & /lock lockout/timeout,
// commands (/start, /status, /stop, /screenshot, /look, /sendfile safety), incoming photos/files/voice,
// natural AI chat, long-message chunking, and outgoing sendToOwner. Run: node test/telegram.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TELEGRAM_PASSWORD_SECRET,
  TELEGRAM_TOKEN_SECRET,
  TelegramAuthGuard,
  createTelegramBridge,
  hashTelegramPassword,
  sanitizeFilename,
  splitTelegramText,
  verifyTelegramPassword,
} from '../telegram.mjs';

// 1. Password hashing & verification
{
  const h1 = hashTelegramPassword('secret123');
  const h2 = hashTelegramPassword('secret123');
  assert.notEqual(h1, h2, 'unique random salt per hash');
  assert.ok(h1.startsWith('pbkdf2_sha256$'));
  assert.equal(verifyTelegramPassword('secret123', h1), true);
  assert.equal(verifyTelegramPassword('wrong', h1), false);
  assert.equal(verifyTelegramPassword('secret123', 'corrupt'), false);
}

// 2. Text chunking & filename sanitization
{
  assert.deepEqual(splitTelegramText(''), []);
  assert.deepEqual(splitTelegramText('hello'), ['hello']);
  const chunks = splitTelegramText('a'.repeat(4500), 4096);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length + chunks[1].length, 4500);
  assert.equal(sanitizeFilename('../../evil .env'), 'evil_.env');
  assert.equal(sanitizeFilename('...'), 'file');
}

// 3. TelegramAuthGuard: Chat ID lock, /auth, /lock, lockout, timeout
{
  let now = 1_000_000;
  const hash = hashTelegramPassword('pass1234');
  const g = new TelegramAuthGuard({ allowedChatId: '999', passwordHash: hash, timeoutMinutes: 10, maxAttempts: 2, lockoutSeconds: 60, now: () => now });
  assert.equal(g.check('888').ok, false);
  assert.equal(g.check('888').reason, 'unauthorized_chat');
  assert.equal(g.check('999').ok, false);
  assert.equal(g.check('999').reason, 'locked');

  assert.equal(g.unlock('999', 'bad1').reason, 'wrong_password');
  assert.equal(g.unlock('999', 'bad2').reason, 'locked_out');
  assert.equal(g.unlock('999', 'pass1234').reason, 'locked_out', 'still locked out during cooldown');

  now += 61_000;
  assert.equal(g.unlock('999', 'pass1234').ok, true);
  assert.equal(g.check('999').ok, true);

  now += 11 * 60_000;
  assert.equal(g.check('999').reason, 'locked', 'auto-locked after inactivity timeout');

  assert.equal(g.unlock('999', 'pass1234').ok, true);
  g.lock('999');
  assert.equal(g.check('999').reason, 'locked', 'manual /lock works');
}

// 4. End-to-end Telegram bridge behavior with mocked Telegram API
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-tg-test-'));
  const safeFile = path.join(tmp, 'notes.txt');
  const envFile = path.join(tmp, '.env');
  await fs.writeFile(safeFile, 'hello jarvis');
  await fs.writeFile(envFile, 'SECRET=123');

  const config = {
    telegramEnabled: false,
    telegramChatId: '',
    telegramTokenSaved: false,
    telegramPasswordSaved: false,
    telegramAuthTimeoutMin: 30,
  };
  const secretStore = new Map();
  const secrets = {
    async get(k) { return secretStore.get(k) ?? null; },
    async set(k, v) { secretStore.set(k, v); },
    async delete(k) { secretStore.delete(k); },
  };

  const sent = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/file/bot')) {
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('mock-binary-data') };
    }
    const method = u.split('/').pop();
    const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : (init.body ? JSON.parse(init.body) : {});
    sent.push({ method, body });
    if (method === 'getMe') return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: 'jarvis_test_bot' } }) };
    if (method === 'getFile') return { ok: true, status: 200, json: async () => ({ ok: true, result: { file_path: 'voice/clip.ogg', file_size: 16 } }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  };

  let stopped = false;
  const asked = [];
  const tg = createTelegramBridge({
    getConfig: () => config,
    saveConfig: () => {},
    secrets,
    askAgent: async (text, image) => { asked.push({ text, hasImage: !!image }); return `Reply to: ${text}`; },
    stopAgent: () => { stopped = true; },
    captureScreen: async () => ({ buffer: Buffer.from('fake-jpeg'), mimeType: 'image/jpeg' }),
    getStatus: () => ({ status: 'Ready', model: 'Gemini / gemini-2.5-flash' }),
    getMemory: () => 'Saved memories: User loves clean code.',
    transcribeVoice: async () => 'open my notes',
    fetchImpl,
    downloadsDir: path.join(tmp, 'downloads'),
    homeDir: tmp,
  });

  // Save token (verifies via getMe and stores in secrets)
  const saved = await tg.saveToken('123456:TESTTOKEN');
  assert.equal(saved.username, '@jarvis_test_bot');
  assert.equal(secretStore.get(TELEGRAM_TOKEN_SECRET), '123456:TESTTOKEN');
  assert.equal(config.telegramTokenSaved, true);

  // Before Chat ID is configured, /start tells the user their Chat ID
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/start' } });
  assert.ok(sent.at(-1).body.text.includes('777'));

  // Set Chat ID & password
  tg.setChatId('777');
  await tg.setPassword('mysecret');
  assert.ok(secretStore.get(TELEGRAM_PASSWORD_SECRET).startsWith('pbkdf2_sha256$'));

  // Stranger is ignored
  const beforeStranger = sent.length;
  await tg.handleUpdate({ message: { chat: { id: 888 }, text: 'hello' } });
  assert.equal(sent.length, beforeStranger);

  // Owner is locked until /auth
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: 'hello' } });
  assert.ok(sent.at(-1).body.text.toLowerCase().includes('locked'));

  // Unlock with /auth
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/auth mysecret' } });
  assert.ok(sent.at(-1).body.text.includes('Unlocked'));

  // Natural chat
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: 'what is 2+2?' } });
  assert.equal(asked.at(-1).text, 'what is 2+2?');
  assert.equal(sent.at(-1).body.text, 'Reply to: what is 2+2?');

  // /status, /memory, /stop
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/status' } });
  assert.ok(sent.at(-1).body.text.includes('Gemini / gemini-2.5-flash'));
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/memory' } });
  assert.ok(sent.at(-1).body.text.includes('User loves clean code'));
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/stop' } });
  assert.equal(stopped, true);

  // /screenshot & /look
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/screenshot' } });
  assert.equal(sent.at(-1).method, 'sendPhoto');
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: '/look what error is this?' } });
  assert.equal(asked.at(-1).hasImage, true);
  assert.equal(asked.at(-1).text, 'what error is this?');

  // /sendfile allows normal file, blocks .env
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: `/sendfile ${safeFile}` } });
  assert.ok(sent.some((s) => s.method === 'sendDocument'));
  await tg.handleUpdate({ message: { chat: { id: 777 }, text: `/sendfile ${envFile}` } });
  assert.ok(sent.at(-1).body.text.includes('Could not send file'));

  // Incoming voice note
  await tg.handleUpdate({ message: { chat: { id: 777 }, voice: { file_id: 'v1', mime_type: 'audio/ogg' } } });
  assert.equal(asked.at(-1).text, 'open my notes');

  // Incoming photo & document
  await tg.handleUpdate({ message: { chat: { id: 777 }, photo: [{ file_id: 'p1' }], caption: 'check this' } });
  assert.equal(asked.at(-1).hasImage, true);
  assert.equal(asked.at(-1).text, 'check this');

  await tg.handleUpdate({ message: { chat: { id: 777 }, document: { file_id: 'd1', file_name: 'report.txt' }, caption: 'summarize' } });
  assert.ok(asked.at(-1).text.includes('report.txt'));

  // Outgoing sendToOwner (text + safety-blocked .env)
  const okSend = await tg.sendToOwner({ text: 'Summary ready!' });
  assert.equal(okSend.ok, true);
  const badSend = await tg.sendToOwner({ file: envFile });
  assert.equal(badSend.ok, false);

  await fs.rm(tmp, { recursive: true, force: true });
}

console.log('telegram tests: passed');
