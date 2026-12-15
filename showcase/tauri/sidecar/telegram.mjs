// Native Telegram Bot bridge for Jarvis (long polling via Node's built-in fetch).
// Stores credentials via Jarvis's OS secret store (secrets.mjs), gates file sends through safety.mjs,
// and routes natural chat, screen Q&A, files, and voice notes directly into Jarvis's AI agent.
import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BLOCK, checkRead, checkTelegramSend } from './safety.mjs';

export const TELEGRAM_TOKEN_SECRET = 'telegram-bot-token';
export const TELEGRAM_PASSWORD_SECRET = 'telegram-password-hash';

const API_BASE = 'https://api.telegram.org';
const MAX_MSG_LEN = 4096;
const MAX_SEND_FILE_BYTES = 45 * 1024 * 1024; // Telegram Bot API 50 MB cap (safety margin)
const MAX_RECV_FILE_BYTES = 20 * 1024 * 1024; // Incoming file download cap
const PBKDF2_ITERS = 200_000;
const PBKDF2_KEYLEN = 32;

// ---------- password hashing ----------

export function hashTelegramPassword(password, salt = randomBytes(16)) {
  const pw = String(password ?? '');
  if (!pw) throw new Error('Password cannot be empty');
  const s = Buffer.isBuffer(salt) ? salt : Buffer.from(salt);
  const dk = pbkdf2Sync(pw, s, PBKDF2_ITERS, PBKDF2_KEYLEN, 'sha256');
  return `pbkdf2_sha256$${s.toString('hex')}$${dk.toString('hex')}`;
}

export function verifyTelegramPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2_sha256') return false;
  const [, saltHex, hashHex] = parts;
  if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(hashHex)) return false;
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = pbkdf2Sync(String(password), salt, PBKDF2_ITERS, expected.length, 'sha256');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ---------- text & filename helpers ----------

export function splitTelegramText(text, maxLen = MAX_MSG_LEN) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  if (s.length <= maxLen) return [s];
  const chunks = [];
  let rest = s;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < Math.floor(maxLen * 0.5)) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < Math.floor(maxLen * 0.5)) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function sanitizeFilename(name, fallback = 'file') {
  const base = path.basename(String(name ?? '')).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return (base || fallback).slice(0, 120);
}

// ---------- auth guard ----------

export class TelegramAuthGuard {
  constructor({ allowedChatId = '', passwordHash = '', timeoutMinutes = 30, maxAttempts = 5, lockoutSeconds = 300, now = () => Date.now() } = {}) {
    this.allowedChatId = String(allowedChatId ?? '').trim();
    this.passwordHash = String(passwordHash ?? '').trim();
    this.timeoutMs = Math.max(1, Number(timeoutMinutes) || 30) * 60_000;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 5);
    this.lockoutMs = Math.max(10, Number(lockoutSeconds) || 300) * 1000;
    this.now = now;
    this._sessions = new Map(); // chatId -> unlockedAt
    this._failures = new Map(); // chatId -> { count, lockedUntil }
  }

  configure({ allowedChatId, passwordHash, timeoutMinutes } = {}) {
    if (allowedChatId !== undefined) this.allowedChatId = String(allowedChatId ?? '').trim();
    if (passwordHash !== undefined) {
      const next = String(passwordHash ?? '').trim();
      if (next !== this.passwordHash) this._sessions.clear();
      this.passwordHash = next;
    }
    if (timeoutMinutes !== undefined) this.timeoutMs = Math.max(1, Number(timeoutMinutes) || 30) * 60_000;
  }

  isChatAllowed(chatId) {
    if (!this.allowedChatId) return false;
    return String(chatId ?? '').trim() === this.allowedChatId;
  }

  requiresPassword() {
    return Boolean(this.passwordHash);
  }

  isUnlocked(chatId) {
    if (!this.requiresPassword()) return true;
    const key = String(chatId ?? '').trim();
    const at = this._sessions.get(key);
    if (!at) return false;
    if (this.now() - at > this.timeoutMs) {
      this._sessions.delete(key);
      return false;
    }
    return true;
  }

  touch(chatId) {
    const key = String(chatId ?? '').trim();
    if (this._sessions.has(key)) this._sessions.set(key, this.now());
  }

  lock(chatId) {
    if (chatId != null) this._sessions.delete(String(chatId).trim());
    else this._sessions.clear();
  }

  unlock(chatId, password) {
    const key = String(chatId ?? '').trim();
    if (!this.isChatAllowed(key)) return { ok: false, reason: 'unauthorized_chat' };
    if (!this.requiresPassword()) return { ok: true, message: 'No remote password is set.' };
    const fail = this._failures.get(key) ?? { count: 0, lockedUntil: 0 };
    const now = this.now();
    if (fail.lockedUntil > now) {
      const secs = Math.ceil((fail.lockedUntil - now) / 1000);
      return { ok: false, reason: 'locked_out', message: `Too many failed attempts. Try again in ${secs}s.` };
    }
    if (verifyTelegramPassword(password, this.passwordHash)) {
      this._failures.delete(key);
      this._sessions.set(key, now);
      return { ok: true, message: `Unlocked for ${Math.round(this.timeoutMs / 60_000)} minutes. Send /lock anytime to lock.` };
    }
    fail.count += 1;
    if (fail.count >= this.maxAttempts) {
      fail.lockedUntil = now + this.lockoutMs;
      fail.count = 0;
      this._failures.set(key, fail);
      return { ok: false, reason: 'locked_out', message: `Wrong password. Locked for ${Math.round(this.lockoutMs / 1000)}s.` };
    }
    this._failures.set(key, fail);
    const left = this.maxAttempts - fail.count;
    return { ok: false, reason: 'wrong_password', message: `Wrong password (${left} attempt${left === 1 ? '' : 's'} left).` };
  }

  check(chatId) {
    const key = String(chatId ?? '').trim();
    if (!this.allowedChatId) return { ok: false, reason: 'no_chat_id' };
    if (!this.isChatAllowed(key)) return { ok: false, reason: 'unauthorized_chat' };
    if (!this.isUnlocked(key)) return { ok: false, reason: 'locked' };
    this.touch(key);
    return { ok: true };
  }
}

