# Progress: Automatic Model Switching with Task Resume

## Done
- **Switching (`limits.mjs`, `sidekick.mjs`, `test/limits.test.mjs`)**:
  - Added `isOpenRouterFree`, `isOpenRouterAccountLimit`, and `canSwitchFreeModel` to set aside only the limited/busy/missing free OpenRouter model and move automatically to the next free vision+tool model (`freeOpenRouterPicks`).
  - Account-wide OpenRouter free limits (`free-models-per-day` / `free-models-per-min`) mark `openrouter` and skip straight to configured backup providers (e.g., Gemini or local).
  - Enforced retry caps (`MAX_FREE_SWITCHES = 3`, `MAX_BACKUP_SWITCHES = 2`, `MAX_CONTINUATIONS = 2`) so switching/continuations never loop.
- **Task Checkpoint & Resume (`taskresume.mjs`, `sidekick.mjs`, `panel.js`, `test/taskresume.test.mjs`)**:
  - Persists active/paused tasks atomically to disk (`paused-tasks.json`) after every step (request, conversation summary, plan, finished & unclear tool calls, partial reply) with API-key/secret redaction.
  - Builds resume handoff prompts telling the next model what is already done (never repeat finished actions) and flagging unclear interrupted tools to verify or ask before repeating.
  - Pauses tasks on disk when all models are limited, explains why + reset time, auto-resumes on limit reset, manual model switch, or app restart, and supports cancelling via Voice Hub UI or `"cancel paused task"`.
  - Handles `max_tokens` output cutoffs automatically with overlap deduplication (`dedupeContinuation`).
- **Background Agents (`agentrun.mjs`, `agents.mjs`, `sidekick.mjs`)**:
  - Tracks per-step checkpoints (`.checkpoint.json`), handles `max_tokens` continuation, switches models automatically on limits via `switchModel`, and pauses/resumes/cancels across app restarts.
- **Verification & Packaging (`v0.2.16`)**:
  - Updated `whatsnew.json` (kept newest 50 entries) and bumped version to `0.2.16`.
  - Passed `node --check` on all changed files plus `taskresume.test.mjs`, `limits.test.mjs`, `voicehub.test.mjs`, `speaker.test.mjs`, `telegram.test.mjs`, `panelpages.test.mjs`, and `whatsnew.test.mjs`.
  - Packaged into `jarvis-project2-v0.2.16-autoswitch-resume.zip`.

## Next
- Push `jarvis-project2-v0.2.16-autoswitch-resume.zip` via GitHub Desktop and run GitHub Actions **Release** (Node 24 runs the complete `npm test` suite and builds `Jarvis-windows-x64-setup.exe`).

## Post-Merge Audit & Speed Fixes (v0.2.16)
- Verified clean alignment with `silenteagles/jarvis` `origin/main` (`ade7d13`) with zero conflicting commits.
- Fixed background-agent `switchModel` passing a string instead of `{ spec, slot }` to `agentModel(...)`.
- Fixed Voice Hub **Resume** button returning false when resuming a paused background agent.
- Reduced free OpenRouter stall timeout from 120s to 45s (`FREE_STALL_MS`) and auto-switched to the next free model on stall.
- Ordered `google/gemma-4-26b-a4b-it:free` (fast MoE) ahead of `google/gemma-4-31b-it:free` for faster free fallback.

## Task Resume Hardening Fixes (v0.2.16)
1. `redactSecrets` no longer truncates arrays to 30 items (full tool history preserved; `agentrun.mjs` also keeps full tool history).
2. Startup calls `resumeCtl.recoverOnStartup()` (`store.recoverActive()`) to convert leftover `active` chat tasks to `paused` (keeping unfinished tools `unclear`) and resumes them.
3. `handlePromptError` never deletes unfinished tasks on error—pauses them for any provider limit or error, even with `backups: false` and `hybrid: false`. Tasks are removed only on completion or explicit cancel.
4. `createResumeController.tryResume` keeps the task on disk until the resumed run completes and tracks `inFlightChatIds` to prevent double-starting.
5. `createContinuationFilter` buffers the start of streamed continuations until overlap with prior text is resolved, stripping duplicates even on small token deltas.
6. `partialReply` uses `capTail` (keeping the last 6000 chars instead of the first 6000) so continuations and overlap dedupe always match the true end of long replies.
- Added failing-before-fix regression tests for all 6 bugs in `showcase/tauri/sidecar/test/taskresume.test.mjs`, exercising the real `prompt()` lifecycle harness.

## User Stop / Interrupt Cancellation & Stall Distinction (v0.2.16)
- Tracked `userAborted` separately from `stalled` and app-shutdown aborts in `sidekick.mjs` and `taskresume.mjs`.
- Stop button, Esc, and `interruptQuietly()` (talking over it / interrupting) mark `userAborted = true`, cancel any queued resume (`cancelQueuedResume()`), delete the task from `paused-tasks.json`, and prevent it from ever resuming—including tasks currently being resumed.
- App stall aborts (`stalled && !userAborted`) still throw into `handlePromptError` to auto-switch or pause on disk (never deleted); limits, provider errors, crashes, and app restarts still pause and resume.
- Verified and tightened `agents.mjs`: stopping/cancelling a running, paused, or resuming background agent skips writing `.checkpoint.json`, deletes any existing `.checkpoint.json`, clears `resumeAt`, marks `state: 'stopped'`, and never resumes it.
- Added tests for all cases in `showcase/tauri/sidecar/test/taskresume.test.mjs`.
