// Automatic model switching & task resume tests:
// - limit before output (single free model -> next free model, retry cap)
// - account-wide OpenRouter free limit -> backup provider (skips other free models)
// - limit halfway through a reply (preserves partial reply)
// - limit after a tool has run + unclear in-flight tool (never repeat finished action)
// - Bug 1: redactSecrets does not truncate arrays > 30 items (full tool history preserved)
// - Bug 2: startup treats leftover "active" chat tasks as paused & resumes them (unfinished tools stay "unclear")
// - Bug 3: never delete unfinished task on error; pause for any provider limit/error even with backups & hybrid off
// - Bug 4: tryResumePausedTasks keeps task on disk until resumed run completes and prevents double-start
// - Bug 5: continuation filter buffers small streamed deltas before removing overlap
// - Bug 6: partialReply keeps the tail (end) of >6000-char replies for accurate continuation
// - Real prompt()-style end-to-end flow tests driving createTaskTracker + createContinuationFilter +
//   handlePromptError + createResumeController against fake streaming models.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { createAgents } from '../agents.mjs';
import {
  becauseOf,
  canSwitchFreeModel,
  createLimits,
  firstFree,
  isOpenRouterAccountLimit,
  limitFrom,
} from '../limits.mjs';
import {
  MAX_BACKUP_SWITCHES,
  MAX_CONTINUATIONS,
  MAX_FREE_SWITCHES,
  PARTIAL_REPLY_MAX_CHARS,
  buildContinuePrompt,
  buildResumePrompt,
  createContinuationFilter,
  createResumeController,
  createTaskStore,
  createTaskTracker,
  dedupeContinuation,
  handlePromptError,
  isOutputTokenCutoff,
  redactSecrets,
} from '../taskresume.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-taskresume-'));
const storeFile = path.join(tmpDir, 'paused-tasks.json');

/**
 * Mirrors sidekick.mjs's real prompt() lifecycle (tracker, continuation loop with createContinuationFilter,
 * handlePromptError, and createResumeController) against a scripted async-generator model.
 */
