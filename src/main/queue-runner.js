const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { runBatch, dryRunBatch, noteMoved } = require('../encoder/pipeline');
const { flattenRunDir } = require('../encoder/flatten');
const { stageFileList } = require('../encoder/stage');

/* Release a pipeline parked on the pre-spawn pause gate. The gate (waitWhilePaused)
   parks on a bare unresolved promise — ZERO timers/polls while held, so a
   multi-hour pause idles the process — and stashes its resolver in
   state.resumeWaiters. resume/cancel/stop call this to wake it exactly once. It
   MUST be called by every path that clears paused / sets cancelled / requests
   stop, or an event-based gate never wakes. Idempotent + drains-then-clears. */
function releasePauseGate(state) {
  const waiters = state.resumeWaiters;
  if (!waiters || !waiters.length) return;
  state.resumeWaiters = [];
  for (const w of waiters) { try { w(); } catch {} }
}

/* The one graceful stop ("Stop after current file", and the stop half of
   Quit). Never SIGTERM/SIGKILL — cancel (quit-teardown.beginCancel) owns
   killing. A SIGSTOPped encoder can never reach its file boundary, so it is
   continued first (onResumed(id) lets main repaint the row); every pause gate
   is woken so a probe-window pipeline re-checks stop; then setStopFlag()
   raises the flag runQueue/runBatch read at file boundaries. */
function requestStop(runtime, { setStopFlag, onResumed }) {
  for (const [id, state] of runtime) {
    /* 3.3.1: un-pause even with no live child (paused between two attempts of
       one file) — the stop lets that file's retry/fallback run, and it must not
       run while the batch still reads "Paused". */
    if (state.paused) {
      if (state.child) { try { state.child.kill('SIGCONT'); } catch {} }
      state.paused = false;
      if (onResumed) onResumed(id);
    }
    releasePauseGate(state);
  }
  setStopFlag();
}

/* The queue runner — extracted verbatim from main.js's start-queue handler so it
   can be exercised by tests against the REAL code (not a mirror). main.js owns
   the IPC wrapper, prefs/orphan bookkeeping, queueRunning flag, and the final
   'queue-finished' send; this owns the per-batch loop + auto-advance.

   deps:
     send(channel, payload)  — emit an IPC message to the renderer
     isStopRequested()       — true once the user asked to stop after current file
     rt(batchId)             — per-batch runtime state (skips, child, cancelled, …)
     recordedPartials()      — optional; main's recorded partial paths, left out of folder scans
     onPartial(path, info)   — optional; each partial's exact path before it is written,
                               with { final, source } (source = original path)
   Returns the accumulated totals. */
