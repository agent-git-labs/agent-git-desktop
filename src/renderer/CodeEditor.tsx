import { useEffect, useRef } from 'react';
import * as monaco from './monaco';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import type { CodeSnippet, FileDiff } from '../shared/types';
import { useI18n } from './i18n';
import './AiActions.css';
import { buildQuickFixPrompt } from './quickFix';

self.MonacoEnvironment = { getWorker(_id, label) {
  if (label === 'json') return new JsonWorker();
  if (['css', 'scss', 'less'].includes(label)) return new CssWorker();
  if (['html', 'handlebars', 'razor'].includes(label)) return new HtmlWorker();
  if (['typescript', 'javascript'].includes(label)) return new TsWorker();
  return new EditorWorker();
} };

let modelSequence = 0;
type EditorOwner =
  | { kind: 'edit'; editor: monaco.editor.IStandaloneCodeEditor; model: monaco.editor.ITextModel }
  | { kind: 'diff'; editor: monaco.editor.IStandaloneDiffEditor; original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel };

export function languageFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase();
  return ({ ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', json: 'json', css: 'css', scss: 'scss', html: 'html', md: 'markdown', py: 'python', sh: 'shell', yaml: 'yaml', yml: 'yaml', sql: 'sql', rs: 'rust', go: 'go', java: 'java', toml: 'ini' } as Record<string, string>)[ext ?? ''] ?? 'plaintext';
}

export function CodeEditor({ path, content, diff, mode, readOnly, onChange, onQuickFix, themeKey, location, selection, onCommentSelection, commentDisabled = false, onSelectionChange, stepIds, diffLayout = 'split' }: {
  path: string; content: string; diff: FileDiff | null; mode: 'edit' | 'diff'; readOnly: boolean;
  onChange: (text: string) => void; onQuickFix?: (prompt: string) => void; themeKey: string;
  location?: { path: string; line: number; column?: number } | null;
  selection?: { path: string } | null;
  onCommentSelection?: (snippet: CodeSnippet) => void;
  commentDisabled?: boolean;
  onSelectionChange?: (snippet: CodeSnippet | null) => void;
  stepIds?: string[];
  diffLayout?: 'split' | 'unified';
}) {
  const { t } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  const owner = useRef<EditorOwner | null>(null);
  const latest = useRef({ path, mode, content, diff, onChange, onCommentSelection, commentDisabled, onSelectionChange, onQuickFix, readOnly, t, stepIds, diffLayout });
  latest.current = { path, mode, content, diff, onChange, onCommentSelection, commentDisabled, onSelectionChange, onQuickFix, readOnly, t, stepIds, diffLayout };
  const updateComments = useRef<(() => void) | null>(null);
  const stepKey = JSON.stringify(stepIds ?? []);
  const updating = useRef(false);
  const diffReady = mode !== 'diff' || diff?.path === path;
  const applyTheme = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => {
      const raw = css.getPropertyValue(name).trim();
      if (/^#[0-9a-f]{3,8}$/i.test(raw)) return raw;
      const canvas = document.createElement('canvas'); const context = canvas.getContext('2d')!;
      context.fillStyle = raw; const normalized = context.fillStyle;
      if (normalized.startsWith('#')) return normalized;
      const values = normalized.match(/[\d.]+/g)?.map(Number);
      return values && values.length >= 3 ? '#' + values.slice(0, 3).map(n => Math.round(n).toString(16).padStart(2, '0')).join('') + (values.length > 3 ? Math.round(values[3] * 255).toString(16).padStart(2, '0') : '') : '#808080';
    };
    const dark = document.documentElement.dataset.theme === 'dark';
    monaco.editor.defineTheme('agent-git', {
      base: dark ? 'vs-dark' : 'vs', inherit: true,
      rules: [
        { token: 'comment', foreground: v('--color-code-comment').replace('#', '') },
        { token: 'keyword', foreground: v('--color-code-keyword').replace('#', '') },
        { token: 'string', foreground: v('--color-code-string').replace('#', '') }
      ],
      colors: {
        'editor.background': v('--color-editor'), 'editor.foreground': v('--color-text'),
        'editor.lineHighlightBackground': v('--color-editor-line'), 'editorLineNumber.foreground': v('--color-editor-gutter'),
        'editor.selectionBackground': v('--color-selected'), 'editorWidget.background': v('--color-surface'),
        'editorWidget.border': v('--color-border'), 'diffEditor.insertedTextBackground': v('--color-diff-added'),
        'diffEditor.removedTextBackground': v('--color-diff-removed'),
        'diffEditor.insertedLineBackground': v('--color-diff-added'), 'diffEditor.removedLineBackground': v('--color-diff-removed'),
      }
    });
    monaco.editor.setTheme('agent-git');
  };
  const options = (): monaco.editor.IStandaloneEditorConstructionOptions => {
    const css = getComputedStyle(document.documentElement);
    return {
      ariaLabel: t('ui.editor.contentLabel'), automaticLayout: true, fontFamily: css.getPropertyValue('--font-mono'),
      fontSize: parseFloat(css.getPropertyValue('--font-size-code')) || 12,
      lineHeight: 21, glyphMargin: true, minimap: { enabled: false }, scrollBeyondLastLine: false,
      padding: { top: 20, bottom: 20 }, tabSize: 2, renderLineHighlight: 'line',
      smoothScrolling: !matchMedia('(prefers-reduced-motion: reduce)').matches,
      scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9 },
      readOnly, wordWrap: 'on', bracketPairColorization: { enabled: true },
      // Monaco 0.55 rejects its unobserved highlight delay when a focused tab is disposed.
      occurrencesHighlight: 'off',
      overviewRulerBorder: false,
    };
  };
  const installComments = (current: EditorOwner, sequence: number) => {
    const subscriptions: monaco.IDisposable[] = [];
    type SelectionItem = { editor: monaco.editor.IStandaloneCodeEditor; side: CodeSnippet['side']; widget: monaco.editor.IOverlayWidget; node: HTMLButtonElement; value: CodeSnippet | null; action?: monaco.IDisposable; inline?: boolean };
    const selections: SelectionItem[] = [];
    let disposed = false;
    let active: SelectionItem | undefined;
    let published = '';
    let actionLabel = '';
    const isCurrent = () => !disposed && owner.current === current && latest.current.path === path && latest.current.mode === current.kind && JSON.stringify(latest.current.stepIds ?? []) === stepKey
      && (current.kind === 'edit' ? current.model.getValue() === latest.current.content : (latest.current.diff?.path === path && current.original.getValue() === latest.current.diff.before && current.modified.getValue() === latest.current.diff.after));
    const selectionFor = (editor: monaco.editor.IStandaloneCodeEditor, side: CodeSnippet['side']): CodeSnippet | null => {
      if (!isCurrent()) return null;
      const selection = editor.getSelection(), model = editor.getModel();
      if (!selection || selection.isEmpty() || !model || model.isDisposed()) return null;
      const text = model.getValueInRange(selection);
      if (!text.trim()) return null;
      return { id: crypto.randomUUID(), path, side, startLine: selection.startLineNumber, startColumn: selection.startColumn, endLine: selection.endLineNumber, endColumn: selection.endColumn, text, stepIds: current.kind === 'edit' ? [] : [...(latest.current.stepIds ?? [])] };
    };
    const publish = (value: CodeSnippet | null) => {
      const key = value ? JSON.stringify({ ...value, id: undefined }) : '';
      if (key === published) return;
      published = key; latest.current.onSelectionChange?.(value);
    };
    const comment = (item: SelectionItem) => {
      const value = item.inline ? inlineSelection()?.value ?? null : selectionFor(item.editor, item.side);
      if (value && !latest.current.commentDisabled) latest.current.onCommentSelection?.(value);
    };
    const position = (item: SelectionItem) => {
      const { editor, node } = item, layout = editor.getLayoutInfo(), size = 18;
      const line = editor.getPosition()?.lineNumber ?? item.value?.startLine ?? 1;
      const top = item.inline ? inlineSelection()?.top ?? 0 : editor.getTopForLineNumber(line) - editor.getScrollTop();
      node.style.visibility = layout.glyphMarginWidth < size || !editor.getDomNode()?.offsetWidth ? 'hidden' : 'visible';
      return { preference: { top: Math.max(0, Math.min(layout.height - size, top + (editor.getOption(monaco.editor.EditorOption.lineHeight) - size) / 2)), left: layout.glyphMarginLeft + Math.max(0, (layout.glyphMarginWidth - size) / 2) } };
    };
    // Unified deletion blocks use native DOM selection instead of Monaco's cursor selection.
    const inlineSelection = (): { value: CodeSnippet; top: number } | null => {
      if (current.kind !== 'diff' || latest.current.diffLayout !== 'unified' || !isCurrent()) return null;
      const native = document.getSelection();
      if (!native || native.isCollapsed || native.rangeCount !== 1) return null;
      const range = native.getRangeAt(0);
      const element = (node: Node) => node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
      const zone = element(range.startContainer)?.closest('.line-delete-selectable');
      const root = current.editor.getModifiedEditor().getDomNode();
      if (!zone || !root?.contains(zone) || element(range.endContainer)?.closest('.line-delete-selectable') !== zone) return null;
      const zones = [...root.querySelectorAll('.line-delete-selectable')];
      const change = current.editor.getLineChanges()?.filter(value => value.originalEndLineNumber > 0)[zones.indexOf(zone)];
      if (!change) return null;
      const startRow = element(range.startContainer)?.closest('.view-line'), endRow = element(range.endContainer)?.closest('.view-line');
      if (!startRow || !endRow) return null;
      const offsetAt = (row: Element, node: Node, offset: number) => {
        const prefix = document.createRange(); prefix.selectNodeContents(row); prefix.setEnd(node, offset);
        return prefix.toString().length;
      };
      const wantedStart = offsetAt(startRow, range.startContainer, range.startOffset), wantedEnd = offsetAt(endRow, range.endContainer, range.endOffset);
      let line = change.originalStartLineNumber, column = 1;
      let start: monaco.IPosition | undefined, end: monaco.IPosition | undefined;
      const tabSize = current.modified.getOptions().tabSize;
      for (const row of zone.querySelectorAll('.view-line')) {
        if (line > change.originalEndLineNumber) return null;
        const raw = current.original.getLineContent(line), rendered = row.textContent ?? '';
        const positions: monaco.IPosition[] = [{ lineNumber: line, column }];
        let offset = 0, visibleColumn = 0;
        if (!raw.length && !rendered.replace(/[\u00a0 ]/g, '')) {
          for (let index = 1; index <= rendered.length; index++) positions[index] = { lineNumber: line, column: 1 };
          offset = rendered.length;
        }
        while (offset < rendered.length && column <= raw.length) {
          const character = raw[column - 1], next = rendered[offset];
          let length = 1, width = 1;
          if (character === '\t') {
            width = tabSize - visibleColumn % tabSize; length = width;
            if (!/^[\u00a0\u2192\uffeb ]+$/.test(rendered.slice(offset, offset + length))) return null;
          } else if (character === ' ') {
            if ((next === '\u00b7' || next === '\u2e31') && rendered[offset + 1] === '\u200c') length = 2;
            else if (next !== ' ' && next !== '\u00a0') return null;
          } else {
            if (character !== next) return null;
            const code = character.charCodeAt(0);
            if ((code >= 0x2e80 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff01 && code <= 0xff5e)) width = 2;
          }
          for (let index = 1; index <= length; index++) positions[offset + index] = { lineNumber: line, column: column + (index >= length / 2 ? 1 : 0) };
          offset += length; visibleColumn += width; column++;
        }
        if (offset !== rendered.length && (raw.length || rendered.replace(/[\u00a0 ]/g, ''))) return null;
        if (row === startRow) start = positions[wantedStart];
        if (row === endRow) end = positions[wantedEnd];
        if (start && end) break;
        if (column > raw.length) { line++; column = 1; }
      }
      if (!start || !end) return null;
      const selected = monaco.Range.fromPositions(start, end), text = current.original.getValueInRange(selected);
      if (!text.trim()) return null;
      return { value: { id: crypto.randomUUID(), path, side: 'before', startLine: start.lineNumber, startColumn: start.column, endLine: end.lineNumber, endColumn: end.column, text, stepIds: [...(latest.current.stepIds ?? [])] }, top: endRow.getBoundingClientRect().top - root.getBoundingClientRect().top };
    };
    const refresh = () => {
      if (disposed) return;
      const label = latest.current.t('ui.editor.commentSelection');
      const native = inlineSelection();
      for (const item of selections) {
        const value = item.inline ? native?.value ?? null : native ? null : selectionFor(item.editor, item.side);
        item.value = value;
        item.node.disabled = !isCurrent() || latest.current.commentDisabled || !latest.current.onCommentSelection;
        item.node.style.display = value && latest.current.onCommentSelection ? '' : 'none';
        item.node.setAttribute('aria-label', label);
        const endLine = value ? Math.max(value.startLine, value.endLine - (value.endColumn === 1 ? 1 : 0)) : 0;
        item.node.title = latest.current.commentDisabled ? latest.current.t('ui.editor.snippetLimit') : value ? `${label} · ${value.startLine}–${endLine}` : label;
        item.node.dataset.startLine = String(value?.startLine ?? ''); item.node.dataset.endLine = String(endLine || '');
        item.editor.layoutOverlayWidget(item.widget);
        if (!item.inline && actionLabel !== label) {
          item.action?.dispose();
          item.action = item.editor.addAction({ id: `agent-git.comment-${sequence}-${item.side}`, label, contextMenuGroupId: 'navigation', contextMenuOrder: 1, precondition: 'editorHasSelection', run: () => comment(item) });
        }
      }
      actionLabel = label;
      publish(selections.find(item => item.inline && item.value)?.value ?? active?.value ?? null);
    };
    const editors = current.kind === 'edit' ? [{ editor: current.editor, side: 'file' as const, inline: false }] : [{ editor: current.editor.getOriginalEditor(), side: 'before' as const, inline: false }, { editor: current.editor.getModifiedEditor(), side: 'after' as const, inline: false }, { editor: current.editor.getModifiedEditor(), side: 'before' as const, inline: true }];
    for (const { editor, side, inline } of editors) {
      const node = document.createElement('button');
      node.type = 'button'; node.className = 'editor-comment-button'; node.dataset.part = 'comment-selection'; node.dataset.side = side;
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('fill', 'none'); icon.setAttribute('stroke', 'currentColor');
      icon.setAttribute('stroke-width', '1.7'); icon.setAttribute('stroke-linecap', 'round'); icon.setAttribute('stroke-linejoin', 'round');
      const outline = document.createElementNS(icon.namespaceURI, 'path');
      outline.setAttribute('d', 'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z');
      icon.append(outline); node.append(icon);
      const item: SelectionItem = { editor, side, node, widget: undefined!, value: null, inline };
      item.widget = { getId: () => `comment-selection-${sequence}-${side}-${inline}`, getDomNode: () => node, getPosition: () => position(item) };
      node.onmousedown = event => { event.preventDefault(); event.stopPropagation(); };
      node.onclick = event => { event.preventDefault(); event.stopPropagation(); comment(item); };
      node.style.display = 'none'; editor.addOverlayWidget(item.widget); selections.push(item);
      const changed = () => { if (!inline && editor.hasTextFocus()) active = item; refresh(); };
      subscriptions.push(editor.onDidChangeCursorSelection(changed), editor.onDidChangeModelContent(changed), editor.onDidFocusEditorText(() => { if (!inline) active = item; refresh(); }), editor.onDidScrollChange(refresh), editor.onDidLayoutChange(refresh));
    }
    const nativeChanged = () => refresh();
    const nativeContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.line-delete-selectable')) return;
      const selection = inlineSelection();
      if (!selection) return;
      event.preventDefault(); event.stopPropagation();
      if (!latest.current.commentDisabled) latest.current.onCommentSelection?.(selection.value);
    };
    const host = container.current;
    host?.addEventListener('contextmenu', nativeContextMenu, true);
    document.addEventListener('selectionchange', nativeChanged);
    if (current.kind === 'diff') subscriptions.push(current.editor.onDidUpdateDiff(refresh));
    refresh(); updateComments.current = refresh;
    return () => {
      disposed = true; if (updateComments.current === refresh) updateComments.current = null;
      host?.removeEventListener('contextmenu', nativeContextMenu, true);
      document.removeEventListener('selectionchange', nativeChanged);
      subscriptions.forEach(subscription => subscription.dispose());
      for (const { editor, widget, node, action } of selections) {
        action?.dispose(); editor.removeOverlayWidget(widget); node.onclick = null; node.onmousedown = null;
      }
      latest.current.onSelectionChange?.(null);
    };
  };
  useEffect(() => {
    if (!container.current) return;
    applyTheme();
    const sequence = ++modelSequence;
    const uri = (side: string) => monaco.Uri.from({ scheme: 'inmemory', path: `/agent-git/${sequence}/${side}/${path}` });
    if (mode === 'diff') {
      const current = latest.current.diff;
      if (!current || current.path !== path) return;
      const original = monaco.editor.createModel(current.before, languageFor(path), uri('original'));
      const modified = monaco.editor.createModel(current.after, languageFor(path), uri('modified'));
      const editor = monaco.editor.createDiffEditor(container.current, { ...options(), theme: 'agent-git', readOnly: true, originalAriaLabel: t('ui.editor.originalLabel'), modifiedAriaLabel: t('ui.editor.modifiedLabel'), renderSideBySide: diffLayout === 'split', useInlineViewWhenSpaceIsLimited: false, renderOverviewRuler: false });
      editor.setModel({ original, modified });
      editor.revealFirstDiff();
      owner.current = { kind: 'diff', editor, original, modified };
      const disposeComments = installComments(owner.current, sequence);
      return () => {
        disposeComments();
        owner.current = null;
        // Detach the view before disposing the models it observes.
        editor.setModel(null);
        editor.dispose();
        original.dispose();
        modified.dispose();
      };
    }
    const model = monaco.editor.createModel(latest.current.content, languageFor(path), uri('file'));
    const editor = monaco.editor.create(container.current, { ...options(), theme: 'agent-git', model });
    owner.current = { kind: 'edit', editor, model };
    const disposeComments = installComments(owner.current, sequence);
    const subscription = model.onDidChangeContent(() => { if (!updating.current) latest.current.onChange(model.getValue()); });
    const commandId = `agent-git.quickFix.${sequence}`;
    const quickFixCommand = monaco.editor.registerCommand(commandId, (_accessor, marker: monaco.editor.IMarkerData) => {
      if (latest.current.readOnly || model.isDisposed()) return;
      latest.current.onQuickFix?.(buildQuickFixPrompt(path, model.getValue(), marker));
    });
    const quickFixProvider = monaco.languages.registerCodeActionProvider(model.getLanguageId(), {
      provideCodeActions(candidate, _range, context) {
        if (candidate !== model || latest.current.readOnly) return { actions: [], dispose() {} };
        return {
          actions: context.markers
            .filter(marker => marker.severity === monaco.MarkerSeverity.Error || marker.severity === monaco.MarkerSeverity.Warning)
            .map(marker => ({
              title: latest.current.t('ui.editor.fixInConversation'), kind: 'quickfix', diagnostics: [marker],
              command: { id: commandId, title: latest.current.t('ui.editor.fixInConversation'), arguments: [marker] },
            })),
          dispose() {},
        };
      },
    }, { providedCodeActionKinds: ['quickfix'] });
    return () => {
      disposeComments();
      owner.current = null;
      quickFixProvider.dispose();
      quickFixCommand.dispose();
      subscription.dispose();
      editor.setModel(null);
      editor.dispose();
      model.dispose();
    };
  }, [path, mode, diffReady, stepKey]);
  useEffect(() => {
    const current = owner.current;
    if (current?.kind === 'diff' && diff?.path === path) {
      const beforeChanged = current.original.getValue() !== diff.before;
      const afterChanged = current.modified.getValue() !== diff.after;
      let revealed = false;
      const revealChange = () => {
        if (revealed || location?.path === path || current.original.getValue() !== diff.before || current.modified.getValue() !== diff.after) return;
        const first = current.editor.getLineChanges()?.[0];
        if (!first) return;
        revealed = true;
        // Deleted ranges have no modified lines; reveal their surviving anchor.
        current.editor.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber), monaco.editor.ScrollType.Immediate);
      };
      const subscription = current.editor.onDidUpdateDiff(revealChange);
      if (beforeChanged) current.original.setValue(diff.before);
      if (afterChanged) current.modified.setValue(diff.after);
      // Existing mappings are valid only when neither model was updated.
      if (!beforeChanged && !afterChanged) revealChange();
      return () => subscription.dispose();
    } else if (current?.kind === 'edit' && current.model.getValue() !== content) {
      updating.current = true;
      try { current.model.setValue(content); } finally { updating.current = false; }
    }
  }, [content, diff?.path, diff?.before, diff?.after, path, mode, location]);
  useEffect(() => {
    applyTheme();
    const current = owner.current;
    if (current?.kind === 'diff') {
      current.editor.updateOptions({ ...options(), readOnly: true, renderSideBySide: diffLayout === 'split', useInlineViewWhenSpaceIsLimited: false });
      current.editor.getOriginalEditor().updateOptions({ ariaLabel: t('ui.editor.originalLabel') });
      current.editor.getModifiedEditor().updateOptions({ ariaLabel: t('ui.editor.modifiedLabel') });
    }
    else current?.editor.updateOptions(options());
  }, [themeKey, readOnly, path, mode, t, diffLayout]);
  useEffect(() => {
    const current = owner.current;
    if (!current || !location || location.path !== path) return;
    const editor = current.kind === 'edit' ? current.editor : current.editor.getModifiedEditor();
    const position = editor.getModel()?.validatePosition({ lineNumber: location.line, column: location.column ?? 1 });
    if (!position) return;
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
  }, [location, path, mode, diffReady]);
  useEffect(() => {
    const current = owner.current;
    if (!current || !selection || selection.path !== path) return;
    const editor = current.kind === 'edit' ? current.editor : current.editor.getModifiedEditor();
    const apply = () => {
      const model = editor.getModel();
      if (!model || model.isDisposed()) return false;
      const change = current.kind === 'diff' ? current.editor.getLineChanges()?.find(item => item.modifiedEndLineNumber > 0) : undefined;
      if (current.kind === 'diff' && !change) return false;
      const start = change?.modifiedStartLineNumber ?? 1, end = change?.modifiedEndLineNumber ?? Math.min(3, model.getLineCount());
      editor.setSelection({ startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: model.getLineMaxColumn(end) });
      editor.revealLinesInCenter(start, end, monaco.editor.ScrollType.Immediate);
      return true;
    };
    if (apply() || current.kind !== 'diff') return;
    const subscription = current.editor.onDidUpdateDiff(() => { if (apply()) subscription.dispose(); });
    return () => subscription.dispose();
  }, [selection, path, mode, diffReady, diff?.before, diff?.after]);
  useEffect(() => { updateComments.current?.(); }, [commentDisabled, onCommentSelection, t, diffLayout, content, diff?.before, diff?.after]);
  return <div ref={container} className="monaco-host" data-file={path} data-mode={mode} />;
}
