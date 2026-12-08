import { randomUUID } from 'node:crypto';
import type { ApprovalAnswer, ApprovalRequest } from '../shared/types';
import type { ApprovalContext } from '../shared/approval-types';

export interface UserQuestionInput {
  title?: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
interface PendingQuestion {
  request: ApprovalRequest;
  resolve(value: { answers: string[] }): void;
  reject(error: Error): void;
  cleanup(): void;
}

/** Keeps desktop questions pending until a human answers or the originating call ends. */
export class UserQuestions {
  private pending: PendingQuestion[] = [];
  constructor(private changed: (request: ApprovalRequest | null, resolved?: string) => void) {}

  get current(): ApprovalRequest | null { return this.pending[0]?.request ?? null; }
  has(id: string): boolean { return this.pending.some(item => item.request.id === id); }

  ask(input: UserQuestionInput, context: ApprovalContext, signal?: AbortSignal): Promise<{ answers: string[] }> {
    const validText = (value: unknown, max: number) => typeof value === 'string' && !!value.trim() && value.length <= max && !value.includes('\0');
    if (!input || !validText(input.question, 12_000) || (input.title !== undefined && !validText(input.title, 240)) || (input.multiSelect !== undefined && typeof input.multiSelect !== 'boolean')) throw new Error('Provide a question and an optional short title.');
    const options = input.options ?? [];
    if (!Array.isArray(options) || options.length > 12 || options.some(option => !option || !validText(option.label, 240) || (option.description !== undefined && !validText(option.description, 2000))) || new Set(options.map(option => option.label)).size !== options.length) throw new Error('Provide up to 12 distinct question options.');
    if (this.pending.length >= 8) throw new Error('Too many unanswered questions. Wait for the user before asking more.');
    if (signal?.aborted) return Promise.reject(new Error('The question was cancelled.'));
    return new Promise((resolve, reject) => {
      const request: ApprovalRequest = { id: `ask-user:${randomUUID()}`, kind: 'question', title: input.title ?? 'Question', detail: input.question, choices: options.map(option => option.label), questionOptions: structuredClone(options), multiSelect: input.multiSelect === true, context: { ...context } };
      const cancel = () => this.remove(request.id, new Error('The question was cancelled.'));
      const entry: PendingQuestion = { request, resolve, reject, cleanup: () => signal?.removeEventListener('abort', cancel) };
      this.pending.push(entry); signal?.addEventListener('abort', cancel, { once: true });
      if (this.pending.length === 1) this.changed(request);
    });
  }

  answer(id: string, value: ApprovalAnswer, context: ApprovalContext): void {
    const entry = this.pending[0], expected = entry?.request.context;
    if (!entry || entry.request.id !== id || !expected || expected.repositoryPath !== context.repositoryPath || expected.workspacePath !== context.workspacePath || expected.conversationId !== context.conversationId) throw new Error('This question is no longer pending in the current conversation.');
    const answers = Array.isArray(value) ? value : [value];
    if (!answers.length || answers.length > 13 || (answers.length > 1 && !entry.request.multiSelect) || answers.some(answer => typeof answer !== 'string' || !answer.trim() || answer.includes('\0')) || answers.join('').length > 12_000 || new Set(answers).size !== answers.length) throw new Error('Enter a valid answer.');
    this.pending.shift(); entry.cleanup();
    this.changed(this.current, id); entry.resolve({ answers: [...answers] });
  }

  private remove(id: string, error: Error): void {
    const index = this.pending.findIndex(item => item.request.id === id);
    if (index < 0) return;
    const [entry] = this.pending.splice(index, 1); entry.cleanup();
    if (index === 0) this.changed(this.current, id);
    entry.reject(error);
  }

  clear(): void {
    const entries = this.pending.splice(0);
    for (const entry of entries) { entry.cleanup(); entry.reject(new Error('The turn ended before the question was answered.')); }
    if (entries.length) this.changed(null, entries[0].request.id);
  }
}
