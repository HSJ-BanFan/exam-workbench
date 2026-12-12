import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// The workflow serializes publishers for this repository/ref. Recheck the remote tip
// immediately before every mutation, because Actions does not promise FIFO scheduling.
export function publishMainLatest({ repository, commit, asset, runGh = gh }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[a-f0-9]{40}$/.test(commit ?? '')) {
    throw new Error('A valid explicit repository and full main commit are required.');
  }
  if (!asset) throw new Error('A build asset is required.');
  const isCurrent = () => runGh(['api', `repos/${repository}/git/ref/heads/main`, '--jq', '.object.sha']).trim() === commit;
  const stale = () => ({ published: false, reason: 'main advanced; stale build refused' });
  if (!isCurrent()) return stale();
  try {
    runGh(['release', 'view', 'main-latest', '--repo', repository]);
  } catch (error) {
    if (!/HTTP 404|release not found/i.test(String(error.stderr ?? error.message))) throw error;
    if (!isCurrent()) return stale();
    runGh(['release', 'create', 'main-latest', '--repo', repository, '--prerelease', '--title', '开发版（main 最新构建）', '--notes', 'main 分支每次合并后自动构建；资产随最新提交更新。正式版本见 v* 标签的 Release。']);
  }
  if (!isCurrent()) return stale();
  runGh(['release', 'upload', 'main-latest', asset, '--repo', repository, '--clobber']);
  return { published: true, commit };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error('main-latest publishing is restricted to a push to main.');
  }
  console.log(JSON.stringify(publishMainLatest({ repository: process.env.GITHUB_REPOSITORY, commit: process.env.GITHUB_SHA, asset: 'dist/exam-workbench-main-win32-x64.zip' })));
}
