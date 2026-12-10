import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAddGitProjectArgs,
  buildAddRemoteAction,
  gitNeedsAction,
  gitOutcome,
} from './git-status.js';

test('clone and add-remote payload builders preserve exact remote URL bytes', () => {
  for (const url of [
    'C:\\fixture\\repo.git ',
    ' repo.git',
    'repo.git\u00a0',
    'example.invalid:team/repo.git ',
    'git@example.invalid:team/repo.git ',
  ]) {
    const cloneArgs = buildAddGitProjectArgs({
      mode: 'clone',
      name: '  demo  ',
      directory: 'C:\\fixture',
      url,
    });
    assert.deepEqual(cloneArgs, {
      mode: 'clone',
      name: 'demo',
      directory: 'C:\\fixture',
      url,
    });

    const addRemote = buildAddRemoteAction({
      name: '  origin  ',
      url,
    });
    assert.deepEqual(addRemote, {
      kind: 'addRemote',
      name: 'origin',
      url,
    });
  }
});

test('clone and add-remote payload builders validate required fields without trimming valid URLs', () => {
  assert.throws(() => buildAddGitProjectArgs({ mode: 'clone', name: 'demo', directory: '', url: 'example.invalid:repo.git' }));
  assert.throws(() => buildAddGitProjectArgs({ mode: 'clone', name: 'demo', directory: 'C:\\fixture', url: '   ' }));
  assert.throws(() => buildAddGitProjectArgs({ mode: 'clone', name: '  ', directory: 'C:\\fixture', url: 'example.invalid:repo.git' }));
  assert.deepEqual(
    buildAddGitProjectArgs({ mode: 'import', name: ' demo ', directory: 'C:\\fixture', url: 'ignored' }),
    { mode: 'import', name: 'demo', directory: 'C:\\fixture', url: null },
  );
  assert.throws(() => buildAddRemoteAction({ name: '   ', url: 'example.invalid:repo.git' }));
  assert.throws(() => buildAddRemoteAction({ name: 'origin', url: '   ' }));
});

test('confirmTarget state requires user attention and deduplicates identical details', () => {
  const status = {
    phase: 'confirmTarget',
    message: '原显式同步目标已失效，请在编辑项目中重新确认或配置同步目标。',
    remoteError: '原显式同步目标已失效，请在编辑项目中重新确认或配置同步目标。',
  };
  assert.equal(gitNeedsAction(status), true);
  const outcome = gitOutcome(status, '', 10);
  assert.equal(outcome.label, '同步目标需确认');
  assert.equal(outcome.action, status.message);
});
