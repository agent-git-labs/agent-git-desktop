import assert from 'node:assert/strict';
import test from 'node:test';
import { agentStepTitle, uiErrorMessage } from '../src/shared/error-text';

test('renderer errors remove transport wrappers without removing Git diagnostics', () => {
  assert.equal(uiErrorMessage(new Error("Error invoking remote method 'git:operation': Error: Commit workspace changes.")), 'Commit workspace changes.');
  assert.equal(uiErrorMessage("Error: Error invoking remote method 'git:operation': Error: 请先处理冲突。"), '请先处理冲突。');
  assert.equal(uiErrorMessage(new Error('fatal: Could not read from remote repository.')), 'fatal: Could not read from remote repository.');
});

test('Step titles preserve normal tasks and do not repeat pasted IPC failures', () => {
  assert.equal(agentStepTitle("Error invoking remote method 'git:operation': Error: Commit workspace changes\nPlease fix this.", 'Agent changes'), 'Agent changes');
  assert.equal(agentStepTitle('Resolve Pull conflicts\nKeep both sets of changes.', 'Agent changes'), 'Resolve Pull conflicts');
  assert.equal(agentStepTitle('', 'Agent changes'), 'Agent changes');
});
