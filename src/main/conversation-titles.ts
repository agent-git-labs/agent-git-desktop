import type { ChatMessage, CodexThreadSummary } from '../shared/types';

/**
 * Recognizes the desktop envelope, including native summaries truncated before the user request. Current
 * turns lead with an <agent-git-remind> block; earlier turns started with a bare "Use agent_git MCP." line.
 */
export function isDesktopPrompt(text: string): boolean {
  return /^<agent-git-remind>\s*Conversation ID: [A-Za-z0-9:_.-]+/.test(text) || /^Conversation ID: [A-Za-z0-9:_.-]+\s+Use agent_git MCP\./.test(text);
}

/** Local user input is authoritative; unmatched provider envelopes are not discussion content. */
export function titleMessages(messages: ChatMessage[]): { role: 'user' | 'assistant'; text: string }[] {
  return messages.flatMap(message => {
    if (message.role !== 'user' && message.role !== 'assistant') return [];
    if (message.role === 'user' && !message.userInput && isDesktopPrompt(message.text)) return [];
    const questions = (message.snippets ?? []).map(snippet => snippet.question ?? '').filter(Boolean);
    const attachments = !message.text.trim() && !questions.length ? (message.attachments ?? []).map(attachment => attachment.name) : [];
    const text = message.role === 'user'
      ? [message.text, ...questions, ...attachments].filter(Boolean).join('\n')
      : message.text;
    return [{ role: message.role, text }];
  });
}

/** Projects titles without changing native history or an explicitly saved local title. */
export function conversationTitle(summary: Pick<CodexThreadSummary, 'title' | 'preview' | 'titleSource'>, messages: ChatMessage[], fallback: string, explicitTitle?: string): Pick<CodexThreadSummary, 'title' | 'preview' | 'titleSource'> {
  const request = titleMessages(messages).find(message => message.role === 'user' && message.text.trim())?.text.trim();
  const cachedRequest = summary.titleSource === 'request';
  const priorTitle = cachedRequest || !isDesktopPrompt(summary.title) ? summary.title : '';
  return {
    title: explicitTitle || (request ? request.replace(/[\r\n]+/g, ' ').slice(0, 120) : priorTitle || fallback),
    preview: request?.slice(0, 1000) ?? (!cachedRequest && isDesktopPrompt(summary.preview) ? '' : summary.preview),
    titleSource: explicitTitle ? 'custom' : request || cachedRequest ? 'request' : undefined,
  };
}
