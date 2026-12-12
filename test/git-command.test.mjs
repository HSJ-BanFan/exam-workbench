import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { runGitCommand } from '../src/git-command.mjs';

test('Git runner returns bytes and rejects an output-budget overflow', () => {
  assert.match(runGitCommand(['--version']).toString(), /^git version/);
  assert.throws(() => runGitCommand(['--version'], { maxBuffer: 1 }), /byte budget/);
});
test('Git timeout terminates synthetic transport helpers and their children', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-tree-timeout-'));
  const helper = path.join(root, 'transport.cjs');
  fs.writeFileSync(helper, `const fs=require('node:fs'),cp=require('node:child_process');
fs.writeFileSync(process.env.SYNTHETIC_HELPER_PID,String(process.pid));
cp.spawn(process.execPath,['-e',"require('node:fs').writeFileSync(process.env.SYNTHETIC_CHILD_PID,String(process.pid));setInterval(()=>{},1000)"],{stdio:'ignore',windowsHide:true});
process.stdin.resume();setInterval(()=>{},1000);
`);
  const helperPid = path.join(root, 'helper.pid'), childPid = path.join(root, 'child.pid');
  const env = { GIT_SSH_COMMAND: `"${process.execPath.replaceAll('\\', '/')}" "${helper.replaceAll('\\', '/')}"`, GIT_SSH_VARIANT: 'ssh', GIT_ALLOW_PROTOCOL: 'ssh', GIT_TERMINAL_PROMPT: '0', SYNTHETIC_HELPER_PID: helperPid, SYNTHETIC_CHILD_PID: childPid };
  try {
    assert.throws(() => runGitCommand(['ls-remote', 'ssh://synthetic.invalid/repo'], { timeoutMs: 2000, env }), error => error.timedOut === true);
    for (const file of [helperPid, childPid]) {
      assert.ok(fs.existsSync(file), 'the synthetic process must actually start');
      const pid = Number(fs.readFileSync(file, 'utf8'));
      assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the owned helper process must no longer be alive');
    }
  } finally {
    for (const file of [helperPid, childPid]) if (fs.existsSync(file)) {
      const pid = Number(fs.readFileSync(file, 'utf8'));
      try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git early protocol failure has bounded drainage and kills orphaned transport', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-early-failure-'));
  const helper = path.join(root, 'transport.cjs'), pidFile = path.join(root, 'helper.pid');
  fs.writeFileSync(helper, `require('node:fs').writeFileSync(process.env.SYNTHETIC_HELPER_PID,String(process.pid));process.stdout.write('zzzz');process.stdin.resume();setInterval(()=>{},1000);`);
  const env = { GIT_SSH_COMMAND: `"${process.execPath.replaceAll('\\', '/')}" "${helper.replaceAll('\\', '/')}"`, GIT_SSH_VARIANT: 'ssh', GIT_ALLOW_PROTOCOL: 'ssh', GIT_TERMINAL_PROMPT: '0', SYNTHETIC_HELPER_PID: pidFile };
  const started = Date.now();
  try {
    assert.throws(() => runGitCommand(['ls-remote', 'ssh://synthetic.invalid/repo'], { timeoutMs: 1000, env }));
    assert.ok(Date.now() - started < 10000, 'startup and bounded drainage grace must not become an indefinite wait');
    assert.ok(fs.existsSync(pidFile));
    assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), /ESRCH/);
  } finally {
    if (fs.existsSync(pidFile)) { const pid=Number(fs.readFileSync(pidFile,'utf8')); try { if (process.platform==='win32') execFileSync('taskkill',['/PID',String(pid),'/T','/F'],{stdio:'ignore',windowsHide:true}); else process.kill(pid,'SIGKILL'); } catch {} }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
