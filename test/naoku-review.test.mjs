import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { importVault, buildIndex, writeIndex } from '../src/naoku.mjs';

const worker = fileURLToPath(new URL('./fixtures/naoku-review-worker.mjs', import.meta.url));
function git(args, cwd, extra = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true, ...extra }).trim();
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'naoku-review-'));
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
  const config = path.join(root, 'gitconfig');
  fs.writeFileSync(config, '[commit]\n gpgSign = false\n');
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' });
  t.after(() => { for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k]; Object.assign(process.env, saved); fs.rmSync(root, { recursive: true, force: true }); });
  const seed = path.join(root, 'seed'), remote = path.join(root, 'upstream.git'), vault = path.join(root, 'vault');
  fs.mkdirSync(seed);
  git(['init', '--bare', '--initial-branch=main', remote]);
  git(['init', '--initial-branch=main'], seed);
  git(['config', 'user.name', 'Synthetic Test'], seed); git(['config', 'user.email', 'test@example.invalid'], seed);
  fs.mkdirSync(path.join(seed, '20-考点', 'Synthetic'), { recursive: true });
  const note = version => `---\n类型: "考点"\n考点: "${version}"\n---\n# Synthetic ${version}\n`;
  const write = version => { for (const f of ['A.md', 'B.md']) fs.writeFileSync(path.join(seed, '20-考点', 'Synthetic', f), note(version)); };
  write('v1'); git(['add', '.'], seed); git(['commit', '-m', 'synthetic v1'], seed);
  const repo = pathToFileURL(remote).href;
  git(['remote', 'add', 'origin', repo], seed); git(['push', '-u', 'origin', 'main'], seed);
  const clone = () => { git(['clone', '--depth=1', '--sparse', repo, vault]); git(['sparse-checkout', 'set', '--no-cone', '/*', '!/90-图片/'], vault); };
  const advance = () => { write('v2'); git(['add', '.'], seed); git(['commit', '-m', 'synthetic v2'], seed); git(['push', 'origin', 'main'], seed); return git(['rev-parse', 'HEAD'], seed); };
  return { root, seed, remote, vault, repo, config, clone, advance };
}

test('review: configured insteadOf origins are accepted without accepting foreign origins', async t => {
  const f = fixture(t); f.clone(); f.advance();
  const alias = 'synthetic-vault:main';
  git(['config', '--global', `url.${f.repo}.insteadOf`, alias]);
  git(['remote', 'set-url', 'origin', alias], f.vault);
  const result = await importVault({ dir: f.vault, repo: alias });
  assert.equal(result.commit, git(['rev-parse', 'HEAD'], f.seed));
  await assert.rejects(importVault({ dir: f.vault, repo: 'synthetic-foreign:main' }), /origin.*不一致/);
});

test('review: unrelated growing history has a bounded deepen budget', async t => {
  const f = fixture(t); f.clone();
  const head = git(['rev-parse', 'HEAD'], f.vault), tracking = git(['rev-parse', '@{upstream}'], f.vault);
  git(['checkout', '--orphan', 'replacement'], f.seed);
  git(['add', '.'], f.seed); git(['commit', '-m', 'unrelated root'], f.seed);
  let tip = git(['rev-parse', 'HEAD'], f.seed);
  const tree = git(['rev-parse', 'HEAD^{tree}'], f.seed);
  for (let n = 0; n < 150; n++) tip = git(['commit-tree', tree, '-p', tip, '-m', `synthetic history ${n}`], f.seed);
  git(['update-ref', 'refs/heads/main', tip], f.seed); git(['push', '--force', 'origin', 'main'], f.seed);
  const deepens = [];
  const runGit = (args, options = {}) => { const deepen = args.find(a => a.startsWith('--deepen=')); if (deepen) deepens.push(Number(deepen.slice(9))); return git(args, options.cwd); };
  await assert.rejects(importVault({ dir: f.vault, repo: f.repo, runGit }), /不是快进关系|预算/);
  assert.ok(deepens.reduce((a, b) => a + b, 0) <= 64, `unbounded deepening: ${deepens}`);
  assert.equal(git(['rev-parse', 'HEAD'], f.vault), head); assert.equal(git(['rev-parse', '@{upstream}'], f.vault), tracking);
});

