// Durable task checkpoints, automatic handoff resume prompts, and output-token continuation.
// Persists active/paused tasks to disk after each step (request, conversation summary, plan,
// finished & unclear tool calls, and any partial reply) while stripping secret-like values.
import fs from 'node:fs';
import path from 'node:path';
import { exactWords } from './quote.mjs';
import {
  becauseOf,
  canSwitchFreeModel,
  firstFree,
  isOpenRouterAccountLimit,
  isOpenRouterFree,
  limitFrom,
  untilWords,
} from './limits.mjs';

export const MAX_FREE_SWITCHES = 3;
export const MAX_BACKUP_SWITCHES = 2;
export const MAX_CONTINUATIONS = 2;
export const PARTIAL_REPLY_MAX_CHARS = 6000;

const SECRET_KEY_RE = /(?:api[_-]?key|token|secret|password|authorization|cookie|credential)/i;
const SECRET_VAL_RE = /\b(?:sk-[a-z0-9_-]{12,}|sk-or-v1-[a-z0-9_-]{12,}|gsk_[a-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi;

/** Scrubs API keys and bearer tokens before anything touches disk or handoff text (never truncating arrays). */
export function redactSecrets(value) {
  if (typeof value === 'string') return value.replace(SECRET_VAL_RE, '[redacted]');
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redactSecrets(v);
    }
    return out;
  }
  return value;
}

const capStr = (s, max = 600) => {
  const clean = redactSecrets(String(s ?? '')).trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

/** Keeps the tail of partialReply so continuation and overlap dedupe always see the true end of the reply. */
const capTail = (s, max = PARTIAL_REPLY_MAX_CHARS) => {
  const clean = redactSecrets(String(s ?? ''));
  return clean.length > max ? clean.slice(-max) : clean;
};

/** Summarizes recent conversation messages for durable storage (text only, no images or keys). */
export function compactConversation(messages, maxMsgs = 8, maxChars = 500) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages.slice(-maxMsgs)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
    }
    const clean = capStr(text, maxChars);
    if (clean) out.push({ role: m.role, text: clean });
  }
  return out;
}

/** Atomic JSON store for active and paused tasks (survives app restarts). */
export function createTaskStore({ filePath }) {
  const readMap = () => {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && parsed.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {};
    } catch {
      return {};
    }
  };
  const writeMap = (tasks) => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch {}
  };

  return {
    filePath,
    save(task) {
      if (!task?.id) return;
      const tasks = readMap();
      tasks[task.id] = redactSecrets(task);
      writeMap(tasks);
    },
    get(id) {
      return readMap()[id] ?? null;
    },
    list() {
      return Object.values(readMap()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    },
    listPaused(kind = null) {
      return this.list().filter((t) => t.status === 'paused' && (!kind || t.kind === kind));
    },
    /** At startup, convert any leftover "active" tasks from an interrupted run into "paused" (keeping unfinished tools "unclear"). */
    recoverActive(reason = 'App closed while this task was running') {
      const tasks = readMap();
      const recovered = [];
      let changed = false;
      for (const t of Object.values(tasks)) {
        if (t && t.status === 'active') {
          t.status = 'paused';
          t.reason = t.reason || capStr(reason, 300);
          t.updatedAt = Date.now();
          recovered.push(t);
          changed = true;
        }
      }
      if (changed) writeMap(tasks);
      return recovered.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    },
    remove(id) {
      const tasks = readMap();
      if (!(id in tasks)) return false;
      delete tasks[id];
      writeMap(tasks);
      return true;
    },
  };
}

