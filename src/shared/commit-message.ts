/** Recognizes a whole-message JSON payload, leaving JSON examples inside prose untouched. */
export function parseCommitMessageEnvelope(message: string): Record<string, unknown> | unknown[] | undefined {
  const text = message.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  let value: unknown;
  try { value = JSON.parse(fence?.[1] ?? text); } catch { return; }
  if (value && typeof value === 'object') return value as Record<string, unknown> | unknown[];
}