test('review: interrupted clone setup retries without changing a user checkout', async t => {
  const f = fixture(t);
  const state = path.join(f.root, 'state.json'); fs.writeFileSync(state, JSON.stringify(f));
  const failed = spawnSync(process.execPath, [worker, 'interrupt-clone', state], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(failed.status, 17, failed.stderr);
  const result = await importVault({ dir: f.vault, repo: f.repo });
  assert.ok(result.ok);
  git(['sparse-checkout', 'set', '--no-cone', '/*'], f.vault);
  const sparse = fs.readFileSync(path.join(f.vault, '.git', 'info', 'sparse-checkout'));
  await assert.rejects(importVault({ dir: f.vault, repo: f.repo }), /稀疏检出规则/);
  assert.deepEqual(fs.readFileSync(path.join(f.vault, '.git', 'info', 'sparse-checkout')), sparse);
});

test('review: failed sparse setup removes only its own staging directory', async t => {
  const f = fixture(t);
  const unrelated = path.join(f.root, 'unrelated'); fs.mkdirSync(unrelated); fs.writeFileSync(path.join(unrelated, 'keep.md'), 'synthetic local content');
  const runGit = (args, options = {}) => { if (args[0] === 'sparse-checkout') throw new Error('synthetic setup failure'); return git(args, options.cwd); };
  await assert.rejects(importVault({ dir: f.vault, repo: f.repo, runGit }), /synthetic setup failure/);
  assert.equal(fs.existsSync(f.vault), false);
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('.naoku-clone-')), false);
  assert.equal(fs.readFileSync(path.join(unrelated, 'keep.md'), 'utf8'), 'synthetic local content');
});
test('review: a concurrently populated clone destination is preserved', async t => {
  const f = fixture(t);
  const runGit = (args, options = {}) => { const result = git(args, options.cwd); if (args[0] === 'sparse-checkout') { fs.mkdirSync(f.vault); fs.writeFileSync(path.join(f.vault, 'keep.md'), 'synthetic concurrent content'); } return result; };
  await assert.rejects(importVault({ dir: f.vault, repo: f.repo, runGit }));
  assert.equal(fs.readFileSync(path.join(f.vault, 'keep.md'), 'utf8'), 'synthetic concurrent content');
});

test('review: an overlapping refresh cannot persist a mixed-commit index', t => {
  const f = fixture(t); f.clone();
  const old = git(['rev-parse', 'HEAD'], f.vault); const latest = f.advance();
  const state = path.join(f.root, 'state.json'); fs.writeFileSync(state, JSON.stringify({ ...f, out: path.join(f.root, 'index') }));
  const built = spawnSync(process.execPath, [worker, 'index-with-refresh', state], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.root, 'index', 'manifest.json')));
  const index = JSON.parse(fs.readFileSync(path.join(f.root, 'index', manifest.generation ?? '', '考点.json')));
  assert.deepEqual([...new Set(index.map(r => r.考点))], ['v1'], 'index must describe the captured old commit in full');
  assert.equal(manifest.vault.commit, old); assert.equal(git(['rev-parse', 'HEAD'], f.vault), latest);
});

function outputFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'naoku-publication-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'index'), state = path.join(root, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ out }));
  const index = version => ({ 真题: [{ qid: version }], 考点: [{ 考点: version }], 材料: [{ mid: version }], counts: {}, vault: { commit: version } });
  const read = () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json')));
    const dir = path.join(out, manifest.generation ?? '');
    return { commit: manifest.vault.commit, data: ['真题', '考点', '材料'].map(name => JSON.parse(fs.readFileSync(path.join(dir, name + '.json')))[0]) };
  };
  return { root, out, state, index, read };
}
test('review: overlapping index publication exposes one complete generation', t => {
  const f = outputFixture(t);
  writeIndex({ outDir: f.out, index: f.index('v1') });
  const result = spawnSync(process.execPath, [worker, 'write-interleaving', f.state], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.read(), { commit: 'v1', data: [{ qid: 'v1' }, { 考点: 'v1' }, { mid: 'v1' }] });
});
test('review: a process crash during index publication retains the previous generation', t => {
  const f = outputFixture(t);
  writeIndex({ outDir: f.out, index: f.index('v1') });
  const previous = fs.readFileSync(path.join(f.out, 'manifest.json'));
  const result = spawnSync(process.execPath, [worker, 'crash-write', f.state], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.out, 'manifest.json')), previous);
  assert.deepEqual(f.read(), { commit: 'v1', data: [{ qid: 'v1' }, { 考点: 'v1' }, { mid: 'v1' }] });
});