// ---------- Telegram Bot API helpers ----------

async function tgApi(token, method, body = null, { fetchImpl = globalThis.fetch, signal } = {}) {
  const url = `${API_BASE}/bot${token}/${method}`;
  const init = { method: 'POST', signal };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body != null) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || !data?.ok) {
    const desc = data?.description || `HTTP ${res.status}`;
    const err = new Error(`Telegram ${method}: ${desc}`);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

// ---------- Bridge factory ----------

export function createTelegramBridge({
  getConfig,
  saveConfig = () => {},
  secrets,
  askAgent,
  stopAgent = () => {},
  captureScreen = async () => null,
  getStatus = () => ({}),
  getMemory = () => '',
  transcribeVoice = null,
  onStatusChange = () => {},
  log = () => {},
  fetchImpl = globalThis.fetch,
  downloadsDir = path.join(os.homedir(), 'Jarvis', 'TelegramDownloads'),
  homeDir = os.homedir(),
} = {}) {
  const guard = new TelegramAuthGuard();
  let token = '';
  let running = false;
  let connected = false;
  let botUsername = '';
  let lastError = '';
  let offset = 0;
  let pollAbort = null;
  let pollLoop = null;
  let backoffMs = 2000;

  const syncGuardFromConfig = (passwordHash) => {
    const cfg = getConfig?.() ?? {};
    guard.configure({
      allowedChatId: cfg.telegramChatId ?? '',
      ...(passwordHash !== undefined ? { passwordHash } : {}),
      timeoutMinutes: cfg.telegramAuthTimeoutMin ?? 30,
    });
  };

  const emitStatus = () => { try { onStatusChange(status()); } catch {} };

  function status() {
    const cfg = getConfig?.() ?? {};
    return {
      enabled: !!cfg.telegramEnabled,
      connected: running && connected,
      running,
      botUsername,
      tokenSaved: !!cfg.telegramTokenSaved || !!token,
      chatId: String(cfg.telegramChatId ?? ''),
      passwordSaved: !!cfg.telegramPasswordSaved || guard.requiresPassword(),
      authTimeoutMin: Number(cfg.telegramAuthTimeoutMin) || 30,
      error: lastError,
    };
  }

  async function loadSecrets() {
    syncGuardFromConfig();
    const cfg = getConfig?.() ?? {};
    if (cfg.telegramTokenSaved && secrets) {
      token = String((await secrets.get(TELEGRAM_TOKEN_SECRET).catch(() => null)) ?? '').trim();
    }
    if (cfg.telegramPasswordSaved && secrets) {
      const hash = String((await secrets.get(TELEGRAM_PASSWORD_SECRET).catch(() => null)) ?? '').trim();
      syncGuardFromConfig(hash);
    }
    emitStatus();
  }

  async function sendText(chatId, text) {
    if (!token) throw new Error('Telegram bot token is not set.');
    const chunks = splitTelegramText(text);
    for (const chunk of chunks) {
      await tgApi(token, 'sendMessage', { chat_id: String(chatId), text: chunk }, { fetchImpl });
    }
  }

  async function sendTyping(chatId) {
    if (!token) return;
    await tgApi(token, 'sendChatAction', { chat_id: String(chatId), action: 'typing' }, { fetchImpl }).catch(() => {});
  }

  async function sendPhotoBuffer(chatId, buffer, { caption = '', filename = 'screenshot.jpg', mimeType = 'image/jpeg' } = {}) {
    if (!token) throw new Error('Telegram bot token is not set.');
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (caption) form.set('caption', String(caption).slice(0, 1024));
    form.set('photo', new Blob([buffer], { type: mimeType }), filename);
    await tgApi(token, 'sendPhoto', form, { fetchImpl });
  }

  async function sendDocumentPath(chatId, rawPath, caption = '') {
    if (!token) throw new Error('Telegram bot token is not set.');
    const expanded = String(rawPath ?? '').trim().replace(/^~(?=$|[\\/])/, homeDir);
    if (!expanded) throw new Error('Provide a file path to send.');
    const resolved = path.resolve(expanded);
    const verdict = checkRead(resolved, homeDir);
    if (verdict.level === BLOCK) throw new Error(verdict.reason || 'That file is blocked for safety.');
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new Error('That path is not a file.');
    if (stat.size > MAX_SEND_FILE_BYTES) throw new Error(`File is too large for Telegram (${(stat.size / (1024 * 1024)).toFixed(1)} MB; limit is 45 MB).`);
    const buf = await fs.readFile(resolved);
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (caption) form.set('caption', String(caption).slice(0, 1024));
    form.set('document', new Blob([buf]), path.basename(resolved));
    await tgApi(token, 'sendDocument', form, { fetchImpl });
    return path.basename(resolved);
  }

  async function downloadTelegramFile(fileId, maxBytes = MAX_RECV_FILE_BYTES) {
    const info = await tgApi(token, 'getFile', { file_id: fileId }, { fetchImpl });
    if (!info?.file_path) throw new Error('Telegram did not return a file path.');
    if (info.file_size && info.file_size > maxBytes) {
      throw new Error(`File is too large (${(info.file_size / (1024 * 1024)).toFixed(1)} MB; max ${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    const res = await fetchImpl(`${API_BASE}/file/bot${token}/${info.file_path}`);
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxBytes) throw new Error('Downloaded file exceeded size limit.');
    return { buffer: buf, filePath: info.file_path };
  }

  async function sendToOwner({ text = '', file = '' } = {}) {
    syncGuardFromConfig();
    const cfg = getConfig?.() ?? {};
    const chatId = String(cfg.telegramChatId ?? '').trim();
    if (!token) return { ok: false, error: 'Telegram bot token is not configured in Settings → Telegram.' };
    if (!chatId) return { ok: false, error: 'Telegram Chat ID is not configured in Settings → Telegram.' };
    const verdict = checkTelegramSend({ text, file }, homeDir);
    if (verdict.level === BLOCK) return { ok: false, error: verdict.reason || 'Blocked by safety check.' };
    if (file) {
      const sentName = await sendDocumentPath(chatId, file, text || '');
      return { ok: true, message: `Sent ${sentName} to Telegram.` };
    }
    await sendText(chatId, text);
    return { ok: true, message: 'Sent message to Telegram.' };
  }

  // ---------- update & command routing ----------

  function helpText() {
    return [
      'Jarvis Telegram commands:',
      '/status — Jarvis & PC status',
      '/screenshot — Capture laptop screen',
      '/look <question> — Ask Jarvis about your screen',
      '/sendfile <path> — Send a file from your PC',
      '/memory — View Second Brain & saved facts',
      '/stop or /cancel — Stop speech or active task',
      '/auth <password> — Unlock remote session',
      '/lock — Lock remote session',
      '/help — Show this list',
      '',
      'Or send any text, photo, file, or voice note directly.',
    ].join('\n');
  }

  async function handleUpdate(update) {
    const msg = update?.message;
    if (!msg || !msg.chat) return;
    const chatId = String(msg.chat.id);
    const text = String(msg.text ?? msg.caption ?? '').trim();

    syncGuardFromConfig();

    // First-time setup helper: if no Chat ID is saved yet, /start replies with their Chat ID so they can paste it into Settings.
    if (!guard.allowedChatId) {
      if (text.startsWith('/start')) {
        await sendText(chatId, `Your Telegram Chat ID is: ${chatId}\n\nPaste this into Jarvis → Settings → Telegram → Allowed Chat ID to connect.`);
      }
      return;
    }

    // Strict Chat ID allowlist: silently ignore strangers.
    if (!guard.isChatAllowed(chatId)) {
      log('telegram_blocked_chat', { chatId });
      return;
    }

    // /auth and /lock work even when locked
    if (text.startsWith('/auth')) {
      const pw = text.replace(/^\/auth(?:@\S+)?\s*/, '').trim();
      const res = guard.unlock(chatId, pw);
      await sendText(chatId, res.message || (res.ok ? 'Unlocked.' : 'Authentication failed.'));
      return;
    }
    if (text === '/lock' || text.startsWith('/lock ')) {
      guard.lock(chatId);
      await sendText(chatId, 'Session locked. Send /auth <password> to unlock.');
      return;
    }

    const auth = guard.check(chatId);
    if (!auth.ok) {
      if (auth.reason === 'locked') {
        await sendText(chatId, 'Jarvis remote session is locked. Send /auth <password> to unlock.');
      }
      return;
    }

    // Slash commands
    if (text.startsWith('/')) {
      const match = text.match(/^\/([a-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i);
      const cmd = (match?.[1] ?? '').toLowerCase();
      const arg = (match?.[2] ?? '').trim();

      if (cmd === 'start' || cmd === 'help') {
        await sendText(chatId, helpText());
        return;
      }
      if (cmd === 'stop' || cmd === 'cancel') {
        stopAgent();
        await sendText(chatId, 'Stopped current speech and active task.');
        return;
      }
      if (cmd === 'status') {
        const st = getStatus?.() ?? {};
        const totalGb = (os.totalmem() / (1024 ** 3)).toFixed(1);
        const freeGb = (os.freemem() / (1024 ** 3)).toFixed(1);
        const lines = [
          `Jarvis: ${st.status || 'Ready'}`,
          `Model: ${st.model || 'Not signed in'}`,
          `PC: ${os.hostname()} (${process.platform})`,
          `RAM: ${freeGb} GB free / ${totalGb} GB total`,
          `Uptime: ${Math.round(os.uptime() / 60)} min`,
          `Remote lock: ${guard.requiresPassword() ? 'Password enabled (unlocked)' : 'Chat ID only'}`,
        ];
        await sendText(chatId, lines.join('\n'));
        return;
      }
      if (cmd === 'memory') {
        const mem = String(await getMemory?.() ?? '').trim();
        await sendText(chatId, mem || 'No saved memories or Second Brain notes yet.');
        return;
      }
      if (cmd === 'screenshot') {
        await sendTyping(chatId);
        const shot = await captureScreen();
        if (!shot?.buffer) {
          await sendText(chatId, 'Could not capture the laptop screen right now.');
          return;
        }
        await sendPhotoBuffer(chatId, shot.buffer, { caption: 'Current laptop screen', mimeType: shot.mimeType || 'image/jpeg' });
        return;
      }
      if (cmd === 'look') {
        await sendTyping(chatId);
        const shot = await captureScreen();
        if (!shot?.buffer) {
          await sendText(chatId, 'Could not capture the laptop screen right now.');
          return;
        }
        const q = arg || 'Describe what is currently on my screen and highlight anything important.';
        const reply = await askAgent(q, { data: shot.buffer.toString('base64'), mimeType: shot.mimeType || 'image/jpeg' });
        await sendText(chatId, reply || 'Done.');
        return;
      }
      if (cmd === 'sendfile') {
        if (!arg) {
          await sendText(chatId, 'Usage: /sendfile <path to file>');
          return;
        }
        try {
          await sendTyping(chatId);
          const sent = await sendDocumentPath(chatId, arg);
          await sendText(chatId, `Sent ${sent}.`);
        } catch (e) {
          await sendText(chatId, `Could not send file: ${e.message || e}`);
        }
        return;
      }
    }

    // Incoming voice note
    if (msg.voice?.file_id) {
      await sendTyping(chatId);
      if (typeof transcribeVoice !== 'function') {
        await sendText(chatId, 'Voice transcription is not available on this setup.');
        return;
      }
      try {
        const { buffer } = await downloadTelegramFile(msg.voice.file_id);
        const mime = msg.voice.mime_type || 'audio/ogg';
        const transcript = String((await transcribeVoice(buffer, mime)) ?? '').trim();
        if (!transcript) {
          await sendText(chatId, 'Could not transcribe that voice note. Make sure a Gemini API key is connected in Jarvis Settings.');
          return;
        }
        await sendText(chatId, `Heard: ${transcript}`);
        const reply = await askAgent(transcript, null);
        await sendText(chatId, reply || 'Done.');
      } catch (e) {
        await sendText(chatId, `Voice note failed: ${e.message || e}`);
      }
      return;
    }

    // Incoming photo
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      await sendTyping(chatId);
      try {
        const largest = msg.photo[msg.photo.length - 1];
        const { buffer, filePath } = await downloadTelegramFile(largest.file_id);
        await fs.mkdir(downloadsDir, { recursive: true });
        const ext = path.extname(filePath) || '.jpg';
        const saved = path.join(downloadsDir, `${Date.now()}_photo${ext}`);
        await fs.writeFile(saved, buffer);
        const q = text || `Analyze this photo I sent from Telegram (saved at ${saved}).`;
        const mime = ext.toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
        const reply = await askAgent(q, { data: buffer.toString('base64'), mimeType: mime });
        await sendText(chatId, reply || 'Done.');
      } catch (e) {
        await sendText(chatId, `Could not process photo: ${e.message || e}`);
      }
      return;
    }

    // Incoming document
    if (msg.document?.file_id) {
      await sendTyping(chatId);
      try {
        const { buffer } = await downloadTelegramFile(msg.document.file_id);
        await fs.mkdir(downloadsDir, { recursive: true });
        const safeName = sanitizeFilename(msg.document.file_name, 'document');
        const saved = path.join(downloadsDir, `${Date.now()}_${safeName}`);
        await fs.writeFile(saved, buffer);
        const promptText = text
          ? `The user sent a file from Telegram saved at "${saved}" with message: ${text}`
          : `The user sent a file from Telegram saved at "${saved}". Acknowledge it and summarize or inspect it if helpful.`;
        const reply = await askAgent(promptText, null);
        await sendText(chatId, reply || `Saved file to ${saved}`);
      } catch (e) {
        await sendText(chatId, `Could not download document: ${e.message || e}`);
      }
      return;
    }

    // Natural language text message
    if (text) {
      await sendTyping(chatId);
      try {
        const reply = await askAgent(text, null);
        await sendText(chatId, reply || 'Done.');
      } catch (e) {
        await sendText(chatId, `Error: ${e.message || e}`);
      }
    }
  }

  // ---------- polling lifecycle ----------

  async function verifyToken(t = token) {
    const clean = String(t ?? '').trim();
    if (!clean) throw new Error('Bot token is empty.');
    const me = await tgApi(clean, 'getMe', null, { fetchImpl });
    return me?.username ? `@${me.username}` : (me?.first_name || 'Bot');
  }

  async function start() {
    if (running) return;
    syncGuardFromConfig();
    if (!token) {
      lastError = 'No bot token saved.';
      connected = false;
      emitStatus();
      return;
    }
    running = true;
    lastError = '';
    backoffMs = 2000;
    try {
      botUsername = await verifyToken(token);
      connected = true;
      emitStatus();
      log('telegram_started', { botUsername });
    } catch (e) {
      running = false;
      connected = false;
      lastError = e.message || String(e);
      emitStatus();
      return;
    }

    pollLoop = (async () => {
      while (running) {
        pollAbort = new AbortController();
        try {
          const updates = await tgApi(
            token,
            'getUpdates',
            { offset, timeout: 25, allowed_updates: ['message'] },
            { fetchImpl, signal: pollAbort.signal },
          );
          backoffMs = 2000;
          if (!connected) { connected = true; lastError = ''; emitStatus(); }
          for (const u of updates ?? []) {
            if (typeof u.update_id === 'number') offset = Math.max(offset, u.update_id + 1);
            await handleUpdate(u).catch((e) => log('telegram_update_err', { error: String(e?.message ?? e) }));
          }
        } catch (e) {
          if (!running || pollAbort?.signal?.aborted) break;
          connected = false;
          lastError = e.message || String(e);
          emitStatus();
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    })();
  }

  async function stop() {
    running = false;
    connected = false;
    try { pollAbort?.abort(); } catch {}
    pollAbort = null;
    if (pollLoop) {
      await pollLoop.catch(() => {});
      pollLoop = null;
    }
    emitStatus();
  }

  // ---------- settings mutations (called from Settings Panel) ----------

  async function saveToken(rawToken) {
    const clean = String(rawToken ?? '').trim();
    if (!clean) throw new Error('Bot token cannot be empty.');
    const username = await verifyToken(clean);
    if (secrets) await secrets.set(TELEGRAM_TOKEN_SECRET, clean);
    token = clean;
    botUsername = username;
    lastError = '';
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramTokenSaved = true; saveConfig(); }
    if (cfg?.telegramEnabled) { await stop(); await start(); }
    else emitStatus();
    return { username };
  }

  async function removeToken() {
    await stop();
    token = '';
    botUsername = '';
    lastError = '';
    if (secrets) await secrets.delete(TELEGRAM_TOKEN_SECRET).catch(() => {});
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramTokenSaved = false; cfg.telegramEnabled = false; saveConfig(); }
    emitStatus();
  }

  async function setEnabled(on) {
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramEnabled = !!on; saveConfig(); }
    if (on) await start();
    else await stop();
  }

  function setChatId(chatId) {
    const clean = String(chatId ?? '').trim();
    if (clean && !/^-?\d+$/.test(clean)) throw new Error('Chat ID must be a number (e.g. 123456789).');
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramChatId = clean; saveConfig(); }
    syncGuardFromConfig();
    emitStatus();
  }

  async function setPassword(password) {
    const pw = String(password ?? '').trim();
    if (pw.length < 4) throw new Error('Password must be at least 4 characters.');
    const hash = hashTelegramPassword(pw);
    if (secrets) await secrets.set(TELEGRAM_PASSWORD_SECRET, hash);
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramPasswordSaved = true; saveConfig(); }
    syncGuardFromConfig(hash);
    emitStatus();
  }

  async function removePassword() {
    if (secrets) await secrets.delete(TELEGRAM_PASSWORD_SECRET).catch(() => {});
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramPasswordSaved = false; saveConfig(); }
    syncGuardFromConfig('');
    emitStatus();
  }

  function setTimeoutMinutes(mins) {
    const n = Math.max(1, Math.min(1440, Math.round(Number(mins) || 30)));
    const cfg = getConfig?.();
    if (cfg) { cfg.telegramAuthTimeoutMin = n; saveConfig(); }
    syncGuardFromConfig();
    emitStatus();
  }

  async function testConnection() {
    if (!token) throw new Error('Save a bot token first.');
    const username = await verifyToken(token);
    botUsername = username;
    lastError = '';
    const cfg = getConfig?.() ?? {};
    if (cfg.telegramChatId) {
      await sendText(cfg.telegramChatId, `Jarvis connected (${username}).`);
      emitStatus();
      return `Connected as ${username} and sent a test message.`;
    }
    emitStatus();
    return `Connected as ${username}. Send /start to your bot to get your Chat ID.`;
  }

  return {
    guard,
    status,
    loadSecrets,
    start,
    stop,
    handleUpdate,
    sendToOwner,
    saveToken,
    removeToken,
    setEnabled,
    setChatId,
    setPassword,
    removePassword,
    setTimeoutMinutes,
    testConnection,
  };
}
