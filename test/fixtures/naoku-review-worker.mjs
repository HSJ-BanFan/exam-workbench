import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const [operation, statePath] = process.argv.slice(2);
const f = JSON.parse(fs.readFileSync(statePath));
const execute = childProcess.execFileSync;
const git = args => execute('git', args, { cwd: f.vault, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true }).trim();
if (operation === 'commit-during-index') {
  if (process.env.NAOKU_REVIEW_RACE !== '1' || fs.existsSync(f.result)) process.exit(0);
  fs.writeFileSync(f.result, JSON.stringify({ pending: true }));
  fs.writeFileSync(path.join(f.vault, '20-考点', 'Synthetic', 'A.md'), '# Synthetic concurrent local content\n');
  git(['add', '--', '20-考点/Synthetic/A.md']);
  const result = childProcess.spawnSync('git', ['commit', '--no-verify', '-m', 'concurrent synthetic local commit'], { cwd: f.vault, encoding: 'utf8', timeout: 15000, windowsHide: true });
  const commit = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(f.result, JSON.stringify({ commit, updateExit: result.status, error: result.stderr }));
} else {
  if (operation === 'index-with-refresh') {
    let triggered = false;
    const refresh = () => { if (triggered) return; triggered = true; const r = childProcess.spawnSync(process.execPath, [process.argv[1], 'refresh', statePath], { encoding: 'utf8', timeout: 30000, windowsHide: true }); if (r.status !== 0) throw new Error(r.stderr); };
    const read = fs.readFileSync;
    fs.readFileSync = function (file, ...args) { const value = read.call(this, file, ...args); if (String(file) === path.join(f.vault, '20-考点', 'Synthetic', 'A.md')) refresh(); return value; };
    childProcess.execFileSync = function (bin, args, ...options) {
      const payload = args?.[1] === '--git-child' ? JSON.parse(options[0].input) : null;
      if ((bin === 'git' && args[0] === 'cat-file') || payload?.args[0] === 'cat-file') refresh();
      return execute.call(this, bin, args, ...options);
    };
    syncBuiltinESMExports();
  }
  const { importVault, buildIndex, writeIndex } = await import('../../src/naoku.mjs');
  if (['write-interleaving', 'write-new', 'crash-write'].includes(operation)) {
    let triggered = false;
    const write = fs.writeFileSync;
    fs.writeFileSync = function (file, ...args) {
      const value = write.call(this, file, ...args);
      if (!triggered && path.basename(String(file)) === '真题.json') {
        triggered = true;
        if (operation === 'crash-write') process.exit(17);
        if (operation === 'write-interleaving') {
          const r = childProcess.spawnSync(process.execPath, [process.argv[1], 'write-new', statePath], { encoding: 'utf8', timeout: 30000, windowsHide: true });
          if (r.status !== 0) throw new Error(r.stderr);
        }
      }
      return value;
    };
    const version = operation === 'write-interleaving' ? 'v1' : 'v2';
    writeIndex({ outDir: f.out, index: { 真题: [{ qid: version }], 考点: [{ 考点: version }], 材料: [{ mid: version }], counts: {}, vault: { commit: version } } });
  } else if (operation === 'interrupt-clone') {
    await importVault({ dir: f.vault, repo: f.repo, runGit: (args, options = {}) => { if (args[0] === 'sparse-checkout') process.exit(17); return execute('git', args, { cwd: options.cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } });
  } else if (operation === 'refresh') await importVault({ dir: f.vault, repo: f.repo });
  else if (operation === 'index-with-refresh') writeIndex({ outDir: f.out, index: await buildIndex({ vaultDir: f.vault }) });
}
