/** Lets the close handshake finish already requested settings writes before renderer teardown. */
const pending = new Set<Promise<unknown>>();

export function trackSettingsWrite<T>(write: Promise<T>): Promise<T> {
  pending.add(write);
  void write.then(() => pending.delete(write), () => pending.delete(write));
  return write;
}

export async function flushSettingsWrites(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}