function createPromptHarness({ filePath, config, chainOrder, limits, runModel }) {
  const store = createTaskStore({ filePath });
  let busy = false;
  let userAborted = false;
  let controller = null;
  let retryInfo = null;
  const startedRuns = [];
  const emittedReplies = [];
  const errors = [];
  const queue = [];

  const enqueue = (text, opts = {}) => {
    const p = Promise.resolve().then(() => prompt(text, opts));
    queue.push(p);
    return p;
  };

  const resumeCtl = createResumeController({
    store,
    limits,
    chainOrder,
    isBusy: () => busy,
    setRetryInfo: (info) => { retryInfo = info; },
    enqueue,
  });

  async function prompt(text, { byVoice = false, listenAfter = false } = {}) {
    const retrying = retryInfo?.text === text ? retryInfo : null;
    const retryCount = retrying?.count ?? 0;
    if (retrying) retryInfo = null;

    busy = true;
    userAborted = false;
    let stalled = false;
    controller = new AbortController();
    let lastReply = '';
    let tracker = null;
    let retryNext = null;
    const activeId = retrying?.checkpoint?.id ?? null;

    try {
      const resumeBlock = retrying?.checkpoint
        ? buildResumePrompt(retrying.checkpoint, {
          userName: 'Alex',
          assistant: 'Jarvis',
          from: retrying.from || '',
          untilText: retrying.untilText || '',
          because: retrying.kind ? becauseOf(retrying.kind) : '',
        })
        : '';
      const initialInput = resumeBlock ? `${text}\n${resumeBlock}` : text;

      tracker = createTaskTracker(store, {
        id: activeId || undefined,
        kind: 'chat',
        request: text,
        conversation: retrying?.checkpoint?.conversation ?? [],
        plan: retrying?.checkpoint?.plan ?? '',
        tools: retrying?.checkpoint?.tools ?? [],
        partialReply: retrying?.checkpoint?.partialReply ?? '',
        meta: { byVoice, listenAfter },
      });
      startedRuns.push({ id: tracker.id, text, input: initialInput, checkpoint: retrying?.checkpoint ?? null });

      let continuations = 0;
      let nextInput = initialInput;
      while (nextInput != null) {
        let cutoff = false;
        const isCont = continuations > 0;
        const contFilter = isCont ? createContinuationFilter(lastReply) : null;
        const streamInput = nextInput;
        nextInput = null;

        for await (const e of runModel({
          input: streamInput, isCont, continuations, taskId: tracker.id,
          signal: controller.signal,
          triggerStall: () => { stalled = true; controller.abort(); },
          triggerUserStop: () => { userAborted = true; controller.abort(); },
          triggerInterruptQuietly: () => { userAborted = true; controller.abort(); },
        })) {
          if (e.type === 'text_delta') {
            let t = e.text;
            if (contFilter) {
              t = contFilter.push(t);
              if (!t) continue;
            }
            lastReply += t;
          } else if (e.type === 'tool_call_start') {
            tracker.toolStart(e.toolCallId, e.name, e.args ?? {});
          } else if (e.type === 'tool_call_end') {
            tracker.toolEnd(e.toolCallId, e.result, !!e.isError);
          } else if (e.type === 'turn_end') {
            if (isOutputTokenCutoff(e)) cutoff = true;
            if (lastReply) tracker.setReply(lastReply);
          } else if (isOutputTokenCutoff(e)) {
            cutoff = true;
          } else if (e.type === 'error') {
            throw e.error;
          }
        }
        if (contFilter) {
          const tail = contFilter.flush();
          if (tail) lastReply += tail;
        }
        if (cutoff && continuations < MAX_CONTINUATIONS) {
          continuations++;
          tracker.setReply(lastReply);
          nextInput = buildContinuePrompt(lastReply);
        }
      }

      if (stalled && !userAborted) throw new Error('Model stalled');
      tracker.complete();
      emittedReplies.push(lastReply);
      return lastReply;
    } catch (err) {
      const outcome = handlePromptError({
        err,
        tracker,
        lastReply,
        stalled,
        aborted: controller.signal.aborted,
        userAborted,
        config,
        limits,
        chainOrder,
        retryCount,
        modelName: (m) => String(m),
      });
      if (outcome.action === 'retry' && outcome.retryInfo) {
        retryNext = { text, byVoice, listenAfter, info: { text, ...outcome.retryInfo } };
      } else {
        errors.push(outcome.pausedMsg || err.message);
      }
      return null;
    } finally {
      if (!retryNext && (tracker?.id || activeId)) resumeCtl.releaseInFlight(tracker?.id ?? activeId);
      busy = false;
    }
  }

  return { store, resumeCtl, prompt, startedRuns, emittedReplies, errors, drain: () => Promise.all(queue.splice(0)) };
}

