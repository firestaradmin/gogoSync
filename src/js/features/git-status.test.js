import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAddGitProjectArgs,
  buildAddRemoteAction,
  createChangesStatusController,
  gitChangesCommitState,
  gitNeedsAction,
  gitOutcome,
} from './git-status.js';

test('clone and add-remote payload builders preserve exact remote URL bytes', () => {
  for (const url of [
    'C:\\fixture\\repo.git ',
    ' repo.git',
    'repo.git\u00a0',
    'review-host:team/repo.git',
    'review-host:team/repo.git ',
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

test('changes view controller updates commit-and-sync permissions and confirmation text across invalidate and recover without losing commit message', () => {
  const validStatus = {
    phase: 'dirty',
    branch: 'topic',
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    target: { remote: 'origin', branch: 'release' },
    targetIdentity: {
      fetchUrl: 'https://example.invalid/repo.git',
      fingerprint: '1'.repeat(64),
    },
    remoteError: null,
  };
  const brokenStatus = {
    ...validStatus,
    targetIdentity: null,
    remoteError: 'Git 地址必须恰有一条可安全解释的记录',
  };
  const recoveredStatus = {
    ...validStatus,
    targetIdentity: {
      fetchUrl: 'https://example.invalid/recovered.git',
      fingerprint: '2'.repeat(64),
    },
    remoteError: null,
  };

  let buttonState = null;
  let noticeText = '';
  const controller = createChangesStatusController({
    initialStatus: validStatus,
    stagedCount: 2,
    onButtons(state) { buttonState = state; },
    onNotice(text) { noticeText = text; },
    onModalUpdate(modal, state) {
      modal.scopeEl.textContent = modal.sync ? state.commitSyncScope : state.commitScope;
      modal.saveEl.disabled = modal.sync ? state.commitSyncDisabled : state.commitDisabled;
      if (modal.sync && state.targetBlocked && state.notice) {
        modal.statusEl.textContent = state.notice;
        modal.showingNotice = true;
      } else if (modal.showingNotice) {
        modal.statusEl.textContent = '';
        modal.showingNotice = false;
      }
    },
  });

  // Initial valid state: both buttons enabled, no notice.
  controller.apply(validStatus);
  assert.equal(buttonState.commitDisabled, false);
  assert.equal(buttonState.commitSyncDisabled, false);
  assert.equal(noticeText, '');

  // Open commit-and-sync modal and start typing a commit message.
  const modal = {
    sync: true,
    scopeEl: { textContent: '' },
    statusEl: { textContent: '' },
    saveEl: { disabled: false },
    messageEl: { value: 'draft commit message' },
    isConnected: () => true,
    showingNotice: false,
  };
  const opened = controller.openModal(modal);
  assert.equal(opened.targetIdentity.fetchUrl, 'https://example.invalid/repo.git');
  assert.equal(modal.saveEl.disabled, false);
  assert.match(modal.scopeEl.textContent, /origin\/release · https:\/\/example\.invalid\/repo\.git/);

  // Direction 1: background refresh observes target identity failure.
  controller.apply(brokenStatus);
  assert.equal(buttonState.commitDisabled, false);
  assert.equal(buttonState.commitSyncDisabled, true);
  assert.equal(noticeText, brokenStatus.remoteError);
  assert.equal(modal.saveEl.disabled, true);
  assert.match(modal.scopeEl.textContent, /未设置地址/);
  assert.equal(modal.statusEl.textContent, brokenStatus.remoteError);
  assert.equal(modal.messageEl.value, 'draft commit message');

  // Direction 2: background refresh observes target identity recovery in the same view.
  controller.apply(recoveredStatus);
  assert.equal(buttonState.commitDisabled, false);
  assert.equal(buttonState.commitSyncDisabled, false);
  assert.equal(noticeText, '');
  assert.equal(modal.saveEl.disabled, false);
  assert.match(modal.scopeEl.textContent, /origin\/release · https:\/\/example\.invalid\/recovered\.git/);
  assert.equal(modal.statusEl.textContent, '');
  assert.equal(modal.messageEl.value, 'draft commit message');

  // Reopening the modal after background recovery receives the latest recovered status.
  controller.closeModal(modal);
  const reopened = controller.openModal(modal);
  assert.equal(reopened.targetIdentity.fetchUrl, 'https://example.invalid/recovered.git');
  assert.equal(gitChangesCommitState(reopened, 2).commitSyncDisabled, false);
});