/** Tracks one running task step-by-step and checkpoints it to disk after every step. */
export function createTaskTracker(store, { id, kind = 'chat', request = '', conversation = [], plan = '', tools = [], partialReply = '', meta = {} } = {}) {
  const state = {
    id: id || `t-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    kind,
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: capStr(request, 2000),
    conversation: compactConversation(conversation),
    plan: capStr(plan, 600),
    tools: Array.isArray(tools) ? tools.map((t) => ({ ...t })) : [],
    partialReply: capTail(partialReply, PARTIAL_REPLY_MAX_CHARS),
    lastModel: null,
    reason: null,
    resumeAt: null,
    meta: redactSecrets(meta),
  };

  const persist = () => {
    state.updatedAt = Date.now();
    store?.save(state);
  };
  persist();

  return {
    id: state.id,
    setPlan(text) {
      state.plan = capStr(text, 600);
      persist();
    },
    toolStart(callId, name, args = {}) {
      const entry = {
        id: String(callId || `call-${state.tools.length + 1}`),
        name: String(name || 'unknown'),
        args: redactSecrets(args ?? {}),
        status: 'unclear',
        result: '',
      };
      state.tools.push(entry);
      persist();
    },
    toolEnd(callId, result = '', isError = false) {
      const entry = state.tools.findLast((t) => t.id === String(callId));
      const summary = capStr(typeof result === 'string' ? result : JSON.stringify(result ?? ''), 600);
      if (entry) {
        entry.status = isError ? 'error' : 'done';
        entry.result = summary;
      } else {
        state.tools.push({ id: String(callId || `call-${state.tools.length + 1}`), name: 'unknown', args: {}, status: isError ? 'error' : 'done', result: summary });
      }
      persist();
    },
    setReply(text) {
      state.partialReply = capTail(text, PARTIAL_REPLY_MAX_CHARS);
      persist();
    },
    appendReply(delta) {
      if (!delta) return;
      state.partialReply = capTail(`${state.partialReply}${delta}`, PARTIAL_REPLY_MAX_CHARS);
    },
    flush() {
      persist();
    },
    pause({ reason = '', resumeAt = null, lastModel = null } = {}) {
      state.status = 'paused';
      state.reason = capStr(reason, 300);
      state.resumeAt = Number.isFinite(resumeAt) ? resumeAt : null;
      state.lastModel = lastModel ? String(lastModel) : state.lastModel;
      persist();
    },
    complete() {
      store?.remove(state.id);
    },
    snapshot() {
      return structuredClone(state);
    },
  };
}

/** Builds a clear resume handoff prompt for the next model so it continues without repeating finished actions. */
export function buildResumePrompt(task, { userName = 'The user', assistant = 'Jarvis', from = '', untilText = '', because = '' } = {}) {
  const lines = [];
  const header = from
    ? `(Task resume handoff, not from ${userName}: ${from} stopped${because ? ` (${because})` : ''}${untilText ? `; resets around ${untilText}` : ''}, so you are continuing this in-progress task as ${assistant}.)`
    : `(Task resume handoff, not from ${userName}: you are continuing a paused task as ${assistant}.)`;
  lines.push(header);

  const q = exactWords(task?.request);
  if (q) lines.push(`${userName}'s original request (verbatim): ${q}`);

  if (task?.plan) lines.push(`Current plan: ${task.plan}`);

  const conv = Array.isArray(task?.conversation) ? task.conversation : [];
  if (conv.length) {
    lines.push('Recent conversation before this task:');
    for (const m of conv.slice(-4)) lines.push(`- ${m.role}: ${m.text}`);
  }

  const tools = Array.isArray(task?.tools) ? task.tools : [];
  const finished = tools.filter((t) => t.status === 'done');
  const failed = tools.filter((t) => t.status === 'error');
  const unclear = tools.filter((t) => t.status === 'unclear');

  if (finished.length) {
    lines.push('Already finished actions (DO NOT repeat these—do not re-edit files, re-send messages, re-click, or re-run commands already done):');
    for (const t of finished) {
      const argStr = capStr(JSON.stringify(t.args ?? {}), 160);
      lines.push(`- [DONE] ${t.name}(${argStr}) -> ${t.result || 'ok'}`);
    }
  }
  if (failed.length) {
    lines.push('Previously failed tool attempts:');
    for (const t of failed) {
      const argStr = capStr(JSON.stringify(t.args ?? {}), 160);
      lines.push(`- [FAILED] ${t.name}(${argStr}) -> ${t.result || 'error'}`);
    }
  }
  if (unclear.length) {
    lines.push('Interrupted actions whose completion is UNCLEAR (check their result or ask the user before repeating them):');
    for (const t of unclear) {
      const argStr = capStr(JSON.stringify(t.args ?? {}), 160);
      lines.push(`- [UNCLEAR] ${t.name}(${argStr})`);
    }
  }

  if (task?.partialReply) {
    lines.push(`Partial reply already shown to ${userName}:\n"""\n${task.partialReply}\n"""`);
    lines.push('Continue directly from where the partial reply stopped without repeating text already shown.');
  } else {
    lines.push('Continue the task from where it left off without repeating any finished action.');
  }

  return lines.join('\n\n');
}

/** Detects whether a stream event indicates the reply was cut off by the output token limit. */
export function isOutputTokenCutoff(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'truncated' && event.reason === 'max_tokens' && event.continued !== true) return true;
  if (event.type === 'turn_end' && (event.stopReason === 'max_tokens' || event.stopReason === 'length')) return true;
  return false;
}

