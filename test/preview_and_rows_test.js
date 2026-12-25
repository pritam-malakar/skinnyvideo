/* 3.3.2 — REAL renderer + preload; main is stubbed.

   PREVIEW a finished dry run marks its files Previewed (never Failed) and the
           run summary keeps the estimate on screen.
   ROWS    a folder dropped together with a file inside it lists the file once.
   SCOPE   the progress card counts the current run only, a batch added mid-run
           included.

   FAIL-ON-OLD (3.3.1): "0 done · 2 failed" and no estimate; two rows for one
   file; the second run started at "File 3 of 4" with the bar half full.
   Run: ./node_modules/.bin/electron test/preview_and_rows_test.js */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PASS = [], FAIL = [];
const check = (c, l) => { (c ? PASS : FAIL).push(l); console.log((c ? 'PASS' : 'FAIL') + ': ' + l); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const V = (f) => ({ file: f, size: 1_000_000, pix_fmt: 'yuv420p' });

ipcMain.handle('app-version', async () => '3.3.2-test');
ipcMain.handle('check-engine', async () => ({ ok: true }));
ipcMain.handle('get-tier-defaults', async () => ({ regular: { vcodec: 'hevc_videotoolbox', qv: 62 }, preserve: { vcodec: 'libx265', crf: 18, preset: 'medium' } }));
ipcMain.handle('get-lifetime-drives', async () => []);
ipcMain.handle('get-history', async () => []);
ipcMain.handle('get-last-dest', async () => '/tmp');
ipcMain.handle('get-update-pref', async () => false);
ipcMain.handle('stat-path', async (_e, p) => ({ isDirectory: !/\.mov$/.test(p) }));
ipcMain.handle('scan-source', async (_e, p) => ({ videos: [V(p + '/a.mov'), V(p + '/b.mov')], ignored: 0, totalSize: 2_000_000 }));
ipcMain.handle('scan-files', async (_e, ps) => { const videos = ps.flatMap((p) => /\.mov$/.test(p) ? [V(p)] : [V(p + '/a.mov'), V(p + '/b.mov')]); return { videos, ignored: 0, totalSize: videos.length * 1_000_000 }; });
ipcMain.handle('free-space', async () => ({ free: 9e15 }));
['start-queue', 'enqueue-batch', 'save-last-src', 'add-reclaimed'].forEach((c) => ipcMain.handle(c, async () => ({ ok: true })));

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ width: 1100, height: 900, show: false,
      webPreferences: { preload: path.join(ROOT, 'src/main/preload.js'), contextIsolation: true, sandbox: true } });
    const run = (js) => win.webContents.executeJavaScript(js);
    const send = (c, p) => win.webContents.send(c, p);
    await win.loadFile(path.join(ROOT, 'src/renderer/index.html'));
    await wait(400);
    const add = (paths, dry) => run(`stagePicked(${JSON.stringify(paths)}).then(() => { setDryRun(${dry}); addCurrentToQueue(); setDryRun(false); return queue[queue.length - 1].id; })`);
    const totals = { processed: 0, failed: 0, reclaimed: 0, alreadyDone: 0, skippedNonVideo: 0 };
    const finish = async (t = totals) => { send('queue-finished', { totals: t, stopped: false }); await wait(150); };
    const start = async () => { await run(`startBtn.click(); true`); await wait(200); };

    // ── PREVIEW ──
    let id = await add(['/x/P'], true);
    await start();
    send('batch-status', { id, status: 'Running' });
    send('progress', { batchId: id, type: 'dry-summary', videos: 2, ignored: 0, estReclaim: 1_100_000, codecs: {} });
    send('batch-status', { id, status: 'Done', result: { dry: true, runDir: null, processed: 0, failed: 0, reclaimed: 0, totalFiles: 2, estReclaim: 1_100_000 } });
    await finish();
    let s = await run(`({ files: queue[0].files.map((f) => f.status), pills: [...document.querySelectorAll('.qrow .pill')].map((p) => p.textContent), sum: summaryBody.innerText.replace(/\\s+/g, ' ') })`);
    check(s.files.every((f) => f === 'previewed') && s.pills.every((p) => p === 'Previewed'), `PREVIEW: rows read Previewed (${JSON.stringify(s.pills)})`);
    check(/^2 previewed/.test(s.sum) && !/failed/.test(s.sum) && /1\.1 MB could be reclaimed from 2 videos/.test(s.sum), `PREVIEW: summary shows the estimate and no failures (${s.sum.slice(0, 120)})`);

    // ── ROWS ──
    id = await add(['/x/F', '/x/F/a.mov'], false);
    s = await run(`({ files: queue[1].files.map((f) => f.path), size: queue[1].totalSize, n: queue[1].videoCount })`);
    check(JSON.stringify(s.files) === '["/x/F/a.mov","/x/F/b.mov"]' && s.size === 2_000_000 && s.n === 2, `ROWS: one row per file (${JSON.stringify(s)})`);

    // ── SCOPE ──
    const encode = (bid, f, i) => {
      send('progress', { batchId: bid, type: 'file-start', index: i, total: 2, file: f, basename: path.basename(f) });
      send('progress', { batchId: bid, type: 'file-done', index: i, total: 2, file: f, basename: path.basename(f), outcome: 'ok', outBytes: 400_000, inBytes: 1_000_000, processed: i, reclaimed: 600_000 * i });
    };
    await start();
    send('batch-status', { id, status: 'Running' });
    encode(id, '/x/F/a.mov', 1); encode(id, '/x/F/b.mov', 2);
    send('batch-status', { id, status: 'Done', result: { runDir: '/tmp', processed: 2, failed: 0, reclaimed: 1_200_000 } });
    await finish({ ...totals, processed: 2, reclaimed: 1_200_000 });
    const id2 = await add(['/x/G'], false);
    await start();
    send('batch-status', { id: id2, status: 'Running' });
    send('progress', { batchId: id2, type: 'file-start', index: 1, total: 2, file: '/x/G/a.mov', basename: 'a.mov' });
    await wait(200);
    const card = () => run(`({ counts: progressCounts.textContent, done: statCompleted.textContent, bar: progressFill.style.width })`);
    s = await card();
    check(s.counts === 'File 1 of 2' && s.done === '0' && parseFloat(s.bar) === 0, `SCOPE: the second run starts from zero (${JSON.stringify(s)})`);
    await add(['/x/H'], false);
    await run('updateOverallProgressEta()');
    s = await card();
    check(s.counts === 'File 1 of 4', `SCOPE: a batch added mid-run counts (${JSON.stringify(s)})`);
  } catch (e) { console.error(e); FAIL.push('threw: ' + e.message); }
  console.log(`\n[preview-and-rows] PASS: ${PASS.length} FAIL: ${FAIL.length}`);
  app.exit(FAIL.length ? 1 : 0);
});
