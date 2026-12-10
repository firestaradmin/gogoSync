// Run only against a debug app built with identifier com.firestaradmin.gogosync.reviewfix.
// WEBVIEW2 remote debugging is enabled only for this isolated process. No network Git remotes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import assert from 'node:assert/strict';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gogosync-review-fixes-'));
const port = Number(process.env.GOGOSYNC_REVIEW_PORT || 19347);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function git(cwd, ...args) {
  return cp.execFileSync('git', ['-c', 'user.name=Review Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}
function commit(repo, name) {
  fs.writeFileSync(path.join(repo, name), name);
  git(repo, 'add', '--', name); git(repo, 'commit', '-m', name);
  return git(repo, 'rev-parse', 'HEAD');
}
function fixture(name) {
  const root = path.join(directory, name); fs.mkdirSync(root);
  const remote = path.join(root, 'remote.git'), local = path.join(root, 'local'), other = path.join(root, 'other');
  git(root, 'init', '--bare', '--initial-branch=release', remote);
  git(root, 'init', '--initial-branch=topic', local);
  git(local, 'config', 'user.name', 'Review Fixture'); git(local, 'config', 'user.email', 'fixture@example.invalid');
  git(local, 'config', 'core.hooksPath', '.git/hooks'); git(local, 'config', 'commit.gpgsign', 'false');
  const base = commit(local, 'base.txt');
  git(local, 'remote', 'add', 'origin', remote);
  git(local, 'push', '-u', 'origin', 'topic:release');
  git(root, 'clone', remote, other);
  return { root, remote, local, other, base };
}
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url); this.next = 0; this.pending = new Map();
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = ({ data }) => {
      const message = JSON.parse(data); const pending = this.pending.get(message.id);
      if (pending) { this.pending.delete(message.id); message.error ? pending.reject(Error(JSON.stringify(message.error))) : pending.resolve(message.result); }
    };
  }
  async send(method, params = {}) {
    await this.ready; const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 30000);
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const response = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  }
  invoke(command, args = {}) { return this.eval(`window.__TAURI__.core.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`); }
  close() { this.ws.close(); }
}
async function waitFor(fn, description, timeout = 40000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(250); }
  throw Error(`Timed out: ${description}`);
}
const app = cp.spawn(path.resolve(process.argv[2] || 'src-tauri/target/debug/gogosync.exe'), [], {
  windowsHide: true, stdio: 'ignore', env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, WEBVIEW2_USER_DATA_FOLDER: path.join(directory, 'webview') },
});
let main, tray;
let releaseHook;
try {
  const targets = await waitFor(async () => { try { const data = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return data.some(t => t.url === 'http://tauri.localhost/') && data.some(t => t.url.includes('tray-popup.html')) && data; } catch { return false; } }, 'native WebView2 targets');
  main = new CDP(targets.find(t => t.url === 'http://tauri.localhost/').webSocketDebuggerUrl);
  tray = new CDP(targets.find(t => t.url.includes('tray-popup')).webSocketDebuggerUrl);
  await waitFor(() => main.eval('Boolean(window.__TAURI__?.app)'), 'Tauri API');
  assert.equal(await main.eval('window.__TAURI__.app.getIdentifier()'), 'com.firestaradmin.gogosync.reviewfix', 'Refuse to touch a non-fixture application');
  for (const previous of await main.invoke('list_git_projects')) {
    assert(previous.localPath.startsWith(path.join(os.tmpdir(), 'gogosync-review-fixes-')), 'Refuse non-fixture repositories');
    await main.invoke('manage_git_project', { id: previous.id, action: { kind: 'remove' } });
  }
  const a = fixture('blocked'), b = fixture('free'), review = fixture('review');
  const add = f => main.invoke('add_git_project', { mode: 'import', name: path.basename(f.root), directory: f.local, url: null });
  const pa = await add(a), pb = await add(b), pr = await add(review);
  fs.writeFileSync(path.join(review.local, 'reviewed.txt'), 'reviewed'); git(review.local, 'add', '.');
  // Navigate through the real app frontend, then open its actual confirmation modal.
  await main.eval(`document.querySelector('[data-route="git-projects"]')?.click()`);
  await waitFor(() => main.eval('Boolean(document.querySelector("[data-git-action=open]"))'), 'Git cards');
  await main.eval(`[...document.querySelectorAll('[data-git-action=open]')].find(el => el.textContent.includes('review')).click()`);
  await waitFor(() => main.eval('Boolean(document.querySelector("[data-view]"))'), 'repository');
  await waitFor(() => main.eval(`[...document.querySelectorAll('ui-button')].some(el=>el.textContent.trim()==='核对待提交文件')`), 'review shortcut');
  await main.eval(`[...document.querySelectorAll('ui-button')].find(el=>el.textContent.trim()==='核对待提交文件').click()`);
  await waitFor(() => main.eval(`[...document.querySelectorAll('ui-button')].some(el=>el.textContent.trim()==='提交并同步')`), 'changes');
  await main.eval(`[...document.querySelectorAll('ui-button')].find(el=>el.textContent.trim()==='提交并同步').click()`);
  const scope = await waitFor(() => main.eval(`document.querySelector('[data-scope]')?.textContent`), 'confirmation');
  assert(scope.includes('origin/release') && scope.toLowerCase().includes(review.remote.toLowerCase()), scope);
  git(review.local, 'config', 'branch.topic.merge', 'refs/heads/other');
  await main.eval(`{const el=document.querySelector('[data-message]'); el.value='reviewed'; document.querySelector('[data-save]').click();}`);
  await waitFor(() => main.eval(`document.body.textContent.includes('同步目标已改变')`), 'confirmation rejects changed target');
  assert.equal(git(review.local, 'rev-parse', 'HEAD'), review.base);
  assert.equal(git(review.remote, 'rev-parse', 'release'), review.base);
  await main.eval(`document.querySelector('[data-cancel]').click()`);
  results.push({ test: 'real confirmation target change', passed: true, scope });

  git(review.local, 'config', 'branch.topic.merge', 'refs/heads/release');
  const fictionalUrl = 'https://fictional-user:fictional-pass@example.invalid/repo.git?token=fictional-token';
  git(review.local, 'remote', 'set-url', 'origin', fictionalUrl);
  const redacted = await main.invoke('read_git_project', { id: pr.id, request: { kind: 'changes' } });
  const redactedOverview = await main.invoke('read_git_project', { id: pr.id, request: { kind: 'overview' } });
  for (const secret of ['fictional-user', 'fictional-pass', 'fictional-token']) {
    assert(!JSON.stringify([redacted, redactedOverview]).includes(secret));
  }
  assert.equal(redacted.status.targetIdentity.fetchUrl, 'https://example.invalid/repo.git');
  results.push({ test: 'fictional credential URL stays redacted in native IPC', passed: true });
  git(review.local, 'remote', 'set-url', 'origin', review.remote);
  git(review.local, 'reset', '--hard', 'HEAD');
  const incoming = commit(review.other, 'incoming.txt'); git(review.other, 'push', 'origin', 'release');
  git(review.local, 'config', 'branch.topic.mergeOptions', '--squash');
  const pulled = await main.invoke('run_git_project_sync', { id: pr.id, mode: 'sync', expected: null });
  assert.equal(pulled.phase, 'equal'); assert.equal(git(review.local, 'rev-parse', 'HEAD'), incoming);
  assert.equal(git(review.local, 'status', '--porcelain'), '');
  results.push({ test: 'real squash-configured fast forward', passed: true, head: incoming, staged: 0 });

  const ordinaryLocal = path.join(directory, 'ordinary-local'), ordinaryRemote = path.join(directory, 'ordinary-remote');
  fs.mkdirSync(ordinaryLocal); fs.mkdirSync(ordinaryRemote);
  await main.invoke('save_sync_project', { input: { name: 'No tags', localPath: ordinaryLocal,
    endpoints: [{ name: 'Fixture', kind: 'local', address: ordinaryRemote, username: '', password: null }], intervalMinutes: 30, autoSyncEnabled: false, tags: [] } });
  await main.eval(`window.__TAURI__.event.emitTo('tray-popup','tray-popup-shown',{})`);
  await waitFor(() => tray.eval(`document.querySelector('[data-project-tags]')?.children.length === 0 && document.body.textContent.includes('No tags')`), 'ordinary untagged tray');
  for (const value of ['git', 'sync', 'git', 'sync']) {
    await tray.eval(`{const el=document.querySelector('[data-project-type]');el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change'));}`);
    assert.equal(await tray.eval(`document.querySelector('[data-project-tags]').hidden`), true);
  }
  results.push({ test: 'real tray untagged ordinary project across tab switches', passed: true });
  const screenshot = await tray.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(directory, 'tray-no-tags.png'), Buffer.from(screenshot.data, 'base64'));

  const entered = path.join(a.root, 'entered'), release = path.join(a.root, 'release'); releaseHook = release;
  const quote = p => p.replaceAll('\\', '/');
  fs.writeFileSync(path.join(a.local, '.git/hooks/pre-push'), `#!/bin/sh\ntouch '${quote(entered)}'\nwhile [ ! -f '${quote(release)}' ]; do sleep 1; done\n`);
  const blockedHead = commit(a.local, 'blocked.txt'), freeHead = commit(b.local, 'free.txt');
  await main.invoke('set_git_project_pinned', { id: pa.id, pinned: true });
  for (const project of [pa, pb]) {
    const ov = await main.invoke('read_git_project', { id: project.id, request: { kind: 'overview' } });
    await main.invoke('edit_git_project', { id: project.id, edit: {
      name: project.name, branch: 'topic', target: null, expectedIdentity: ov.upstream?.identity ?? ov.status.targetIdentity,
      autoSync: true, scheduledBranch: 'topic', syncMinutes: 1, autoRefresh: false, refreshMinutes: 1,
    } });
  }
  await main.invoke('hide_main_window');
  await waitFor(() => fs.existsSync(entered), 'first scheduler project enters blocking pre-push hook');
  await waitFor(() => git(b.remote, 'rev-parse', 'release') === freeHead, 'second project synchronizes while first hook still waiting');
  assert.equal(git(a.remote, 'rev-parse', 'release'), a.base);
  assert.equal(fs.existsSync(release), false);
  const during = await main.invoke('list_git_projects');
  assert.equal(during.find(p => p.id === pa.id).running, true);
  results.push({ test: 'real hidden-window Rust scheduler fairness', passed: true, blockedRunning: true, freeRemoteHead: freeHead });
  fs.writeFileSync(release, 'release');
  await waitFor(() => git(a.remote, 'rev-parse', 'release') === blockedHead, 'release first project');
  results.push({ test: 'blocked scheduler project finishes after hook release', passed: true, head: blockedHead });
  console.log(JSON.stringify({ directory, results }, null, 2));
} finally {
  if (releaseHook) fs.writeFileSync(releaseHook, 'release');
  main?.close(); tray?.close(); app.kill();
  fs.writeFileSync(path.join(directory, 'results.json'), JSON.stringify({ directory, results }, null, 2));
}
