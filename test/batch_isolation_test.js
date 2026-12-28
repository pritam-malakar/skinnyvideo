/* 3.3.2 — REAL queue-runner + pipeline + flatten, real clips (libx265, no
   VideoToolbox needed).

   RENAME     one file's final rename fails: that file fails alone, the others are
              finished and counted, no lost drive is reported, and its whole
              temp file stays put — also when a later batch shares the run folder.
   FAILED-SRC a dropped "_FAILED" folder's outputs land at the run folder's top.
   DUPLICATE  the same source again, same settings, same minute → skip-exists
              (folder and file-list batches); other settings → encoded.

   FAIL-ON-OLD (3.3.1): the rename error ended the batch with processed 0 and
   destLost; outputs stayed in _FAILED/; the rerun made a second copy.
   Run: node test/batch_isolation_test.js */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'src/encoder/pipeline'));
const { runQueue } = require(path.join(ROOT, 'src/main/queue-runner'));

const PASS = [], FAIL = [];
const check = (c, l) => { (c ? PASS : FAIL).push(l); console.log((c ? 'PASS' : 'FAIL') + ': ' + l); };
if (!P.ffmpegStatus(P.getBinaries()).ok) { console.log('SKIP: bundled ffmpeg missing'); console.log('\nPASS: 0 FAIL: 0'); process.exit(0); }

const SB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-isolation-')));
const CLIP = path.join(SB, 'clip.mov');
const FAST = { vcodec: 'libx265', crf: 30, preset: 'ultrafast' };
const mk = (dir, ...names) => { fs.mkdirSync(dir, { recursive: true }); for (const n of names) fs.copyFileSync(CLIP, path.join(dir, n)); return dir; };
const tree = (d) => fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile() && !f.endsWith('compress.log')).map((f) => f.split(path.sep).slice(1).join('/')).sort();
let id = 0;
const folder = (src, dest, settings = FAST) => ({ id: ++id, kind: 'folder', src, dest, tier: 'preserve', dryRun: false, settings, fileSources: [], skipped: [] });
async function run(batches) {
  const rtm = new Map(), sent = [];
  const rt = (i) => { if (!rtm.has(i)) rtm.set(i, {}); return rtm.get(i); };
  const totals = await runQueue(batches, { send: (c, p) => sent.push([c, p]), isStopRequested: () => false, rt });
  return { totals, outcomes: sent.filter(([, p]) => p.type === 'file-done').map(([, p]) => p.outcome),
    statuses: sent.filter(([, p]) => p.result).map(([, p]) => p.status) };
}
/* Cases that need two batches in one run folder must not straddle a minute. */
const freshMinute = async () => { const s = new Date().getSeconds(); if (s > 35) await new Promise((r) => setTimeout(r, (61 - s) * 1000)); };

(async () => {
  try {
    const g = spawnSync(P.getBinaries().ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=25:d=1', '-c:v', 'libx265', '-x265-params', 'log-level=none', CLIP], { encoding: 'utf8' });
    if (g.status !== 0) throw new Error(g.stderr);
    const out = (n) => mk(path.join(SB, n));

    // ── RENAME ──
    await freshMinute();
    const realRename = fs.promises.rename;
    fs.promises.rename = async (a, b) => { if (path.basename(b) === 'b.mp4') throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' }); return realRename(a, b); };
    let r, o = out('OutR');
    try { r = await run([folder(mk(path.join(SB, 'Trip'), 'a.mov', 'b.mov', 'c.mov'), o), folder(mk(path.join(SB, 'Next'), 'd.mov'), o)]); }
    finally { fs.promises.rename = realRename; }
    check(JSON.stringify(r.outcomes) === '["ok","fail","ok","ok"]', `RENAME: only the file that couldn't be renamed fails (${r.outcomes})`);
    check(r.totals.processed === 3 && r.totals.failed === 1 && r.totals.failedUnsaved === 1 && !r.totals.destLost, `RENAME: counted, and no lost drive (${JSON.stringify(r.totals)})`);
    check(JSON.stringify(tree(o)) === '["Trip/b.tmp.mp4","a.mp4","c.mp4","d.mp4"]', `RENAME: the finished temp file is kept where it was recorded (${tree(o)})`);

    // ── FAILED-SRC ──
    o = out('OutF');
    r = await run([folder(mk(path.join(SB, 'Old', '_FAILED'), 'a.mov'), o)]);
    check(JSON.stringify(tree(o)) === '["a.mp4"]', `FAILED-SRC: output is at the top of the run folder (${tree(o)})`);

    // ── DUPLICATE ──
    await freshMinute();
    o = out('OutD');
    const card = mk(path.join(SB, 'Card'), 'a.mov');
    const files = { ...folder(null, o), kind: 'files', fileSources: [path.join(card, 'a.mov')] };
    r = await run([folder(card, o), folder(card, o), files]);
    check(JSON.stringify(r.outcomes) === '["ok","skip-exists","skip-exists"]', `DUPLICATE: reruns are skipped, folder and file-list alike (${r.outcomes})`);
    check(tree(o).length === 1, `DUPLICATE: one copy on disk (${tree(o)})`);
    r = await run([folder(card, o, { ...FAST, crf: 40 })]);
    check(r.outcomes[0] === 'ok' && tree(o).length === 2, `DUPLICATE: other settings still encode (${r.outcomes}; ${tree(o)})`);
  } catch (e) { console.error(e); FAIL.push('threw: ' + e.message); }
  fs.rmSync(SB, { recursive: true, force: true });
  console.log(`\n[batch-isolation] PASS: ${PASS.length} FAIL: ${FAIL.length}`);
  process.exit(FAIL.length ? 1 : 0);
})();
