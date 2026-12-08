/** Remove Electron transport wrappers while retaining the operation's diagnostic. */
export function uiErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^(?:Error:\s*)?Error invoking remote method ['"][^'"\r\n]+['"]:\s*(?:Error:\s*)?/, '').trim();
}

/** Pasted diagnostics are context, not a useful title for a new change Step. */
export function agentStepTitle(prompt: string, fallback: string): string {
  const lines = prompt.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (/^(?:Error:\s*)?Error invoking remote method ['"]/.test(lines[0] ?? '')) return fallback;
  return (lines[0] ?? fallback).slice(0, 120);
}
