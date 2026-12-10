import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAddGitProjectArgs,
  buildAddRemoteAction,
  canSaveGitProjectEdit,
  createChangesStatusController,
  gitChangesCommitState,
  gitNeedsAction,
  gitOutcome,
  resolveEditCandidateIdentity,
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

test('edit candidate identity resolves selected remote or upstream snapshot', () => {
  const remoteId = { fetchUrl: 'https://example.invalid/custom.git', fingerprint: 'a'.repeat(64) };
  const upstreamId = { fetchUrl: 'https://example.invalid/upstream.git', fingerprint: 'b'.repeat(64) };
  const overview = {
    branch: 'topic',
    remotes: [
      { name: 'origin', url: upstreamId.fetchUrl, identity: upstreamId },
      { name: 'backup', url: remoteId.fetchUrl, identity: remoteId },
      { name: 'ambiguous', url: '[无法安全显示的 Git 地址]', identity: null },
    ],
    upstream: { target: { remote: 'origin', branch: 'release' }, identity: upstreamId, error: null },
  };
  assert.deepEqual(resolveEditCandidateIdentity(overview, 'custom', 'backup'), remoteId);
  assert.equal(resolveEditCandidateIdentity(overview, 'custom', 'ambiguous'), null);
  assert.deepEqual(resolveEditCandidateIdentity(overview, 'upstream', ''), upstreamId);
  assert.equal(resolveEditCandidateIdentity({ ...overview, branch: '' }, 'upstream', ''), null);
});

test('changes view controller keeps open commit modal scope, enabled state, and expected snapshot strictly aligned across drift and same-target recovery', () => {
  const validStatusA = {
    phase: 'dirty',
    branch: 'topic',
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    target: { remote: 'origin', branch: 'release' },
    targetIdentity: {
      fetchUrl: 'https://example.invalid/repo-a.git',
      fingerprint: '1'.repeat(64),
    },
    remoteError: null,
  };
  const brokenStatus = {
    ...validStatusA,
    targetIdentity: null,
    remoteError: 'Git 地址必须恰有一条可安全解释的记录',
  };
  const differentStatusB = {
    ...validStatusA,
    targetIdentity: {
      fetchUrl: 'https://example.invalid/repo-b.git',
      fingerprint: '2'.repeat(64),
    },
    remoteError: null,
  };

  let buttonState = null;
  let noticeText = '';
  let lastModalState = null;
  const controller = createChangesStatusController({
    initialStatus: validStatusA,
    stagedCount: 2,
    onButtons(state) { buttonState = state; },
    onNotice(text) { noticeText = text; },
    onModalUpdate(modal, modalState) {
      lastModalState = modalState;
      modal.scopeEl.textContent = modalState.scopeText;
      modal.saveEl.disabled = modalState.saveDisabled;
      if (modalState.noticeText) {
        modal.statusEl.textContent = modalState.noticeText;
        modal.showingNotice = true;
      } else if (modal.showingNotice) {
        modal.statusEl.textContent = '';
        modal.showingNotice = false;
      }
    },
  });

  // Initial valid state A: both buttons enabled, no notice.
  controller.apply(validStatusA);
  assert.equal(buttonState.commitDisabled, false);
  assert.equal(buttonState.commitSyncDisabled, false);
  assert.equal(noticeText, '');

  // Open commit-and-sync modal for target A and start typing a commit message.
  const modal = {
    sync: true,
    scopeEl: { textContent: '' },
    statusEl: { textContent: '' },
    saveEl: { disabled: false },
    messageEl: { value: 'draft commit message' },
    isConnected: () => true,
    showingNotice: false,
  };
  controller.openModal(modal);
  assert.equal(modal.saveEl.disabled, false);
  assert.match(modal.scopeEl.textContent, /origin\/release · https:\/\/example\.invalid\/repo-a\.git/);
  assert.equal(
    controller.getModalSubmission(modal)?.expected.targetIdentity.fingerprint,
    validStatusA.targetIdentity.fingerprint,
  );

  // Direction 1: background refresh observes target identity failure.
  controller.apply(brokenStatus);
  assert.equal(buttonState.commitDisabled, false);
  assert.equal(buttonState.commitSyncDisabled, true);
  assert.equal(noticeText, brokenStatus.remoteError);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(controller.getModalSubmission(modal), null);
  assert.equal(modal.messageEl.value, 'draft commit message');

  // Drift case: background refresh recovers to a DIFFERENT target B while the A modal is still open.
  // The page toolbar re-enables for reopening, but the open modal MUST stay disabled and refuse
  // to send stale snapshot A while keeping the user's draft commit message intact.
  controller.apply(differentStatusB);
  assert.equal(buttonState.commitSyncDisabled, false);
  assert.equal(noticeText, '');
  assert.equal(lastModalState.drifted, true);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(controller.getModalSubmission(modal), null);
  assert.match(modal.scopeEl.textContent, /repo-a\.git/);
  assert.match(modal.statusEl.textContent, /repo-b\.git/);
  assert.equal(modal.messageEl.value, 'draft commit message');

  // Reopening the modal binds target B cleanly.
  controller.closeModal(modal);
  controller.openModal(modal);
  assert.equal(lastModalState.drifted, false);
  assert.equal(modal.saveEl.disabled, false);
  assert.match(modal.scopeEl.textContent, /origin\/release · https:\/\/example\.invalid\/repo-b\.git/);
  assert.equal(
    controller.getModalSubmission(modal)?.expected.targetIdentity.fingerprint,
    differentStatusB.targetIdentity.fingerprint,
  );

  // Direction 2 (same-target recovery): target B fails, then recovers to the SAME identity B.
  controller.apply(brokenStatus);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(controller.getModalSubmission(modal), null);
  assert.equal(modal.messageEl.value, 'draft commit message');

  controller.apply(differentStatusB);
  assert.equal(lastModalState.drifted, false);
  assert.equal(modal.saveEl.disabled, false);
  assert.match(modal.scopeEl.textContent, /origin\/release · https:\/\/example\.invalid\/repo-b\.git/);
  assert.equal(modal.statusEl.textContent, '');
  assert.equal(modal.messageEl.value, 'draft commit message');
  const submission = controller.getModalSubmission(modal);
  assert.equal(submission?.expected.targetIdentity.fetchUrl, 'https://example.invalid/repo-b.git');
  assert.equal(submission?.expected.targetIdentity.fingerprint, differentStatusB.targetIdentity.fingerprint);
  assert.equal(gitChangesCommitState(differentStatusB, 2).commitSyncDisabled, false);
});