async function runQueue(batches, { send, isStopRequested, rt, onPartial, recordedPartials }) {
  const totals = { processed: 0, failed: 0, failedCopied: 0, failedNoCopy: 0, failedDestLost: 0, failedChanging: 0, failedUnsaved: 0, destLost: false, skippedNonVideo: 0, reclaimed: 0, alreadyDone: 0, hdrMetaDropped: 0 };

  const unsaved = [];   // finished-but-unrenamed temp files; a later batch can share their run folder

  /* OPTION A — DRAIN THE LIVE QUEUE: `batches` is a LIVE array. main appends
     mid-run drops to this same object (via 'enqueue-batch'), so the condition
     `i < batches.length` is RE-EVALUATED each turn and absorbs them in this same
     run. Do NOT cache `batches.length` into a const — that would re-freeze the
     queue and strand mid-run drops. The loop ends only when, AT a turn boundary,
     no further batch exists (or stop was requested) — that boundary is synchronous
     between awaits, so a drop either lands before it (drained) or after the run is
     already torn down (a fresh run). Pause parks the loop inside `await runBatch`
     on the SIGSTOP'd child, so no next batch is pulled until resume. */
  for (let i = 0; i < batches.length; i++) {
    if (isStopRequested()) break;
    const batch = batches[i];
    rt(batch.id).started = true;   // from here on reorderPending leaves it in place

    /* PHANTOM FREEZE: a queued batch the operator removed mid-run is
       tombstoned via the 'remove-batch' IPC (rt(id).removed). Skip it BEFORE
       any status/staging/encode — the renderer no longer has its row, so any
       work here would be invisible (the run would look frozen). Checked only
       at the turn boundary: a batch already running is never affected. */
    if (rt(batch.id).removed) continue;

    send('batch-status', { id: batch.id, status: 'Running' });

    const isDry = !!batch.dryRun;
    const state = rt(batch.id);
    state.child = null; state.paused = false; state.cancelled = false; state.resolved = false;
    state.resumeWaiters = [];   // fresh gate per batch — no stale resolver leaks in

    const control = {
      onPartial,
      shouldStop: () => isStopRequested(),
      isCancelled: () => state.cancelled,
      isPaused: () => state.paused,
      /* DEFECT 2 — pre-spawn pause gate, EVENT-BASED. A pause landing in the
         between-files / ffprobe window has no live child to SIGSTOP, so the
         encoder would spawn straight through it. The pipeline awaits this right
         before spawning each file's encoder: if paused, park on a bare promise
         (no timer/poll — idle for hours) whose resolver is stashed in
         state.resumeWaiters. resume/cancel/stop call releasePauseGate to wake it
         exactly once; the caller then re-checks stop/cancel. Never captured →
         resolves immediately when not paused. */
      waitWhilePaused: () => new Promise((resolve) => {
        if (!state.paused || state.cancelled || isStopRequested()) return resolve();
        (state.resumeWaiters || (state.resumeWaiters = [])).push(resolve);
      }),
      onSpawn: (child) => {
        state.child = child;
        /* DEFECT 1 — drop the reference the moment this child exits (i.e. when
           runCmd resolves), so a pause landing in the next between-files window
           never SIGSTOPs an exited pid. Guarded by identity: a late exit of an
           old child must not null a newer one already spawned for the next file. */
        child.once('exit', () => { if (state.child === child) state.child = null; });
        if (state.cancelled) {
          try { child.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1200);
        }
      }
    };

    /* FIX 1 — AUTO-ADVANCE: a single batch's failure (for ANY reason) must never
       halt the queue. The whole per-batch body is wrapped: on any unexpected
       throw we fail THIS batch and the loop continues to the next. */
    try {

    /* BUG 2 (v2.1.15): AUTHORITATIVE skip filter at THIS batch's turn. rt().skips
       is kept live by the 'set-batch-skips' IPC; fall back to the payload's frozen
       skipped[] if no live update arrived. Skipped ORIGINAL paths are removed from
       fileSources before staging, and passed to runBatch as batch.skip for folder
       batches. TRUE BOUNDARY (v2.7.1): skips are honored only for batches NOT
       YET at their turn — this read happens exactly once, here; after staging,
       the running batch's list is fixed and a later skip toggle does NOT apply
       to it (the renderer no longer offers the control on a running batch's
       rows). A skip is NOT a terminal-state hazard: the skipped file is removed
       up front, so the batch simply finishes Done over its remaining files and
       the loop auto-advances exactly as a no-skip batch does. */
    const skipSet = (state.skips instanceof Set)
      ? state.skips
      : new Set(Array.isArray(batch.skipped) ? batch.skipped : []);
    const effSources = (Array.isArray(batch.fileSources) ? batch.fileSources : [])
      .filter((p) => !skipSet.has(p));
    batch.skip = [...skipSet];
    batch.recordedPartials = recordedPartials ? recordedPartials() : [];   // read at the turn, like skips

    // All files in a file-list batch skipped → nothing to do; clean Done, advance.
    if (batch.kind === 'files' && (batch.fileSources || []).length > 0 && effSources.length === 0) {
      send('batch-status', { id: batch.id, status: 'Done', result: {
        runDir: null, processed: 0, failed: 0, failedCopied: 0, failedNoCopy: 0, failedDestLost: 0,
        destLost: false, alreadyDone: 0, skippedNonVideo: 0, reclaimed: 0, totalFiles: 0
      } });
      state.resolved = true; state.child = null;
      continue;
    }

    let runSrc = batch.src;
    let tmpCleanup = null;
    let stageMap = new Map();
    let stageMissing = [];
    let stageMethods = null;
    let stageError = null;
    if (batch.kind === 'files' && effSources.length > 0) {
      try {
        const staged = await stageFileList(batch.id, effSources);
        runSrc = staged.stageDir;
        tmpCleanup = staged.tmpRoot;
        stageMap = staged.stageMap;
        stageMissing = staged.missing || [];
        stageMethods = staged.methods || null;
      } catch (e) {
        stageError = e;
      }
    }

    if (stageError) {
      const n = Math.max(1, effSources.length);
      const result = {
        runDir: null, logPath: null,
        processed: 0, failed: n, failedCopied: 0, failedNoCopy: n, failedDestLost: 0,
        destLost: false, alreadyDone: 0, skippedNonVideo: 0, reclaimed: 0, totalFiles: n,
        sourceMissing: true, error: stageError && stageError.message
      };
      totals.failed += n;
      totals.failedNoCopy += n;
      send('batch-status', { id: batch.id, status: 'Failed', result });
      state.resolved = true;
      state.child = null;
      continue;   // queue continues to the next batch — never stuck on Running
    }

    const wrappedBatch = (runSrc === batch.src) ? batch : { ...batch, src: runSrc };
    /* A partial's source is recorded as the ORIGINAL path (staged links are
       deleted after the run), so a launch check can compare against it. */
    control.onPartial = (p, info) => onPartial && onPartial(p, info && { ...info, source: stageMap.get(info.source) || info.source });

    control.originalOf = (p) => stageMap.get(p) || p;

    /* v2.8.0 LIVE SKIP — consulted by the pipeline at every file boundary,
       before it spawns that file's encoder. Re-reads rt().skips on EVERY call
       (the 'set-batch-skips' IPC replaces the Set live), so a skip — or an
       un-skip — toggled mid-run applies to any not-yet-started file of THIS
       running batch. The pipeline iterates STAGED paths for file-list batches;
       skips store ORIGINAL paths, so translate through stageMap first (folder
       batches iterate originals — passthrough). The turn-boundary pre-filter
       above still runs: files skipped before the turn are never staged at all. */
    control.isSkipped = (file) => {
      const live = (state.skips instanceof Set)
        ? state.skips
        : new Set(Array.isArray(batch.skipped) ? batch.skipped : []);
      if (live.size === 0) return false;
      const orig = stageMap.get(file) || file;
      return live.has(orig);
    };

    /* Forward progress to the renderer, translating staged temp paths back to
       original source paths so file rows resolve by exact path (BUG A). */
    const forward = (progress) => {
      let p = progress;
      if (stageMap.size && p && typeof p.file === 'string' && stageMap.has(p.file)) {
        const orig = stageMap.get(p.file);
        p = { ...p, file: orig, basename: path.basename(orig) };
      }
      send('progress', { batchId: batch.id, ...p });
    };

    let result;
    try {
      result = isDry
        ? await dryRunBatch(wrappedBatch, forward)
        : await runBatch(wrappedBatch, control, forward);
    } catch (e) {
      result = {
        runDir: null, logPath: null,
        processed: 0, failed: 0, failedCopied: 0, failedNoCopy: 0, failedDestLost: 0,
        destLost: true, alreadyDone: 0, skippedNonVideo: 0, reclaimed: 0, totalFiles: 0,
        error: e && e.message
      };
    } finally {
      if (tmpCleanup) {
        try { await fsp.rm(tmpCleanup, { recursive: true, force: true }); } catch { /* non-fatal */ }
      }
    }

    /* Per-file staging isolation (v2.1.14 BUG 2): sources that could not be staged
       fail INDIVIDUALLY. Fold them in as source-missing failures + emit a per-file
       event so each missing row resolves to "failed" by exact path. */
    if (stageMissing.length) {
      result.failed = (result.failed || 0) + stageMissing.length;
      result.failedNoCopy = (result.failedNoCopy || 0) + stageMissing.length;
      result.totalFiles = (result.totalFiles || 0) + stageMissing.length;
      result.sourceMissing = true;
      const tot = result.totalFiles || stageMissing.length;
      for (const mp of stageMissing) {
        forward({
          type: 'file-done', index: tot, total: tot,
          file: mp, basename: path.basename(mp),
          outcome: 'fail', failKind: 'source-missing', outBytes: -1,
          processed: result.processed || 0, failed: result.failed || 0,
          alreadyDone: result.alreadyDone || 0
        });
      }
    }

    /* Flatten EVERYTHING into runDir (flat canonical layout). Non-fatal. */
    if (!isDry && result && result.runDir && fs.existsSync(result.runDir)) {
      try {
        unsaved.push(...(result.unsaved || []));
        const lifted = await flattenRunDir(result.runDir, result.partials, { keep: unsaved, onMove: noteMoved });
        try {
          if (stageMethods) {
            fs.appendFileSync(
              path.join(result.runDir, 'compress.log'),
              `# Staging: hardlinked=${stageMethods.linked} symlinked=${stageMethods.symlinked}`
              + ` copied=${stageMethods.copied} — symlinked = zero-copy stage of a source the`
              + ` temp FS can't hardlink (e.g. SMB); copied>0 means a full pre-encode copy occurred\n`
            );
          }
          fs.appendFileSync(
            path.join(result.runDir, 'compress.log'),
            `# Flatten: lifted=${lifted} — canonical layout is`
            + ` <chosen output>/Compressed_<run>/<files> (flat, no subfolders)\n`
          );
        } catch {}
      } catch (e) { /* non-fatal */ }
    }

    totals.processed += result.processed || 0;
    totals.failed += result.failed || 0;
    totals.failedCopied += result.failedCopied || 0;
    totals.failedNoCopy += result.failedNoCopy || 0;
    totals.failedDestLost += result.failedDestLost || 0;
    totals.failedChanging += result.failedChanging || 0;
    totals.failedUnsaved += result.failedUnsaved || 0;
    if (result.destLost) totals.destLost = true;
    totals.skippedNonVideo += result.skippedNonVideo || 0;
    totals.reclaimed += result.reclaimed || 0;
    totals.alreadyDone += result.alreadyDone || 0;
    totals.hdrMetaDropped += result.hdrMetaDropped || 0;

    let finalStatus;
    if (state.cancelled)                                 finalStatus = 'Cancelled';
    else if (result.destLost && (result.processed || 0) === 0) finalStatus = 'Failed';
    else if (result.stopped)                             finalStatus = 'Stopped';   // files left unstarted
    else if (result.failed > 0)                          finalStatus = 'Done (with failures)';
    else                                                 finalStatus = 'Done';

    send('batch-status', { id: batch.id, status: finalStatus, result });
    state.resolved = true;

    } catch (e) {
      /* FIX 1 backstop: any unexpected error in this batch must not halt the queue. */
      if (!state.resolved) {
        send('batch-status', {
          id: batch.id, status: 'Failed',
          result: { runDir: null, processed: 0, failed: 1, failedCopied: 0, failedNoCopy: 1, failedDestLost: 0, destLost: false, reclaimed: 0, error: e && e.message }
        });
        state.resolved = true;
      }
    }

    state.child = null;
    if (isStopRequested()) break;
  }

  return totals;
}

/* 3.3.1 LIVE REORDER: the operator dragged queued batches mid-run. `ids` is
   the renderer's new order of its queued batches. Only batches the loop has
   not reached yet (rt(id).started unset) move, and only among the slots they
   already hold, so the loop's index stays valid and its next turn reads the
   new order. Ids not listed keep their relative order after the listed ones;
   unknown ids are ignored. */
function reorderPending(batches, ids, rt) {
  const slots = [];
  batches.forEach((b, i) => { if (b && !rt(b.id).started) slots.push(i); });
  const rank = new Map(ids.map((id, k) => [id, k]));
  const r = (b) => (rank.has(b.id) ? rank.get(b.id) : ids.length);
  const moved = slots.map((i) => batches[i]).sort((a, b) => r(a) - r(b));   // stable
  slots.forEach((i, k) => { batches[i] = moved[k]; });
}

module.exports = { runQueue, releasePauseGate, requestStop, reorderPending };
