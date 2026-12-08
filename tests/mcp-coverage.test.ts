import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { desktopTools } from '../src/main/desktop-tools';

const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
const tools = new Set(desktopTools.map(tool => tool.name));

/** Each handler with the `// MCP:` declaration from the comment block directly above it. */
function handlers() {
  const lines = source.split('\n'), result = new Map<string, string | undefined>();
  lines.forEach((line, index) => {
    const name = /^\s*handle\('([^']+)'/.exec(line)?.[1];
    if (!name) return;
    let declaration: string | undefined;
    for (let above = index - 1; above >= 0 && /^\s*\/\//.test(lines[above]); above--) {
      declaration ??= /^\s*\/\/ MCP: (.+)$/.exec(lines[above])?.[1];
    }
    result.set(name, declaration);
  });
  return result;
}

/** The desktop operations each tool's case in executeMcp reaches, including names chosen by an expression. */
function toolOperations(names: Set<string>) {
  const start = source.indexOf('async function executeMcp(');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  const reached = new Map<string, Set<string>>();
  let current: string[] = [];
  for (const line of body.split('\n')) {
    const cases = [...line.matchAll(/case '([a-z_]+)':/g)].map(match => match[1]);
    if (cases.length) current = cases;
    for (const [, operation] of line.matchAll(/'([a-z]+:[a-z-]+)'/g)) {
      if (!names.has(operation)) continue;
      for (const tool of current) reached.set(operation, new Set([...reached.get(operation) ?? [], tool]));
    }
  }
  return reached;
}

/** Tools implemented in the main process without a desktop operation of their own. */
const withoutOperation = new Set([
  'ask_user', 'desktop_capture', 'repository_list', 'repository_forget', 'branch_list', 'step_list', 'step_select', 'step_navigate', 'step_expand',
  'diff_read_through', 'diff_comment_set', 'diff_explanation_add', 'diff_explanation_create', 'file_list', 'editor_tabs', 'editor_tab_select',
  'editor_tab_close', 'file_quick_open', 'github_host_add', 'operation_list', 'operation_cancel', 'memory_list', 'memory_read', 'memory_write',
  'memory_delete', 'view_show', 'secret_env_file',
]);

test('every desktop operation declares its MCP coverage or why it is not exposed', () => {
  const declared = handlers();
  assert.ok(declared.size > 100, 'handlers are discovered');
  for (const [name, declaration] of declared) {
    assert.ok(declaration, `${name} needs a // MCP: comment directly above its handler`);
    if (declaration.startsWith('not exposed')) {
      assert.match(declaration, /^not exposed(?: \(DF-\d+\))? — .{20,}/, `${name} must state why it is not exposed`);
      continue;
    }
    const named = declaration.split(' — ')[0].split(', ');
    for (const tool of named) assert.ok(tools.has(tool), `${name} names unknown MCP tool ${tool}`);
  }
});

test('MCP comments agree with the operations executeMcp actually reaches', () => {
  const declared = handlers(), reached = toolOperations(new Set(declared.keys()));
  for (const [operation, callers] of reached) {
    const declaration = declared.get(operation)!;
    assert.ok(!declaration.startsWith('not exposed'), `${operation} is marked not exposed but executeMcp reaches it from ${[...callers].join(', ')}`);
    const named = new Set(declaration.split(' — ')[0].split(', '));
    for (const tool of callers) assert.ok(named.has(tool), `${operation} is reached by ${tool}, which its // MCP: comment does not list`);
  }
  const listed = new Set([...declared.values()].filter(value => value && !value.startsWith('not exposed')).flatMap(value => value!.split(' — ')[0].split(', ')));
  for (const tool of tools) {
    if (withoutOperation.has(tool)) assert.ok(!listed.has(tool), `${tool} has a desktop operation; remove it from withoutOperation`);
    else assert.ok(listed.has(tool), `${tool} is not named by any handler's // MCP: comment; list it there or in withoutOperation`);
  }
});

test('DF-033: approval policy operations are deliberately not exposed to MCP', () => {
  const declared = handlers();
  const policy = [...declared.keys()].filter(name => name.startsWith('approvals:') || name === 'agent:suggest-approval');
  assert.ok(policy.length >= 9, 'approval policy handlers are discovered');
  for (const name of policy) assert.match(declared.get(name)!, /^not exposed \(DF-033\) — /, name);
  for (const tool of tools) assert.doesNotMatch(tool, /^approvals?_(?!read$|answer$)/, `${tool} must not expose approval policy`);
});