test('failed commit redraw keeps detached/drifted modal disabled, blocks stale snapshot, and preserves typed draft', () => {
  const statusA = {
    phase: 'dirty',
    branch: 'topic',
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    target: { remote: 'origin', branch: 'release' },
    targetIdentity: {
      fetchUrl: 'https://example.invalid/repo-a.git',
      fingerprint: '1'.repeat(64),
    },
    remoteError: null,
  };
  const statusB = {
    ...statusA,
    target: { remote: 'origin', branch: 'other' },
    targetIdentity: {
      fetchUrl: 'https://example.invalid/repo-b.git',
      fingerprint: '2'.repeat(64),
    },
  };
  const onModalUpdate = (modal, modalState) => {
    modal.scopeEl.textContent = modalState.scopeText;
    modal.saveEl.disabled = modalState.saveDisabled;
    if (modalState.noticeText) modal.statusEl.textContent = modalState.noticeText;
  };
  const c1 = createChangesStatusController({
    initialStatus: statusA,
    stagedCount: 1,
    index: 'idx-1',
    onModalUpdate,
  });
  const modal = {
    sync: true,
    scopeEl: { textContent: '' },
    statusEl: { textContent: '' },
    saveEl: { disabled: false },
    messageEl: { value: 'user draft to keep' },
    isConnected: () => true,
  };
  c1.openModal(modal);
  assert.equal(c1.getModalSubmission(modal)?.expectedIndex, 'idx-1');

  // Commit fails -> refresh(true) disposes c1 before form finally runs.
  c1.dispose();
  assert.equal(c1.getModalSubmission(modal), null);
  // Simulate form catch setting backend error, then finally resetting save.disabled=false and calling refreshModal.
  modal.statusEl.textContent = '当前分支或同步目标已改变，请重新核对改动。';
  modal.saveEl.disabled = false;
  assert.equal(c1.refreshModal(modal, { preserveStatus: true }), false);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(modal.statusEl.textContent, '当前分支或同步目标已改变，请重新核对改动。');
  assert.equal(modal.messageEl.value, 'user draft to keep');

  // New controller c2 loads drifted statusB and adopts the still-open modal.
  const c2 = createChangesStatusController({
    initialStatus: statusB,
    stagedCount: 1,
    index: 'idx-1',
    onModalUpdate,
  });
  c2.adoptModal(modal);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(c2.getModalSubmission(modal), null);
  modal.saveEl.disabled = false;
  assert.equal(c2.refreshModal(modal, { preserveStatus: true }), false);
  assert.equal(modal.saveEl.disabled, true);
  assert.equal(modal.messageEl.value, 'user draft to keep');

  // If a redraw reloads the exact same statusA + index (no drift), retry stays allowed with matching snapshot.
  const c3 = createChangesStatusController({
    initialStatus: statusA,
    stagedCount: 1,
    index: 'idx-1',
    onModalUpdate,
  });
  c3.adoptModal(modal);
  assert.equal(modal.saveEl.disabled, false);
  assert.equal(c3.getModalSubmission(modal)?.expected.targetIdentity.fingerprint, statusA.targetIdentity.fingerprint);
  assert.equal(modal.messageEl.value, 'user draft to keep');
});

