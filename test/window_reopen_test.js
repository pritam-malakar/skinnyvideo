/* 3.3.2 — the app outlives its window on macOS. REAL main.js + preload +
   renderer + pipeline (libx265); only the native confirm is stubbed.

   REOPEN a batch removed before the window was closed must not stop the first
          batch added in the reopened window from running.
   QUIT   red button mid-run → "Stop and quit" quits the APP, with the encoder
          gone and no partial left.

   FAIL-ON-OLD (3.3.1): ids restarted at 1 and the new batch inherited the removed
   flag, so it sat at Queued; "Stop and quit" closed only the window and left
   the close-guard switched off for every later run.
   Run: ./node_modules/.bin/electron test/window_reopen_test.js */
const { app, BrowserWindow, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FFMPEG = path.join(ROOT, 'resources/bin/ffmpeg');
const PASS = [], FAIL = [];
const check = (c, l) => { (c ? PASS : FAIL).push(l); console.log((c ? 'PASS' : 'FAIL') + ': ' + l); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-reopen-')));
app.setPath('userData', path.join(SB, 'userData'));
const OUT = path.join(SB, 'Out'); fs.mkdirSync(OUT);
const clip = (dir, size, d) => {
  fs.mkdirSync(path.join(SB, dir));
  const r = spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=25:d=${d}`, '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', path.join(SB, dir, 'clip.mov')], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
};
clip('Small', '160x120', 1); clip('Big', '1920x1080', 20);
let dialogs = 0;
dialog.showMessageBoxSync = () => { dialogs++; return 1; };   // "Stop and quit"
const outputs = () => fs.readdirSync(OUT, { recursive: true }).filter((f) => f.endsWith('.mp4'));

require(path.join(ROOT, 'src/main/main.js'));

const js = (code) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code);
const until = async (f, ms = 30000) => { for (const t = Date.now(); Date.now() - t < ms; await wait(100)) { try { if (await f()) return true; } catch {} } return false; };
const ready = () => until(() => js('typeof stagePicked === "function" && !!tierDefaultsCache'));
const add = (dir) => js(`stagePicked([${JSON.stringify(path.join(SB, dir))}]).then(() => { current.dest = ${JSON.stringify(OUT)};
  document.querySelector('input[name="tier"][value="preserve"]').checked = true; updateAddState(); addCurrentToQueue(); })`);
function finish() {
  try { fs.rmSync(SB, { recursive: true, force: true }); } catch {}
  console.log(`\n[window-reopen] PASS: ${PASS.length} FAIL: ${FAIL.length}`);
  app.exit(FAIL.length ? 1 : 0);
}

app.whenReady().then(async () => {
  try {
    await ready();
    // ── REOPEN ──
    await add('Small');
    await js(`document.querySelector('.qbatch-remove--x').click()`);
    BrowserWindow.getAllWindows()[0].close();
    await until(() => BrowserWindow.getAllWindows().length === 0);
    app.emit('activate');                 // Dock icon
    await ready();
    await add('Small');
    await js('startBtn.click()');
    await until(() => js('queue[0].status === "done"'), 15000);
    check(await js('queue[0].status') === 'done' && outputs().length === 1, `REOPEN: the new batch runs (${await js('queue[0].status')}, ${outputs()})`);

    // ── QUIT ──
    await add('Big');
    await js('startBtn.click()');
    await until(() => js('queue[1].files[0].status === "running" && queue[1].files[0].progress > 0'));
    let quit = false, encoders = null;
    const running = () => spawnSync('pgrep', ['-f', path.join(SB, 'Big')], { encoding: 'utf8' }).stdout.trim();
    const before = running();
    app.once('will-quit', (e) => { e.preventDefault(); encoders = running(); quit = true; });
    BrowserWindow.getAllWindows()[0].close();
    await until(() => quit, 10000);
    check(dialogs === 1, `QUIT: asked once (${dialogs})`);
    check(quit, 'QUIT: "Stop and quit" from the red button quits the app');
    check(before !== '' && encoders === '', `QUIT: the encoder is gone before the app is (running: "${before}", at quit: "${encoders}")`);
    check(!outputs().some((f) => /\.tmp/.test(f)), `QUIT: no partial left (${outputs()})`);
  } catch (e) { console.error(e); FAIL.push('threw: ' + e.message); }
  finish();
});
