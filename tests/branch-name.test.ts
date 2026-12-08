import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCommitId, isValidBranchName } from '../src/shared/branch-name';

test('literal branch names reject spaces, ref syntax, and revision shortcuts', () => {
  for (const name of ['feat/ssh-sign', 'main', 'feature/ui/settings']) assert.equal(isValidBranchName(name), true, name);
  for (const name of ['', 'feat/ssh sign', 'feat/ssh\tsign', '-branch', '@{-1}', '@', 'a..b', 'a.lock', 'a/.hidden', 'a//b', 'a/', 'a.', 'a:b', 'a\\b', 'a[b']) assert.equal(isValidBranchName(name), false, name);
});

test('commit IDs accept only full object names, never revision expressions', () => {
  for (const value of ['a'.repeat(40), '0123456789abcdef'.repeat(4)]) assert.equal(isCommitId(value), true, value);
  for (const value of ['', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${'a'.repeat(40)}^`, 'HEAD', '--all', `${'a'.repeat(40)}\n`]) assert.equal(isCommitId(value), false, value);
});
