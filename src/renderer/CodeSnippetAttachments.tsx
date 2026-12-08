import { ChevronDown, FileCode2, Pencil, X } from 'lucide-react';
import type { CodeSnippet } from '../shared/types';
import { useI18n } from './i18n';
import './CodeSnippets.css';

export function CodeSnippetAttachments({ snippets, onRemove, onEdit, defaultExpanded = false, disabled = false }: {
  snippets: CodeSnippet[];
  onRemove?: (id: string) => void;
  onEdit?: (snippet: CodeSnippet) => void;
  defaultExpanded?: boolean;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  if (!snippets.length) return null;
  return <div className="code-attachments" data-part="code-attachments">
    {snippets.map(snippet => {
      const endLine = Math.max(snippet.startLine, snippet.endLine - (snippet.endColumn === 1 && snippet.endLine > snippet.startLine ? 1 : 0));
      const range = `${snippet.startLine}${endLine !== snippet.startLine ? `–${endLine}` : ''}`;
      const side = t(snippet.side === 'before' ? 'ui.snippet.before' : snippet.side === 'after' ? 'ui.snippet.after' : 'ui.snippet.file');
      return <div className={`code-attachment${onRemove || onEdit ? ' code-attachment-editable' : ''}`} key={snippet.id} data-part="code-attachment" data-snippet-id={snippet.id}>
        <details className="code-attachment-details" open={defaultExpanded || undefined}>
          <summary data-part="code-attachment-toggle">
            <FileCode2 size={13} />
            <span className="code-attachment-location"><span>{snippet.path}:{range}</span><small>{side}</small></span>
            <ChevronDown size={12} className="code-attachment-chevron" />
          </summary>
          <pre className="code-attachment-preview" data-part="code-attachment-preview"><code>{snippet.text}</code></pre>
        </details>
        {snippet.question && <p className="code-attachment-question" data-part="code-attachment-question">{snippet.question}</p>}
        {(onRemove || onEdit) && <div className="code-attachment-actions">
          {onEdit && <button type="button" className="icon-button" data-part="code-attachment-edit" aria-label={t('ui.snippet.edit')} title={t('ui.snippet.edit')} disabled={disabled} onClick={() => onEdit(snippet)}><Pencil size={12} /></button>}
          {onRemove && <button type="button" className="icon-button" data-part="code-attachment-remove" aria-label={t('ui.snippet.remove')} title={t('ui.snippet.remove')} disabled={disabled} onClick={() => onRemove(snippet.id)}><X size={12} /></button>}
        </div>}
      </div>;
    })}
  </div>;
}