/** Prompt to continue a reply cut off by max_tokens without repeating already-emitted text. */
export function buildContinuePrompt(partialReply) {
  const tail = capTail(String(partialReply ?? ''), 240);
  return `(Output token limit reached. Continue your previous reply seamlessly right after: "${tail}". Do not repeat any text already written, and do not repeat any already-finished tool actions.)`;
}

/** Removes duplicated leading text when a continuation overlaps the end of the existing partial reply. */
export function dedupeContinuation(existing, next, minOverlap = 8) {
  const a = String(existing ?? '');
  const b = String(next ?? '');
  if (!a || !b) return b;
  const maxCheck = Math.min(a.length, b.length, 240);
  for (let len = maxCheck; len >= minOverlap; len--) {
    if (a.endsWith(b.slice(0, len))) return b.slice(len);
  }
  return b;
}

/**
 * Buffers the start of a streamed continuation until overlap with `existing` is resolved,
 * so small token deltas (e.g. 1-5 chars each) still strip duplicated leading text cleanly.
 */
export function createContinuationFilter(existing, { maxBuffer = 240, minOverlap = 8 } = {}) {
  const a = String(existing ?? '');
  if (!a) return { push: (t) => String(t ?? ''), flush: () => '' };
  const tail = a.slice(-maxBuffer);
  let buf = '';
  let resolved = false;

  const couldStillOverlap = (b) => {
    for (let i = 0; i < tail.length; i++) {
      const suffix = tail.slice(i);
      if (suffix.startsWith(b)) return true;
    }
    return false;
  };

  const resolve = () => {
    if (resolved) return '';
    resolved = true;
    const out = dedupeContinuation(a, buf, minOverlap);
    buf = '';
    return out;
  };

  return {
    push(delta) {
      const s = String(delta ?? '');
      if (!s) return '';
      if (resolved) return s;
      buf += s;
      if (buf.length < maxBuffer && couldStillOverlap(buf)) return '';
      return resolve();
    },
    flush() {
      return resolve();
    },
  };
}

/**
 * Handles a prompt() error without ever deleting an unfinished task:
 * - Auto-switches when a free/backup model is available and switching is allowed.
 * - Otherwise pauses the task on disk for ANY provider limit or error (even with backups & hybrid off).
 */
