interface Diagnostic {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  message: string;
  source?: string;
  code?: string | { value: string };
}

export function buildQuickFixPrompt(path: string, content: string, diagnostic: Diagnostic): string {
  const lines = content.split(/\r?\n/);
  const start = Math.max(1, diagnostic.startLineNumber - 2);
  const end = Math.min(lines.length, diagnostic.endLineNumber + 2, start + 19);
  const snippet = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n');
  const code = typeof diagnostic.code === 'object' ? diagnostic.code.value : diagnostic.code;
  const details = [diagnostic.source, code].filter(Boolean).join(' ');
  const fence = '`'.repeat(Math.max(3, ...Array.from(snippet.matchAll(/`+/g), match => match[0].length + 1)));
  return `Fix the following diagnostic in ${path}:${diagnostic.startLineNumber}:${diagnostic.startColumn}.\n\n${details ? `[${details}] ` : ''}${diagnostic.message}\n\nRelevant code:\n${fence}\n${snippet}\n${fence}`;
}
