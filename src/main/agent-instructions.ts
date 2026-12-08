export const DRAFT_WRITING_INSTRUCTIONS = 'For commit messages and pull request titles and descriptions, follow the language and style specified in the writing task. In a normal conversation, read draftSettings from agent_git.settings_read when available before drafting them; otherwise default to formal English. Other GitHub publication text, code comments, and documentation must use formal English.';

export const OPTIONAL_DIFF_EXPLANATION_INSTRUCTIONS = [
  'Before your final answer, you may use agent_git MCP to explain complex or important diffs when it would help the user.',
  'Inspect the actual changes with diff_read and optionally show the relevant file with step_select. Use stepIds: [] for changes not yet saved as a Step (HEAD versus working tree, which may include earlier uncommitted Steps); use step_list to find existing Steps.',
  'In the conversation, identify the affected file and function, explain the behavior before and after the change, and why it matters.',
  'This is optional; skip trivial changes and do not wait for step_create or diff_comment_generate, which are deferred until the turn ends.',
].join(' ');
