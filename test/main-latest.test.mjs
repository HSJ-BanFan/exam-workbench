import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { publishMainLatest } from '../scripts/publish-main-latest.mjs';
test('review: main-latest jobs serialize without cancelling an active publisher', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/build.yml', import.meta.url), 'utf8');
  const publish = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.match(publish, /concurrency:\s*\n\s+group:.*github\.repository.*github\.ref/);
  assert.match(publish, /cancel-in-progress: false/);
  assert.match(publish, /node scripts\/publish-main-latest\.mjs/);
});

const old = '1'.repeat(40), latest = '2'.repeat(40);
function publisher(tips, missing = false) {
  const calls = [];
  const runGh = args => {
    calls.push(args);
    if (args[0] === 'api') return tips.length > 1 ? tips.shift() : tips[0];
    if (args[1] === 'view' && missing) throw Object.assign(new Error('HTTP 404'), { stderr: 'HTTP 404' });
    return '';
  };
  const run = commit => publishMainLatest({ repository: 'synthetic/repo', commit, asset: 'synthetic.zip', runGh });
  return { calls, run };
}
test('review: an older queued publisher cannot replace an already-published newer build', () => {
  const p = publisher([latest]);
  assert.equal(p.run(latest).published, true);
  assert.equal(p.run(old).published, false);
  assert.equal(p.calls.filter(a => a[1] === 'upload').length, 1);
});
test('review: main advancing during release lookup prevents stale upload', () => {
  const p = publisher([old, latest]);
  assert.equal(p.run(old).published, false);
  assert.equal(p.calls.filter(a => a[1] === 'upload').length, 0);
});
test('review: main advancing before creation prevents any stale mutation', () => {
  const p = publisher([old, latest], true);
  assert.equal(p.run(old).published, false);
  assert.equal(p.calls.filter(a => ['create', 'upload'].includes(a[1])).length, 0);
});
test('review: a current build creates the missing release and uploads with explicit repository', () => {
  const p = publisher([latest], true);
  assert.equal(p.run(latest).published, true);
  for (const call of p.calls.filter(a => ['create', 'upload'].includes(a[1]))) assert.deepEqual(call.slice(call.indexOf('--repo'), call.indexOf('--repo') + 2), ['--repo', 'synthetic/repo']);
});
test('review: authorization or lookup errors stop without creating a release', () => {
  assert.throws(() => publishMainLatest({ repository: 'synthetic/repo', commit: latest, asset: 'synthetic.zip', runGh: args => { if (args[0] === 'api') return latest; throw new Error('HTTP 403'); } }), /403/);
});
