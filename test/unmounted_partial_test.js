/* 3.3.2 — a recorded partial on a drive that isn't mounted stays recorded.
   Pure fs: a temp folder stands in for /Volumes.

   FAIL-ON-OLD (3.3.1): "not on disk" was read as "gone", so one launch with the
   drive unplugged dropped the record and the leftover was never offered again.
   Run: node test/unmounted_partial_test.js */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { stillTracked, isOnUnmountedVolume } = require('../src/encoder/orphans');

const PASS = [], FAIL = [];
const check = (c, l) => { (c ? PASS : FAIL).push(l); console.log((c ? 'PASS' : 'FAIL') + ': ' + l); };
const VOL = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-volumes-'));
const dir = path.join(VOL, 'Card', 'Compressed_2026-12-25_1000');
const p = path.join(dir, 'a.tmp.mp4');
fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(p, 'x');

check(stillTracked(p, VOL), 'mounted, on disk → tracked');
fs.renameSync(path.join(VOL, 'Card'), path.join(VOL, '..', path.basename(VOL) + '-ejected'));
check(isOnUnmountedVolume(p, VOL) && stillTracked(p, VOL), 'drive unplugged → still tracked');
fs.renameSync(path.join(VOL, '..', path.basename(VOL) + '-ejected'), path.join(VOL, 'Card'));
fs.unlinkSync(p);
check(!stillTracked(p, VOL), 'mounted, file deleted → dropped');
check(!stillTracked('/nowhere/Compressed_2026-12-25_1000/a.tmp.mp4', VOL), 'missing on the startup disk → dropped');
const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
check(!/pendingPartials[^;]*fs\.existsSync/.test(main) && !/pendingPartials = orphans\.map/.test(main), 'main never prunes records on a bare "not on disk"');

fs.rmSync(VOL, { recursive: true, force: true });
console.log(`\n[unmounted-partial] PASS: ${PASS.length} FAIL: ${FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
