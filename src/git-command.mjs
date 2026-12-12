import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const modulePath = fileURLToPath(import.meta.url);

// A small owned runner stays alive until Git and its pipes have closed. In Electron,
// use Node mode so this helper never initializes application/account state.
export function runGitCommand(args, { cwd, input, timeoutMs = 15000, maxBuffer = 64 * 1024 * 1024, env = {} } = {}) {
  // These built-in object/ref queries cannot start hooks or transports when lazy
  // fetching is disabled. Avoid launching the job supervisor for each local query.
  const local = ['--version', 'rev-parse', 'merge-base', 'rev-list', 'ls-tree', 'cat-file'].includes(args[0])
    || (args[0] === 'remote' && args[1] === 'get-url') || (args[0] === 'ls-remote' && args[1] === '--get-url');
  if (local) {
    try {
      return execFileSync('git', args, { cwd, input, timeout: timeoutMs, maxBuffer, windowsHide: true, env: { ...process.env, ...env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      if (error.code === 'ENOBUFS') { error.message = 'Git output exceeded its byte budget'; error.limitExceeded = true; }
      throw error;
    }
  }
  const payload = { args, cwd, timeoutMs, maxBuffer, env, nodePath: process.execPath, modulePath, input: input == null ? null : Buffer.from(input).toString('base64') };
  const windows = process.platform === 'win32';
  const command = windows ? 'powershell.exe' : process.execPath;
  const commandArgs = windows ? ['-NoProfile', '-NonInteractive', '-Command', fs.readFileSync(new URL('./git-command-win.ps1', import.meta.url), 'utf8')] : [modulePath, '--git-child'];
  const response = execFileSync(command, commandArgs, {
    input: JSON.stringify(payload), encoding: 'utf8', maxBuffer: Math.ceil(maxBuffer * 1.5) + 1024 * 1024,
    windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const result = JSON.parse(response);
  result.stdout = Buffer.from(result.stdout, 'base64');
  result.stderr = Buffer.from(result.stderr, 'base64');
  if (result.status !== 0) {
    const error = new Error(result.timedOut ? `Git exceeded its ${timeoutMs}ms budget` : result.limitExceeded ? 'Git output exceeded its byte budget' : result.stderr.toString('utf8') || 'Git command failed');
    Object.assign(error, result);
    throw error;
  }
  return result.stdout;
}

async function runChild(payload) {
  const child = spawn('git', payload.args, { cwd: payload.cwd, windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, ...payload.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  let bytes = 0, timedOut = false, limitExceeded = false, terminating = false;
  const terminate = () => {
    if (terminating || !child.pid) return;
    terminating = true;
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true, stdio: 'ignore' }); }
      catch { child.kill(); }
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  const collect = target => chunk => {
    bytes += chunk.length;
    if (bytes > payload.maxBuffer) { limitExceeded = true; terminate(); }
    else target.push(chunk);
  };
  child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr));
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => { timedOut = true; terminate(); }, payload.timeoutMs);
  const status = await new Promise(resolve => {
    child.once('error', error => { stderr.push(Buffer.from(error.message)); resolve(-1); });
    child.once('close', code => resolve(code ?? -1));
    child.stdin.end(payload.input == null ? undefined : Buffer.from(payload.input, 'base64'));
  });
  clearTimeout(timer);
  return { status: timedOut || limitExceeded ? -1 : status, timedOut, limitExceeded, stdout: Buffer.concat(stdout).toString('base64'), stderr: Buffer.concat(stderr).toString('base64') };
}

if (process.argv[2] === '--git-child' && process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  process.stdout.write(JSON.stringify(await runChild(JSON.parse(input))));
}
