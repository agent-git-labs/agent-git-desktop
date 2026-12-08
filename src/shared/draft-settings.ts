export interface DraftSettings { commitPrompt: string; prPrompt: string }
export const MAX_DRAFT_PROMPT = 12_000;
export const DEFAULT_DRAFT_SETTINGS: Readonly<DraftSettings> = {
  commitPrompt: 'Write in formal English. Use a concise imperative subject, followed by an optional explanatory body.',
  prPrompt: 'Write the title and body in formal English. Keep the body short enough to review quickly: the problem and resulting behavior, the key changes as brief bullets, and a truthful validation section. Do not narrate every file.',
};
export const isDraftPrompt = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= MAX_DRAFT_PROMPT && !value.includes('\0');
export function loadDraftSettings(value: unknown): DraftSettings {
  const stored = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    commitPrompt: isDraftPrompt(stored.commitPrompt) ? stored.commitPrompt : DEFAULT_DRAFT_SETTINGS.commitPrompt,
    prPrompt: isDraftPrompt(stored.prPrompt) ? stored.prPrompt : DEFAULT_DRAFT_SETTINGS.prPrompt,
  };
}
export function isDraftSettingsUpdate(value: unknown): value is Partial<DraftSettings> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, prompt]) => Object.hasOwn(DEFAULT_DRAFT_SETTINGS, key) && isDraftPrompt(prompt));
}
