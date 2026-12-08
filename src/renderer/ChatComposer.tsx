import { ArrowUp, Check, Plus, RefreshCw, Square, X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import type { AgentModel, AgentState, CodeSnippet, ConversationAttachment, InputSettings } from '../shared/types';
import type { ApprovalMode, ApprovalSettings } from '../shared/approval-types';
import { ApprovalControls } from './ApprovalControls';
import { ChannelControl, type ChannelControlProps } from './ChannelControl';
import { useI18n } from './i18n';
import { ModelControls } from './ModelControls';
import { CodeSnippetAttachments } from './CodeSnippetAttachments';

export type PromptAction = 'start' | 'queue' | 'steer';
interface Props {
  sendShortcut: InputSettings['sendShortcut'];
  inputPending: boolean;
  readOnly?: boolean;
  platform?: string;
  agent: string;
  state: AgentState;
  prompt: string;
  setPrompt: (prompt: string) => void;
  busy: boolean;
  pending: boolean;
  installed: boolean;
  models: AgentModel[];
  model?: string;
  effort?: string;
  modelsLoading: boolean;
  modelsError: string;
  reloadModels: () => void;
  selectModel: (model: string) => void;
  selectEffort: (effort: string) => void;
  send: (action: PromptAction) => void;
  stop: () => void;
  queuedMessages?: ReactNode;
  editingId?: string;
  editPending?: boolean;
  editUnavailable?: boolean;
  cancelEdit?: () => void;
  attachments?: ConversationAttachment[];
  attach?: (files: File[]) => void;
  removeAttachment?: (id: string) => void;
  snippets?: CodeSnippet[];
  removeSnippet?: (id: string) => void;
  editSnippet?: (snippet: CodeSnippet) => void;
  approvalSettings?: ApprovalSettings | null;
  approvalLoading?: boolean;
  approvalError?: string;
  onApprovalMode?: (mode: ApprovalMode) => void;
  onManageApprovals?: () => void;
  channels?: ChannelControlProps;
}

export function ChatComposer(props: Props) {
  const { t } = useI18n();
  const { state, prompt, busy, pending } = props;
  const composing = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const previousEdit = useRef(props.editingId);
  useEffect(() => {
    if (props.editPending) return;
    if (props.editingId || previousEdit.current) input.current?.focus();
    if (props.editingId !== previousEdit.current && input.current) input.current.setSelectionRange(input.current.value.length, input.current.value.length);
    previousEdit.current = props.editingId;
  }, [props.editingId, props.editPending]);
  const running = state.phase !== 'idle';
  const editing = !!props.editingId;
  const isMac = (props.platform ?? (navigator.platform.includes('Mac') ? 'darwin' : '')) === 'darwin';
  const sendShortcut = props.sendShortcut === 'enter' ? 'Enter' : isMac ? '⌘Enter' : 'Ctrl+Enter';
  const sendDisabled = props.readOnly || (!prompt.trim() && !props.attachments?.length && !props.snippets?.length) || busy || pending || props.inputPending || props.editUnavailable || (!editing && (props.modelsLoading || !props.installed));
  const steerDisabled = props.readOnly || editing || (!prompt.trim() && !props.attachments?.length && !props.snippets?.length) || busy || pending || props.inputPending || !props.installed || !state.canSteer;
  return <div className="composer-area" data-part="composer">
    {props.modelsError && <div className="models-error" role="status"><span>{props.modelsError}</span><button className="text-button" onClick={props.reloadModels} disabled={props.modelsLoading}><RefreshCw size={12} />{t('ui.chat.retryModels')}</button></div>}
    {props.approvalError && <p className="approval-composer-error" role="alert">{props.approvalError}</p>}
    {props.queuedMessages}
    <div className="composer">
      {!!props.attachments?.length && <div className="composer-attachments">{props.attachments.map(file => <div key={file.id} className="composer-attachment">{file.dataUrl && <img src={file.dataUrl} alt={file.name} />}<span>{file.name}</span><button className="icon-button" aria-label={t('ui.chat.deleteQueued')} disabled={props.readOnly || props.editPending} onClick={() => props.removeAttachment?.(file.id)}><X size={12} /></button></div>)}</div>}
      <CodeSnippetAttachments snippets={props.snippets ?? []} onRemove={props.removeSnippet} onEdit={props.editSnippet} disabled={props.readOnly || props.editPending} />
      {(props.snippets?.length ?? 0) >= 20 && <p className="form-note" role="status">{t('ui.editor.snippetLimit')}</p>}
      <textarea ref={input} aria-label={t('ui.chat.task')} disabled={props.readOnly || props.inputPending || props.editPending} placeholder={t(running ? 'ui.chat.followUpPlaceholder' : 'ui.chat.promptPlaceholder', { agent: props.agent })} value={prompt} onChange={event => props.setPrompt(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => {
        if (event.key !== 'Enter' || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey) return;
        const modified = event.metaKey || event.ctrlKey;
        if (running && !editing && modified && event.shiftKey) {
          event.preventDefault();
          if (!event.repeat && !steerDisabled) props.send('steer');
          return;
        }
        const send = !event.shiftKey && (((running || editing) && !modified) || (props.sendShortcut === 'enter' ? !modified : modified));
        if (!send) return;
        event.preventDefault();
        if (event.repeat || sendDisabled) return;
        props.send(running ? 'queue' : 'start');
      }} onPaste={event => { const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/')); if (files.length) { event.preventDefault(); if (!props.readOnly) props.attach?.(files); } }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (!props.readOnly) props.attach?.([...event.dataTransfer.files].filter(file => file.type.startsWith('image/'))); }} rows={3} />
      <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={event => { props.attach?.([...event.target.files ?? []]); event.target.value = ''; }} />
      <div className="composer-bottom">
        <div className="composer-tools" title={running ? t('ui.chat.nextTurnSettings') : undefined}>
          <button type="button" className="icon-button composer-attach" title={t('ui.chat.attach')} aria-label={t('ui.chat.attach')} disabled={props.readOnly || pending || props.editPending} onClick={() => fileInput.current?.click()}><Plus size={17} /></button>
          {editing && <span className="composer-edit-state" role="status"><span>{t('ui.chat.editingQueued')}</span><button type="button" className="icon-button" title={t('ui.chat.cancelQueuedEdit')} aria-label={t('ui.chat.cancelQueuedEdit')} disabled={props.readOnly || pending || props.editPending} onClick={props.cancelEdit}><X size={12} /></button></span>}
        </div>
        <div className="composer-actions">
          {editing ? <button className="send-button" title={t('ui.chat.saveEdit')} aria-label={t('ui.chat.saveEdit')} onClick={() => props.send(running ? 'queue' : 'start')} disabled={sendDisabled}><Check size={17} /></button>
            : <button className="send-button" title={running ? t('ui.chat.sendAfterTurn') : t('ui.chat.sendShortcut', { shortcut: sendShortcut })} aria-label={t(running ? 'ui.chat.sendAfterTurn' : 'ui.chat.sendTask')} onClick={() => props.send(running ? 'queue' : 'start')} disabled={sendDisabled}><ArrowUp size={17} /></button>}
          {running && <button className="send-button stop" title={t('ui.chat.stop')} aria-label={t('ui.chat.stop')} disabled={props.readOnly || state.phase === 'stopping'} onClick={props.stop}><Square size={12} fill="currentColor" /></button>}
        </div>
      </div>
      <div className="composer-settings-row" title={running ? t('ui.chat.nextTurnSettings') : undefined}>
        {!props.readOnly && props.channels && <ChannelControl {...props.channels} />}
        {!props.readOnly && props.onApprovalMode && props.onManageApprovals && <ApprovalControls settings={props.approvalSettings ?? null} loading={props.approvalLoading ?? false} error={props.approvalError} onMode={props.onApprovalMode} onManage={props.onManageApprovals} />}
        <ModelControls disabled={props.readOnly} models={props.models} model={props.model} effort={props.effort} loading={props.modelsLoading} selectModel={props.selectModel} selectEffort={props.selectEffort} />
      </div>
    </div>
  </div>;
}