test('edit form allows disabling autoSync while keeping an existing unverifiable explicit target', () => {
  const overview = {
    branch: 'topic',
    settings: {
      targets: { topic: { remote: 'backup', branch: 'release' } },
      invalidTargets: [],
      autoSync: true,
      scheduledBranch: 'topic',
    },
    remotes: [
      { name: 'backup', url: '[无法安全显示的 Git 地址]', identity: null },
    ],
    upstream: null,
  };
  const baseEdit = {
    name: 'Repo',
    branch: 'topic',
    target: { remote: 'backup', branch: 'release' },
    expectedIdentity: null,
    scheduledBranch: 'topic',
  };
  assert.equal(canSaveGitProjectEdit(overview, { ...baseEdit, autoSync: true }), false);
  assert.equal(canSaveGitProjectEdit(overview, { ...baseEdit, autoSync: false }), true);
  assert.equal(
    canSaveGitProjectEdit(overview, {
      ...baseEdit,
      target: { remote: 'backup', branch: 'other' },
      autoSync: false,
    }),
    false,
  );
  assert.equal(
    canSaveGitProjectEdit(overview, {
      ...baseEdit,
      expectedIdentity: { fetchUrl: 'https://example.invalid/repo.git', fingerprint: 'a'.repeat(64) },
      autoSync: true,
    }),
    true,
  );
});

test('edit form blocks re-enabling autoSync on a non-current branch while allowing routine edits when already enabled', () => {
  const validIdentity = { fetchUrl: 'https://example.invalid/repo.git', fingerprint: 'a'.repeat(64) };
  const disabledOverview = {
    branch: 'topic',
    settings: {
      targets: { stable: { remote: 'backup', branch: 'release' } },
      invalidTargets: [],
      autoSync: false,
      scheduledBranch: 'stable',
    },
    remotes: [
      { name: 'backup', url: '[无法安全显示的 Git 地址]', identity: null },
      { name: 'origin', url: validIdentity.fetchUrl, identity: validIdentity },
    ],
    upstream: null,
  };

  // Re-enabling autoSync from topic while keeping non-current stable must be blocked.
  assert.equal(
    canSaveGitProjectEdit(disabledOverview, {
      name: 'Repo',
      branch: 'topic',
      target: null,
      expectedIdentity: null,
      autoSync: true,
      scheduledBranch: 'stable',
    }),
    false,
  );

  // Choosing the currently checked-out branch topic (with verified candidate identity) is allowed.
  assert.equal(
    canSaveGitProjectEdit(disabledOverview, {
      name: 'Repo',
      branch: 'topic',
      target: { remote: 'origin', branch: 'release' },
      expectedIdentity: validIdentity,
      autoSync: true,
      scheduledBranch: 'topic',
    }),
    true,
  );

  // Checking out stable with a verified candidate identity allows re-enabling on stable.
  assert.equal(
    canSaveGitProjectEdit(
      {
        ...disabledOverview,
        branch: 'stable',
        remotes: [{ name: 'backup', url: validIdentity.fetchUrl, identity: validIdentity }],
      },
      {
        name: 'Repo',
        branch: 'stable',
        target: { remote: 'backup', branch: 'release' },
        expectedIdentity: validIdentity,
        autoSync: true,
        scheduledBranch: 'stable',
      },
    ),
    true,
  );

  // When autoSync was ALREADY enabled on stable, routine edits on topic may keep stable.
  assert.equal(
    canSaveGitProjectEdit(
      {
        ...disabledOverview,
        settings: { ...disabledOverview.settings, autoSync: true },
      },
      {
        name: 'Repo Renamed',
        branch: 'topic',
        target: null,
        expectedIdentity: null,
        autoSync: true,
        scheduledBranch: 'stable',
      },
    ),
    true,
  );
});