export function handlePromptError({
  err,
  tracker,
  lastReply = '',
  stalled = false,
  aborted = false,
  userAborted = false,
  config = {},
  limits,
  chainOrder,
  retryCount = 0,
  modelName = (m) => String(m ?? ''),
  schedulePausedResume = () => {},
  onPanel = () => {},
  log = () => {},
  now = Date.now(),
}) {
  // User explicitly stopped/interrupted the task (Stop button, Esc, talking over it / interruptQuietly):
  // treat as cancelled, remove from paused-tasks.json, and never resume it.
  if (userAborted) {
    tracker?.complete();
    schedulePausedResume();
    onPanel();
    return { action: 'cancelled', lim: null, swap: false, retryInfo: null, pausedMsg: null };
  }

  const orFree = config.autoFreeSwitch !== false && isOpenRouterFree(config.provider, config.model);
  const lim = stalled
    ? { kind: 'busy', until: now + 2 * 60_000 }
    : (!aborted ? limitFrom(err, now) : null);

  if (tracker && lastReply) tracker.setReply(lastReply);

  const allowSwitch = !!(lim && config.provider !== 'local' && (config.hybrid || config.backups || orFree));
  const swap = allowSwitch && orFree && canSwitchFreeModel(config.provider, config.model, err, lim.kind);

  if (lim && limits) {
    limits.mark(swap || lim.kind === 'missing' ? `${config.provider}:${config.model}` : config.provider, lim.until, lim.kind);
    log('limit', { provider: config.provider, model: config.model, kind: lim.kind, until: lim.until, swap });
  }

  const maxRetries = swap ? MAX_FREE_SWITCHES : MAX_BACKUP_SWITCHES;
  if (allowSwitch && retryCount < maxRetries && firstFree(chainOrder(), limits).pick) {
    return {
      action: 'retry',
      lim,
      swap,
      retryInfo: {
        from: modelName(config.model),
        untilText: untilWords(lim.until),
        kind: lim.kind,
        count: retryCount + 1,
        checkpoint: tracker?.snapshot() ?? null,
      },
      pausedMsg: null,
    };
  }

  if (tracker) {
    let why;
    if (aborted && !stalled) {
      why = 'App closed while this task was running';
    } else if (config.provider === 'openrouter' && isOpenRouterAccountLimit(err)) {
      why = "OpenRouter's free account limit is used up";
    } else if (lim) {
      why = `${modelName(config.model)} is unavailable (${becauseOf(lim.kind)})`;
    } else {
      const detail = capStr(err?.message || String(err || 'provider error'), 120);
      why = `${modelName(config.model) || 'The model'} hit an error (${detail})`;
    }
    const resumeAt = lim?.until ?? null;
    tracker.pause({ reason: why, resumeAt, lastModel: modelName(config.model) });
    schedulePausedResume();
    onPanel();
    const when = resumeAt ? `it will resume around ${untilWords(resumeAt)}, or as soon as you pick another model` : 'you can resume it anytime or pick another model';
    const pausedMsg = `${why}. Your task is paused and saved—${when}. Say "cancel paused task" to cancel it.`;
    return { action: 'pause', lim, swap, retryInfo: null, pausedMsg };
  }

  return { action: 'error', lim, swap, retryInfo: null, pausedMsg: null };
}

/**
 * Coordinates startup recovery, safe resume (keeping the task on disk until completion and preventing double-start),
 * and explicit cancellation for paused chat tasks and background agents.
 */
export function createResumeController({
  store,
  limits,
  chainOrder,
  isBusy = () => false,
  setRetryInfo = () => {},
  enqueue = () => {},
  agents = null,
  scheduleResume = () => {},
  onPanel = () => {},
}) {
  const inFlightChatIds = new Set();

  return {
    inFlightChatIds,
    recoverOnStartup(reason) {
      return store.recoverActive(reason);
    },
    releaseInFlight(id) {
      if (id) inFlightChatIds.delete(id);
    },
    tryResume(id = null) {
      if (isBusy() && !id) { scheduleResume(); return false; }
      let resumed = false;
      const next = firstFree(chainOrder(), limits).pick;
      if (next) {
        const pausedChat = store.listPaused('chat').filter((t) => (!id || t.id === id) && !inFlightChatIds.has(t.id));
        if (!isBusy() && pausedChat.length) {
          const task = pausedChat[0];
          // Keep the task on disk until the resumed run actually completes (or is explicitly cancelled).
          inFlightChatIds.add(task.id);
          setRetryInfo({ text: task.request, from: task.lastModel || '', untilText: '', kind: 'limit', count: 0, checkpoint: task });
          enqueue(task.request, { byVoice: !!task.meta?.byVoice, listenAfter: !!task.meta?.listenAfter });
          resumed = true;
        }
        const pausedAgents = (typeof agents?.list === 'function' ? agents.list() : []).filter((a) => a.state === 'paused' && (!id || a.id === String(id)));
        if (pausedAgents.length) {
          agents?.resumePaused?.(id || null).catch?.(() => {});
          resumed = true;
        }
      }
      scheduleResume();
      onPanel();
      return resumed;
    },
    cancel(id = null) {
      let count = 0;
      for (const t of store.listPaused('chat')) {
        if (id && t.id !== id) continue;
        inFlightChatIds.delete(t.id);
        if (store.remove(t.id)) count++;
      }
      for (const a of (typeof agents?.list === 'function' ? agents.list() : [])) {
        if (a.state !== 'paused') continue;
        if (id && a.id !== id) continue;
        if (agents.stop(a.id, { state: 'stopped', reason: 'Cancelled by you' })) count++;
      }
      scheduleResume();
      onPanel();
      return count;
    },
  };
}
