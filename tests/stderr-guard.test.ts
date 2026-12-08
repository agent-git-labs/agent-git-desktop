import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { guardBrokenStderr } from '../src/main/stderr-guard';

test('a detached stderr pipe absorbs only EPIPE errors', () => {
  const stream = new PassThrough();
  guardBrokenStderr(stream);
  assert.doesNotThrow(() => stream.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
  assert.throws(() => stream.emit('error', new Error('unexpected stderr failure')), /unexpected stderr failure/);
});

test('a child process observes EPIPE from a real broken stderr pipe and remains alive long enough to report it', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { guardBrokenStderr } from './src/main/stderr-guard.ts';
    guardBrokenStderr(process.stderr);
    process.stderr.on('error', error => { if (error.code === 'EPIPE') { process.stdout.write('epipe-observed\\n'); setImmediate(() => { process.stdout.write('child-alive\\n'); process.exit(0); }); } });
    process.stdin.once('data', () => { process.stderr.write('broken logger pipe\\n'); setTimeout(() => process.exit(2), 500); });
  `], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for the child after stderr closed.')), 2_000);
      let output = '';
      child.stdout.setEncoding('utf8'); child.stdout.on('data', value => { output += value; if (output.includes('child-alive')) { clearTimeout(timeout); resolve(output); } });
      child.once('error', reject);
      child.stderr.destroy(); child.stdin.write('trigger');
    });
    assert.match(result, /epipe-observed/); assert.match(result, /child-alive/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});
