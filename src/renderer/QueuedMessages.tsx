import { CircleAlert, CornerDownLeft, FileCode2, GripVertical, LoaderCircle, Paperclip, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { AgentState } from '../shared/types';
import { useI18n } from './i18n';
import './QueuedMessages.css';

interface Props {
  state: AgentState;
  disabled: boolean;
  editingId?: string;
  onEdit: (id: string) => void;
  onSend: (id: string) => void;
  onRemove: (id: string) => void;
  onMove: (id: string, beforeId: string | null) => void;
}

export function QueuedMessages({ state, disabled, editingId, onEdit, onSend, onRemove, onMove }: Props) {
  const { t } = useI18n();
  const dragging = useRef<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
  const { queue } = state;
  const canSend = !disabled && (state.phase === 'idle' || (state.phase === 'running' && state.canSteer));

  function clearDrag() { dragging.current = null; setDraggedId(null); setDropTarget(null); }

  useEffect(() => {
    if (disabled || !queue.some(entry => entry.id === dragging.current && !entry.sending && !entry.editing)) clearDrag();
  }, [queue, disabled]);

  function targetFor(event: DragEvent<HTMLElement>, index: number) {
    const source = queue.find(entry => entry.id === dragging.current);
    if (disabled || !source || source.sending || source.editing || queue[index].sending || queue[index].id === source.id) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    const bounds = event.currentTarget.getBoundingClientRect();
    return { id: queue[index].id, after: event.clientY >= bounds.top + bounds.height / 2 };
  }

  if (!queue.length) return null;
  return <section className="queued-messages" data-part="queued-messages" aria-label={t('ui.chat.queued', { count: queue.length })}>
    <ol className="queued-messages-list">
      {queue.map((entry, index) => {
        const locked = disabled || !!entry.sending || !!entry.editing;
        const targetClass = dropTarget?.id === entry.id ? dropTarget.after ? ' drop-after' : ' drop-before' : '';
        const sendLabel = t(state.phase === 'idle' ? 'ui.chat.sendNow' : 'ui.chat.steer');
        const preview = entry.request.prompt.replace(/\s+/g, ' ').trim();
        const attachments = entry.request.attachments ?? [], snippets = entry.request.snippets ?? [];
        return <li key={entry.id} data-part="pending-agent-message" data-queue-id={entry.id} data-editing={entry.editing || undefined} className={`queued-message${entry.editing ? ' editing' : ''}${draggedId === entry.id ? ' dragging' : ''}${targetClass}`}
          onDragOver={event => { const target = targetFor(event, index); if (target) setDropTarget(target); }}
          onDrop={event => {
            const target = targetFor(event, index), id = dragging.current;
            if (target && id) onMove(id, target.after ? queue[index + 1]?.id ?? null : entry.id);
            clearDrag();
          }}>
          <button type="button" className="icon-button queued-message-grip" draggable={!locked && queue.length > 1} disabled={locked || queue.length < 2}
            aria-label={t('ui.chat.reorderQueued')} title={t('ui.chat.reorderQueued')}
            onDragStart={event => {
              if (locked) { event.preventDefault(); return; }
              dragging.current = entry.id; setDraggedId(entry.id);
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('application/x-agent-git-queued-message', entry.id);
              event.dataTransfer.setDragImage(event.currentTarget.parentElement!, 20, 20);
            }} onDragEnd={clearDrag}
            onKeyDown={event => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              if (locked) return;
              if (event.key === 'ArrowUp' && index > 0) onMove(entry.id, queue[index - 1].id);
              if (event.key === 'ArrowDown' && index < queue.length - 1) onMove(entry.id, queue[index + 2]?.id ?? null);
            }}><GripVertical size={14} /></button>
          <div className="queued-message-content">
            <span className="queued-message-preview" title={entry.request.prompt}>{preview || attachments[0]?.name || snippets[0]?.question || snippets[0]?.path}</span>
            {!!attachments.length && <span className="queued-message-count" title={attachments.map(file => file.name).join('\n')}><Paperclip size={12} />{attachments.length}</span>}
            {!!snippets.length && <span className="queued-message-count" title={snippets.map(snippet => `${snippet.path}:${snippet.startLine}`).join('\n')}><FileCode2 size={12} />{snippets.length}</span>}
            {entry.editing && <span className="queued-message-editing">{t('ui.chat.editingQueued')}</span>}
            {entry.deliveryUnconfirmed && <CircleAlert size={13} role="img" aria-label={t('ui.chat.steerUnconfirmed')}><title>{t('ui.chat.steerUnconfirmed')}</title></CircleAlert>}
          </div>
          <div className="queued-message-actions">
            <button type="button" className="icon-button" aria-label={t('ui.chat.editQueued')} title={t('ui.chat.editQueued')} disabled={disabled || entry.sending || !!editingId} onClick={() => onEdit(entry.id)}><Pencil size={13} /></button>
            <button type="button" className="icon-button" aria-label={sendLabel} title={sendLabel} disabled={!canSend || locked} onClick={() => onSend(entry.id)}>
              {entry.sending ? <LoaderCircle size={14} className="spin" aria-label={t('ui.chat.sendingFollowUp')} /> : <CornerDownLeft size={15} />}
            </button>
            <button type="button" className="icon-button" aria-label={t('ui.chat.deleteQueued')} title={t('ui.chat.deleteQueued')} disabled={disabled || entry.sending} onClick={() => onRemove(entry.id)}><Trash2 size={14} /></button>
          </div>
        </li>;
      })}
    </ol>
  </section>;
}
