import type { Writable } from 'node:stream';

/** Prevents a detached stderr pipe from turning an already-reported IPC error into a process crash. */
export function guardBrokenStderr(stream: Writable): void {
  stream.on('error', error => {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return;
    throw error;
  });
}