test('review: native Git index-update interleaving preserves a concurrent local commit', async t => {
  const f = fixture(t); f.clone(); f.advance();
  const old = git(['rev-parse', 'HEAD'], f.vault), tree = git(['rev-parse', 'HEAD^{tree}'], f.vault);
  git(['config', 'user.name', 'Synthetic Test'], f.vault); git(['config', 'user.email', 'test@example.invalid'], f.vault);
  const hooks = path.join(f.root, 'hooks'); fs.mkdirSync(hooks);
  const state = path.join(f.root, 'state.json'); const result = path.join(f.root, 'race-result.json');
  fs.writeFileSync(state, JSON.stringify({ ...f, old, tree, result }));
  const hook = path.join(hooks, 'post-index-change');
  fs.writeFileSync(hook, `#!/bin/sh\n"${process.execPath.replaceAll('\\', '/')}" "${worker.replaceAll('\\', '/')}" commit-during-index "${state.replaceAll('\\', '/')}"\n`);
  fs.chmodSync(hook, 0o755); git(['config', 'core.hooksPath', hooks], f.vault);
  const runGit = (args, options = {}) => git(args, options.cwd, { env: { ...process.env, NAOKU_REVIEW_RACE: args[0] === 'merge' ? '1' : '0' } });
  await assert.rejects(importVault({ dir: f.vault, repo: f.repo, runGit }));
  const race = JSON.parse(fs.readFileSync(result)); assert.equal(race.updateExit, 0, 'concurrent Git process must advance the branch while merge is updating its index');
  assert.equal(git(['rev-parse', 'HEAD'], f.vault), race.commit);
  assert.equal(git(['cat-file', '-p', `${race.commit}:20-考点/Synthetic/A.md`], f.vault), '# Synthetic concurrent local content');
  assert.equal(fs.readFileSync(path.join(f.vault, '20-考点', 'Synthetic', 'A.md'), 'utf8'), '# Synthetic concurrent local content\n');
  assert.equal(git(['rev-parse', ':20-考点/Synthetic/A.md'], f.vault), git(['rev-parse', 'HEAD:20-考点/Synthetic/A.md'], f.vault));
});

test('review: indexing a partial clone never fetches excluded image blobs', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.seed, '90-图片'));
  fs.writeFileSync(path.join(f.seed, '90-图片', 'Synthetic.bin'), Buffer.alloc(128 * 1024, 7));
  git(['add', '.'], f.seed); git(['commit', '-m', 'excluded synthetic binary'], f.seed); git(['push', 'origin', 'main'], f.seed);
  git(['config', 'uploadpack.allowFilter', 'true'], f.remote);
  git(['clone', '--filter=blob:none', '--sparse', f.repo, f.vault]);
  git(['sparse-checkout', 'set', '--no-cone', '/*', '!/90-图片/'], f.vault);
  const blob = git(['rev-parse', 'HEAD:90-图片/Synthetic.bin'], f.vault);
  const missing = () => git(['rev-list', '--objects', '--all', '--missing=print'], f.vault, { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  assert.ok(missing().includes('?' + blob));
  assert.equal((await buildIndex({ vaultDir: f.vault })).考点.length, 2);
  assert.ok(missing().includes('?' + blob), 'excluded binary must remain absent from local Git objects');
});
test('review: missing selected blobs fail locally without fetching or publishing', async t => {
  const f = fixture(t); git(['config', 'uploadpack.allowFilter', 'true'], f.remote);
  git(['clone', '--filter=blob:none', '--no-checkout', f.repo, f.vault]);
  const before = git(['rev-list', '--objects', '--all', '--missing=print'], f.vault);
  await assert.rejects(buildIndex({ vaultDir: f.vault }), /本地 Git 对象缺失|快照/);
  assert.equal(git(['rev-list', '--objects', '--all', '--missing=print'], f.vault), before);
});