try {
  // 1. Limit before any output: single free OpenRouter model -> next free model (and retry cap prevents loops)
  {
    let clock = 1_000_000;
    const limits = createLimits({ now: () => clock });
    const order = [
      { provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' },
      { provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free', spec: 'openrouter:google/gemma-4-26b-a4b-it:free', slot: 'backup_free' },
      { provider: 'gemini', model: 'gemini-2.5-flash', spec: 'gemini:gemini-2.5-flash', slot: 'backup1' },
    ];
    const err429 = Object.assign(new Error('429 rate limit exceeded on upstream provider'), { status: 429 });
    const lim = limitFrom(err429, clock);
    assert.equal(lim.kind, 'limit');
    assert.equal(canSwitchFreeModel('openrouter', 'openrouter/free', err429, lim.kind), true);
    limits.mark('openrouter:openrouter/free', lim.until, lim.kind);

    const next = firstFree(order, limits);
    assert.equal(next.pick.spec, 'openrouter:google/gemma-4-26b-a4b-it:free');
    assert.equal(limits.isLimited('openrouter'), false);
    assert.equal(MAX_FREE_SWITCHES, 3);
    assert.equal(MAX_BACKUP_SWITCHES, 2);
  }

  // 2. Account-wide OpenRouter free limit -> skips remaining free models and moves straight to backup provider
  {
    const clock = 2_000_000;
    const limits = createLimits({ now: () => clock });
    const order = [
      { provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' },
      { provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free', spec: 'openrouter:google/gemma-4-26b-a4b-it:free', slot: 'backup_free' },
      { provider: 'gemini', model: 'gemini-2.5-flash', spec: 'gemini:gemini-2.5-flash', slot: 'backup1' },
    ];
    const acctErr = Object.assign(new Error('429 Rate limit exceeded: free-models-per-day'), { status: 429 });
    const lim = limitFrom(acctErr, clock);
    assert.equal(isOpenRouterAccountLimit(acctErr), true);
    assert.equal(canSwitchFreeModel('openrouter', 'openrouter/free', acctErr, lim.kind), false);
    limits.mark('openrouter', lim.until, lim.kind);
    assert.equal(firstFree(order, limits).pick.spec, 'gemini:gemini-2.5-flash');
  }

  // 3. Bug 1 regression test: redactSecrets must NOT truncate arrays > 30 items (all tool calls preserved)
  {
    const store = createTaskStore({ filePath: storeFile });
    const tracker = createTaskTracker(store, { id: 'task-many-tools', kind: 'chat', request: 'Run 35 steps.' });
    for (let i = 1; i <= 35; i++) {
      tracker.toolStart(`c${i}`, 'step_tool', { step: i, apiKey: `sk-or-v1-secretkeyvalue${String(i).padStart(8, '0')}` });
      tracker.toolEnd(`c${i}`, `done step ${i} Bearer gsk_secretvalue${String(i).padStart(8, '0')}`, false);
    }
    const saved = store.get('task-many-tools');
    assert.equal(saved.tools.length, 35, 'all 35 tool calls must be preserved without 30-item truncation');
    assert.equal(saved.tools[34].id, 'c35');
    assert.equal(saved.tools[34].args.apiKey, '[redacted]', 'secrets in tool #35 must still be redacted');
    assert.ok(!saved.tools[34].result.includes('gsk_secretvalue'), 'bearer secrets in tool #35 result must be redacted');
    tracker.complete();
  }

  // 4. Bug 2 regression test: startup treats leftover "active" chat tasks as paused & resumes them; unfinished tools stay "unclear"
  {
    const f = path.join(tmpDir, 'bug2-startup.json');
    const preStore = createTaskStore({ filePath: f });
    const tr = createTaskTracker(preStore, { id: 'task-crashed-active', kind: 'chat', request: 'Edit config and send alert' });
    tr.toolStart('c1', 'edit_file', { path: 'config.json' });
    tr.toolEnd('c1', 'Updated config.json', false);
    tr.toolStart('c2', 'send_message', { to: 'team' }); // app crashed before toolEnd!
    assert.equal(preStore.get('task-crashed-active').status, 'active');

    // Simulate app restart with a fresh prompt harness
    const limits = createLimits();
    const h = createPromptHarness({
      filePath: f,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits,
      async *runModel() {
        yield { type: 'text_delta', text: 'Checked and finished.' };
        yield { type: 'turn_end', stopReason: 'end_turn' };
      },
    });

    const recovered = h.resumeCtl.recoverOnStartup();
    assert.equal(recovered.length, 1, 'leftover active task must be recovered at startup');
    const afterRecover = h.store.get('task-crashed-active');
    assert.equal(afterRecover.status, 'paused', 'leftover active task becomes paused');
    assert.equal(afterRecover.tools[0].status, 'done');
    assert.equal(afterRecover.tools[1].status, 'unclear', 'unfinished tool must stay unclear');

    assert.equal(h.resumeCtl.tryResume(), true, 'startup tryResume must resume recovered task');
    await h.drain();
    assert.equal(h.startedRuns.length, 1);
    assert.match(h.startedRuns[0].input, /\[DONE\] edit_file/);
    assert.match(h.startedRuns[0].input, /\[UNCLEAR\] send_message/);
    assert.equal(h.store.get('task-crashed-active'), null, 'task removed only after resumed run completes');
  }

  // 5. Bug 3 regression test: never delete unfinished task on error; pause for ANY provider limit/error even with backups & hybrid off
  {
    const f = path.join(tmpDir, 'bug3-never-delete.json');
    const limits = createLimits();
    let mode = 'generic_err';
    const h = createPromptHarness({
      filePath: f,
      config: { provider: 'openai', model: 'gpt-4o', backups: false, hybrid: false, autoFreeSwitch: false },
      chainOrder: () => [{ provider: 'openai', model: 'gpt-4o', spec: 'openai:gpt-4o', slot: 'default' }],
      limits,
      async *runModel() {
        if (mode === 'generic_err') {
          yield { type: 'tool_call_start', toolCallId: 't1', name: 'edit_file', args: { file: 'a.txt' } };
          yield { type: 'tool_call_end', toolCallId: 't1', result: 'ok', isError: false };
          yield { type: 'text_delta', text: 'Halfway answer...' };
          throw new Error('unexpected 500 upstream failure');
        }
        if (mode === 'limit_err') {
          throw Object.assign(new Error('429 rate limit exceeded'), { status: 429 });
        }
        yield { type: 'text_delta', text: 'All done.' };
        yield { type: 'turn_end', stopReason: 'end_turn' };
      },
    });

    // (a) Generic non-limit error with backups=false & hybrid=false -> MUST pause, NOT delete
    await h.prompt('Refactor module A');
    const pausedAfterGeneric = h.store.listPaused('chat');
    assert.equal(pausedAfterGeneric.length, 1, 'generic error must pause task instead of deleting it');
    assert.equal(pausedAfterGeneric[0].tools.length, 1);
    assert.equal(pausedAfterGeneric[0].partialReply, 'Halfway answer...');

    // (b) Provider limit error with backups=false & hybrid=false -> MUST pause, NOT delete
    mode = 'limit_err';
    const h2 = createPromptHarness({
      filePath: path.join(tmpDir, 'bug3-limit-no-backups.json'),
      config: { provider: 'anthropic', model: 'claude-sonnet-4-5', backups: false, hybrid: false, autoFreeSwitch: false },
      chainOrder: () => [{ provider: 'anthropic', model: 'claude-sonnet-4-5', spec: 'anthropic:claude-sonnet-4-5', slot: 'default' }],
      limits: createLimits(),
      async *runModel() {
        throw Object.assign(new Error('429 rate limit exceeded'), { status: 429 });
      },
    });
    await h2.prompt('Write release notes');
    assert.equal(h2.store.listPaused('chat').length, 1, 'limit error with backups & hybrid off must pause task');

    // (c) Explicit cancel deletes it
    assert.equal(h2.resumeCtl.cancel(), 1);
    assert.equal(h2.store.listPaused('chat').length, 0, 'explicit cancel removes paused task');
  }

  // 6. Bug 4 regression test: tryResumePausedTasks keeps task on disk until resumed run completes & prevents double-start
  {
    const f = path.join(tmpDir, 'bug4-keep-on-disk.json');
    const preStore = createTaskStore({ filePath: f });
    const tr = createTaskTracker(preStore, { id: 'task-no-double', kind: 'chat', request: 'Finish long analysis' });
    tr.pause({ reason: 'Rate limited', resumeAt: Date.now() - 1000, lastModel: 'Model A' });

    let releaseModel;
    const modelGate = new Promise((r) => { releaseModel = r; });
    const limits = createLimits();
    const h = createPromptHarness({
      filePath: f,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits,
      async *runModel() {
        // While the resumed run is in progress, task MUST still exist on disk
        assert.ok(h.store.get('task-no-double'), 'task must remain on disk while resumed run is still running');
        await modelGate;
        yield { type: 'text_delta', text: 'Completed analysis.' };
        yield { type: 'turn_end', stopReason: 'end_turn' };
      },
    });

    // Call tryResume TWICE back-to-back before the queued run finishes
    assert.equal(h.resumeCtl.tryResume(), true, 'first tryResume starts the task');
    assert.ok(h.store.get('task-no-double'), 'task must NOT be deleted immediately by tryResume');
    assert.equal(h.resumeCtl.tryResume(), false, 'second tryResume must NOT start the same task twice');

    releaseModel();
    await h.drain();
    assert.equal(h.startedRuns.length, 1, 'task must only be started once');
    assert.equal(h.store.get('task-no-double'), null, 'task is removed from disk only after completion');
  }

  // 7. Bug 5 regression test: continuation buffers small streamed chunks before removing overlap (tested through prompt() flow)
  {
    const f = path.join(tmpDir, 'bug5-small-chunks.json');
    const limits = createLimits();
    let callNum = 0;
    const h = createPromptHarness({
      filePath: f,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits,
      async *runModel({ isCont }) {
        callNum++;
        if (!isCont) {
          yield { type: 'text_delta', text: 'Here is how the pipeline works step by step.' };
          yield { type: 'turn_end', stopReason: 'max_tokens' };
        } else {
          // Repeats "works step by step." in tiny 2-4 char chunks before continuing
          for (const piece of ['wo', 'rks', ' st', 'ep ', 'by ', 'ste', 'p.', ' Nex', 't, we verify.']) {
            yield { type: 'text_delta', text: piece };
          }
          yield { type: 'turn_end', stopReason: 'end_turn' };
        }
      },
    });

    const reply = await h.prompt('Explain the pipeline.');
    assert.equal(callNum, 2, 'should trigger one continuation after max_tokens');
    assert.equal(reply, 'Here is how the pipeline works step by step. Next, we verify.', 'small overlapping chunks must be deduplicated cleanly');

    // Direct filter check when stream ends while still inside overlap
    const flt = createContinuationFilter('Alpha beta gamma delta');
    assert.equal(flt.push('gamma '), '');
    assert.equal(flt.push('delta'), '');
    assert.equal(flt.flush(), '', 'exact overlap with no trailing text produces empty string');
  }

  // 8. Bug 6 regression test: partialReply keeps the END (tail) of replies > 6000 chars for accurate continuation
  {
    const f = path.join(tmpDir, 'bug6-tail.json');
    const store = createTaskStore({ filePath: f });
    const tr = createTaskTracker(store, { id: 'task-long-reply', kind: 'chat', request: 'Write a long guide' });
    const head = 'HEAD_BEGINNING_'.repeat(500); // 7500 chars
    const tail = 'FINAL_SENTENCE_END_MARKER_42.';
    tr.setReply(head + tail);

    const saved = store.get('task-long-reply');
    assert.equal(saved.partialReply.length, PARTIAL_REPLY_MAX_CHARS);
    assert.ok(saved.partialReply.endsWith(tail), 'partialReply must preserve the end of the reply');
    assert.ok(!saved.partialReply.endsWith('…'), 'partialReply must not corrupt tail with ellipsis');

    const contPrompt = buildContinuePrompt(saved.partialReply);
    assert.ok(contPrompt.includes(tail), 'continue prompt must reference the true end of the reply');
    assert.equal(dedupeContinuation(saved.partialReply, 'END_MARKER_42. Next section.'), ' Next section.');
    tr.complete();
  }

  // 9. Sidekick & background agent wiring checks
  {
    const sidekickSrc = fs.readFileSync(path.join(HERE, '..', 'sidekick.mjs'), 'utf8');
    assert.ok(sidekickSrc.includes('createResumeController'), 'sidekick uses createResumeController');
    assert.ok(sidekickSrc.includes('handlePromptError'), 'sidekick uses handlePromptError');
    assert.ok(sidekickSrc.includes('createContinuationFilter'), 'sidekick uses createContinuationFilter');
    assert.ok(sidekickSrc.includes('resumeCtl.recoverOnStartup()'), 'sidekick recovers leftover active tasks at startup');
    assert.ok(!sidekickSrc.includes('} else if (tracker) {\n      tracker.complete();'), 'sidekick never deletes unfinished tasks on error');

    const agentsSrc = fs.readFileSync(path.join(HERE, '..', 'agents.mjs'), 'utf8');
    assert.ok(agentsSrc.includes('.checkpoint.json'));
    assert.ok(agentsSrc.includes("a.state = 'paused'"));
    assert.ok(agentsSrc.includes('async function resumePaused'));

    const agentRunSrc = fs.readFileSync(path.join(HERE, '..', 'agentrun.mjs'), 'utf8');
    assert.ok(agentRunSrc.includes("t: 'checkpoint'"));
    assert.ok(agentRunSrc.includes('isOutputTokenCutoff'));
    assert.ok(!agentRunSrc.includes('cp.tools.slice(-40)'), 'agentrun does not truncate tool history');
  }


  // 10. User Stop / Esc, interruptQuietly, and stopping a task being resumed -> cancelled & never resumed
  {
    // (a) Stop button / Esc while running -> removed from paused-tasks.json, never resumes
    const f1 = path.join(tmpDir, 'user-stop.json');
    const h1 = createPromptHarness({
      filePath: f1,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits: createLimits(),
      async *runModel({ triggerUserStop }) {
        yield { type: 'text_delta', text: 'Starting answer...' };
        triggerUserStop();
        throw new Error('AbortError: aborted');
      },
    });
    await h1.prompt('Explain quantum mechanics');
    assert.equal(h1.store.list().length, 0, 'Stop/Esc must remove task from paused-tasks.json');
    assert.equal(h1.resumeCtl.tryResume(), false, 'stopped task must never resume');

    // (b) interruptQuietly() (talking over it) -> removed from paused-tasks.json, never resumes
    const f2 = path.join(tmpDir, 'user-interrupt.json');
    const h2 = createPromptHarness({
      filePath: f2,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits: createLimits(),
      async *runModel({ triggerInterruptQuietly }) {
        yield { type: 'text_delta', text: 'Working on it...' };
        triggerInterruptQuietly();
        throw new Error('AbortError: aborted');
      },
    });
    await h2.prompt('Summarize this article');
    assert.equal(h2.store.list().length, 0, 'interruptQuietly must remove task from paused-tasks.json');
    assert.equal(h2.resumeCtl.tryResume(), false, 'interrupted task must never resume');

    // (c) Stopping a task that was being resumed -> removed from paused-tasks.json, never resumes again
    const f3 = path.join(tmpDir, 'stop-while-resuming.json');
    const pre = createTaskStore({ filePath: f3 });
    const tr = createTaskTracker(pre, { id: 'task-resuming-stop', kind: 'chat', request: 'Continue big report' });
    tr.pause({ reason: 'Rate limited', resumeAt: Date.now() - 1000, lastModel: 'Model A' });
    const h3 = createPromptHarness({
      filePath: f3,
      config: { provider: 'openrouter', model: 'openrouter/free', backups: false, hybrid: false },
      chainOrder: () => [{ provider: 'openrouter', model: 'openrouter/free', spec: 'openrouter:openrouter/free', slot: 'default' }],
      limits: createLimits(),
      async *runModel({ triggerUserStop }) {
        yield { type: 'text_delta', text: 'Resuming...' };
        triggerUserStop();
        throw new Error('AbortError: aborted');
      },
    });
    assert.equal(h3.resumeCtl.tryResume(), true);
    await h3.drain();
    assert.equal(h3.store.get('task-resuming-stop'), null, 'stopping a resuming task must delete it from disk');
    assert.equal(h3.resumeCtl.tryResume(), false, 'stopped resuming task must never resume again');
  }

  // 11. App stall abort (not user abort) & shutdown abort MUST still pause and resume
  {
    // (a) Stall abort -> pauses on disk (when no other model) and resumes later
    const f1 = path.join(tmpDir, 'stall-abort.json');
    let attempt = 0;
    const h1 = createPromptHarness({
      filePath: f1,
      config: { provider: 'openai', model: 'gpt-4o', backups: false, hybrid: false, autoFreeSwitch: false },
      chainOrder: () => [{ provider: 'openai', model: 'gpt-4o', spec: 'openai:gpt-4o', slot: 'default' }],
      limits: createLimits(),
      async *runModel({ triggerStall }) {
        attempt++;
        if (attempt === 1) {
          yield { type: 'text_delta', text: 'Partial before stall...' };
          triggerStall();
          // Even if stream ends without throwing after stall abort, prompt() must treat it as stalled, not complete!
          return;
        }
        yield { type: 'text_delta', text: 'Recovered after stall.' };
        yield { type: 'turn_end', stopReason: 'end_turn' };
      },
    });
    await h1.prompt('Run slow query');
    const paused = h1.store.listPaused('chat');
    assert.equal(paused.length, 1, 'app stall abort must pause task on disk, not delete it');
    assert.equal(paused[0].partialReply, 'Partial before stall...');

    // (b) App shutdown abort (aborted: true, userAborted: false, stalled: false) -> pauses on disk
    const f2 = path.join(tmpDir, 'shutdown-abort.json');
    const s2 = createTaskStore({ filePath: f2 });
    const tr2 = createTaskTracker(s2, { id: 'task-shutdown', kind: 'chat', request: 'Keep going after restart' });
    const out = handlePromptError({
      err: new Error('AbortError'),
      tracker: tr2,
      lastReply: 'Before close',
      stalled: false,
      aborted: true,
      userAborted: false,
      config: { provider: 'openai', model: 'gpt-4o', backups: false, hybrid: false },
      limits: createLimits(),
      chainOrder: () => [{ provider: 'openai', model: 'gpt-4o', spec: 'openai:gpt-4o', slot: 'default' }],
    });
    assert.equal(out.action, 'pause', 'non-user shutdown abort must pause instead of cancel');
    assert.equal(s2.get('task-shutdown')?.status, 'paused');
  }

  // 12. Background agents: stopping a running, paused, or resuming agent cancels it and removes .checkpoint.json
  {
    const agentRoot = path.join(tmpDir, 'agents-stop-test');
    const children = [];
    const fakeFork = () => {
      const child = new EventEmitter();
      child.connected = true;
      child.sent = [];
      child.send = (m) => { child.sent.push(m); };
      child.kill = () => {
        setImmediate(() => child.emit('close', null, 'SIGTERM'));
      };
      children.push(child);
      return child;
    };
    const ag = createAgents({
      fork: fakeFork,
      ui: () => {},
      root: agentRoot,
      userName: 'Alex',
      runner: path.join(HERE, '..', 'agentrun.mjs'),
      safety: { checkRead: () => ({ level: 'allow' }), checkWrite: () => ({ level: 'allow' }), checkOpen: () => ({ level: 'allow' }), checkLink: () => ({ level: 'allow' }) },
      log: () => {},
      config: {
        model: async () => ({ provider: 'openrouter', model: 'openrouter/free', route: 'api', budget: 100_000 }),
        switchModel: async () => ({ model: null, reason: 'All models limited', resumeAt: Date.now() + 60_000 }),
        creds: async () => ({ accessToken: 'fake' }),
        allowActions: () => true,
        skipAllow: () => false,
        readOnly: () => [],
      },
    });
    await ag.loaded;

    // (a) Running agent stopped by user -> checkpoint removed, never resumes
    const a1 = await ag.start({ type: 'researcher', title: 'Stop running', brief: 'Do research' });
    const c1 = children.at(-1);
    c1.emit('message', { t: 'checkpoint', checkpoint: { request: 'Do research', tools: [], partialReply: 'wip' } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ag.stop(a1.id), true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ag.get(a1.id).state, 'stopped');
    assert.equal(fs.existsSync(path.join(ag.get(a1.id).dir, '.checkpoint.json')), false, 'stopping running agent deletes .checkpoint.json');
    assert.equal(await ag.resumePaused(), 0, 'stopped running agent must never resume');

    // (b) Paused agent cancelled by user -> checkpoint removed, never resumes
    const a2 = await ag.start({ type: 'researcher', title: 'Cancel paused', brief: 'Do more research' });
    const c2 = children.at(-1);
    c2.emit('message', { t: 'checkpoint', checkpoint: { request: 'Do more research', tools: [], partialReply: 'half' } });
    c2.emit('message', { t: 'end', ok: false, error: '429 rate limit', limit: { kind: 'limit', until: Date.now() + 60_000 }, checkpoint: { request: 'Do more research', tools: [], partialReply: 'half' } });
    c2.emit('close', 0, null);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ag.get(a2.id).state, 'paused');
    assert.equal(fs.existsSync(path.join(ag.get(a2.id).dir, '.checkpoint.json')), true);
    assert.equal(ag.stop(a2.id, { state: 'stopped', reason: 'Cancelled by you' }), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ag.get(a2.id).state, 'stopped');
    assert.equal(ag.get(a2.id).resumeAt, null);
    assert.equal(fs.existsSync(path.join(ag.get(a2.id).dir, '.checkpoint.json')), false, 'cancelling paused agent deletes .checkpoint.json');
    assert.equal(await ag.resumePaused(), 0, 'cancelled paused agent must never resume');

    // (c) Resuming agent stopped by user mid-resume -> checkpoint removed, never resumes again
    const a3 = await ag.start({ type: 'researcher', title: 'Stop resuming', brief: 'Resumed job' });
    const c3 = children.at(-1);
    c3.emit('message', { t: 'end', ok: false, error: '429 rate limit', limit: { kind: 'limit', until: Date.now() + 60_000 }, checkpoint: { request: 'Resumed job', tools: [], partialReply: 'part 1' } });
    c3.emit('close', 0, null);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ag.get(a3.id).state, 'paused');
    assert.equal(await ag.resumePaused(a3.id), 1);
    assert.equal(ag.get(a3.id).state, 'working');
    assert.equal(ag.stop(a3.id), true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ag.get(a3.id).state, 'stopped');
    assert.equal(ag.get(a3.id).resumeAt, null);
    assert.equal(fs.existsSync(path.join(ag.get(a3.id).dir, '.checkpoint.json')), false, 'stopping resuming agent deletes .checkpoint.json');
    assert.equal(await ag.resumePaused(), 0, 'stopped resuming agent must never resume');
    ag.stopAll();
  }

  // Sidekick wiring check for userAborted vs stall abort
  {
    const sidekickSrc = fs.readFileSync(path.join(HERE, '..', 'sidekick.mjs'), 'utf8');
    assert.ok(sidekickSrc.includes('let userAborted = false;'));
    assert.ok(sidekickSrc.includes('cancelQueuedResume()'));
    assert.ok(sidekickSrc.includes("if (stalled && !userAborted) throw new Error('Model stalled');"));
    assert.ok(sidekickSrc.includes('userAborted,'));
  }

  console.log('taskresume tests: passed');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
