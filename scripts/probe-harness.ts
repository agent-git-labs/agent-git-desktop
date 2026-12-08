import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { CodexHarness } from '../src/main/harness';
import { runCommand } from '../src/main/process';
const directory = await mkdtemp(join(tmpdir(), 'agent-git-harness-'));
await runCommand('git', ['init', directory]);
const events: string[] = [];
const harness = new CodexHarness(event => {
  events.push(event.type);
  if (event.type === 'activity') console.log(event.text.slice(0, 300));
  if (event.type === 'approval') void harness.approve(event.request.id, '拒绝');
});
const deadline = setTimeout(() => { console.error('Harness smoke deadline reached.'); harness.dispose(); process.exitCode = 1; }, 120000);
try {
  const result = await harness.run(directory, 'This is an isolated integration-test directory created for this task. Create exactly one file named hello.txt containing exactly "Hello from Agent Git.\\n". Do not run network commands, git mutations, or inspect any files outside this directory. Reply briefly after creating it.');
  assert.equal(result.outcome, 'completed', result.error);
  assert.equal(await readFile(join(directory, 'hello.txt'), 'utf8'), 'Hello from Agent Git.\n');
  assert.ok(events.includes('message'));
  console.log(JSON.stringify({ ok: true, directory, streamed: events.includes('delta'), completed: true, fileEdit: true }));
} finally { clearTimeout(deadline); harness.dispose(); }
