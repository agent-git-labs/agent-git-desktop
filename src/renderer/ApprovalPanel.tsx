import { LoaderCircle, Sparkles, Square, Trash2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { approvalCommand, approvalCommandLength, approvalCommandMatch, approvalCommandPattern, approvalGlobLabel, approvalMatchable, approvalPrefixLabel, commandTokens } from '../shared/approval-matching';
import type { ApprovalContext, ApprovalMatch, ApprovalMode, ApprovalRemember, ApprovalRule, ApprovalScope, ApprovalSettings, ApprovalSuggestion, ApprovalTarget } from '../shared/approval-types';
import type { ApprovalAnswer, ApprovalRequest } from '../shared/types';
import { uiErrorMessage } from '../shared/error-text';
import { useApprovalLabels } from './approval-labels';
import { useI18n } from './i18n';
import './Approvals.css';

interface Props {
  request: ApprovalRequest;
  onAnswer: (choice: ApprovalAnswer, remember?: ApprovalRemember) => Promise<void>;
  onStop?: () => Promise<void>;
  onLater?: () => void;
}
const approvalChoices = ['accept', 'decline', 'cancel', 'acceptForSession'];
const scopes: Array<'once' | ApprovalScope> = ['once', 'conversation', 'project', 'global'];

function describeTarget(target: ApprovalTarget, match: ApprovalMatch = 'exact'): string {
  if (target.kind === 'command') return match === 'command' ? approvalCommand(target.command) ?? target.command : [target.command, target.cwd].filter(Boolean).join('\n');
  if (target.kind === 'mcp') return [`${target.server}: ${target.tool}`, ...(match === 'tool' ? [] : [JSON.stringify(target.arguments, null, 2)])].join('\n');
  if (target.kind === 'tool') return [target.tool, ...(match === 'tool' ? [] : [JSON.stringify(target.input, null, 2)])].join('\n');
  return JSON.stringify(target, null, 2);
}

export function ApprovalPanel({ request, onAnswer, onStop, onLater }: Props) {
  return <ApprovalDialog key={request.id} request={request} onAnswer={onAnswer} onStop={onStop} onLater={onLater} />;
}

interface MatchOption { key: string; match: ApprovalMatch; prefix?: number; patterns?: string[]; label: string }
function effectiveTarget(target: ApprovalTarget | undefined, workspacePath?: string): ApprovalTarget | undefined {
  return target?.kind === 'command' && target.cwd === undefined && workspacePath ? { ...target, cwd: workspacePath } : target;
}
/** Split an editable pattern field into tokens, mirroring the whitespace separation the matcher expects for argument patterns. */
function patternTokens(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}
function RulePattern({ target: rawTarget, workspacePath, option, label, labels }: { target: ApprovalTarget | undefined; workspacePath?: string; option: MatchOption; label: string; labels: { wrapper: string; scriptArgv: string; workingDirectory: string } }) {
  const target = effectiveTarget(rawTarget, workspacePath);
  if (!target || target.kind !== 'command' || (option.match !== 'command' && option.match !== 'prefix' && option.match !== 'glob')) return <pre aria-label={label}>{target ? describeTarget(target, option.match) : ''}</pre>;
  const pattern = approvalCommandPattern(target, option.match, option.prefix, option.patterns);
  if (!pattern?.cwd) return <pre aria-label={label}>{pattern?.argv ?? ''}</pre>;
  return <div className="approval-rule-pattern" aria-label={label}>{pattern.wrapper && <span>{labels.wrapper}: <code>{pattern.wrapper}</code></span>}<span>{labels.scriptArgv}: <code>{pattern.argv}</code></span><span>{labels.workingDirectory}: <code>{pattern.cwd}</code></span></div>;
}
/** Claude-style discrete rule candidates, broadest first: `git commit *`, `git commit -m *`, …, then the exact request. The optional `glob` candidate carries editable argument patterns. */
function matchOptionsFor(target: ApprovalTarget | undefined, exactLabel: string, commandLabel: string, prefixLabel: string, globLabel?: string): MatchOption[] {
  const options: MatchOption[] = [];
  if (target?.kind === 'command') {
    const tokens = commandTokens(target.command), min = approvalCommandLength(target.command);
    if (tokens && min !== undefined) {
      options.push({ key: 'command', match: 'command', label: `${commandLabel}: ${approvalCommand(target.command)} *` });
      for (let n = min + 1; n <= tokens.length; n++) {
        const label = approvalPrefixLabel(target.command, n);
        if (label) options.push({ key: `prefix:${n}`, match: 'prefix', prefix: n, label: `${prefixLabel}: ${label}` });
      }
      // An editable glob candidate seeded from the request's own argument tokens: earlier arguments kept literal when representable, the final slot a single-token wildcard so the default already varies one argument and the user can narrow or widen it.
      if (globLabel !== undefined && min < tokens.length) {
        const args = tokens.slice(min);
        const seed = args.map((token, index) => index < args.length - 1 && /^[a-zA-Z0-9_.,:=@/+?-]+$/.test(token) && token !== '**' ? token : '*');
        options.push({ key: 'glob', match: 'glob', patterns: seed, label: globLabel });
      }
    }
  } else if (target?.kind === 'mcp') options.push({ key: 'tool', match: 'tool', label: `${target.server}: ${target.tool}` });
  else if (target?.kind === 'tool') options.push({ key: 'tool', match: 'tool', label: target.tool });
  options.push({ key: 'exact', match: 'exact', label: exactLabel });
  return options;
}

function suggestionMatchKey(suggestion: ApprovalSuggestion, options: MatchOption[]): string {
  const key = suggestion.match === 'prefix' && suggestion.prefix !== undefined ? `prefix:${suggestion.prefix}` : suggestion.match;
  return options.some(option => option.key === key) ? key : 'exact';
}

function SuggestionCard({ suggestion, target }: { suggestion: ApprovalSuggestion; target?: ApprovalTarget }) {
  const labels = useApprovalLabels();
  const decision = suggestion.decision === 'allow' ? labels.accept : labels.decline;
  const match = suggestion.match === 'glob' && suggestion.patterns && target?.kind === 'command' ? approvalGlobLabel(target.command, suggestion.patterns) ?? labels.matches.glob : suggestion.match === 'prefix' && suggestion.prefix !== undefined && target?.kind === 'command' ? approvalPrefixLabel(target.command, suggestion.prefix) ?? labels.matches.prefix : labels.matches[suggestion.match];
  return <div className={`approval-suggestion risk-${suggestion.risk}`} role="status">
    <p className="approval-suggestion-head"><strong>{suggestion.category}</strong><span className="approval-risk" data-risk={suggestion.risk}>{labels.riskLabel}: {labels.risks[suggestion.risk]}</span></p>
    <p className="approval-suggestion-advice">{suggestion.scope === 'once' ? labels.suggestionOnce.replace('{decision}', decision) : labels.suggestionAdvice.replace('{decision}', decision).replace('{scope}', labels.scopes[suggestion.scope]).replace('{match}', match)}</p>
    <p className="approval-suggestion-note">{labels.suggestionNote}</p>
    <p>{suggestion.reason}</p>
    {suggestion.adjusted && <p className="approval-suggestion-note">{labels.suggestionAdjusted}</p>}
  </div>;
}

function ApprovalDialog({ request, onAnswer, onStop, onLater }: Props) {
  const labels = useApprovalLabels();
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(false);
  const stopInFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [stopError, setStopError] = useState('');
  const [answer, setAnswer] = useState('');
  const [selectedAnswers, setSelectedAnswers] = useState<string[]>([]);
  const [scope, setScope] = useState<'once' | ApprovalScope>('once');
  const [matchKey, setMatchKey] = useState('exact');
  const [patternText, setPatternText] = useState('');
  const scopeTouched = useRef(false), matchTouched = useRef(false), patternTouched = useRef(false);
  const [suggestion, setSuggestion] = useState<ApprovalSuggestion | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const locked = saving || stopping;
  const isQuestion = request.kind === 'question' || (!request.kind && (!request.choices.length || request.choices.some(choice => !approvalChoices.includes(choice))));
  const options: { label: string; description?: string }[] = request.questionOptions?.length ? request.questionOptions : request.choices.map(label => ({ label }));
  const multiSelect = isQuestion && request.multiSelect === true;
  const answerValue = request.isSecret ? answer : answer.trim();
  const submittedAnswer = multiSelect ? [...options.filter(option => selectedAnswers.includes(option.label)).map(option => option.label), ...(answerValue.trim() ? [answerValue] : [])] : answerValue;
  const canSubmitAnswer = multiSelect ? submittedAnswer.length > 0 : !!answerValue.trim();
  const rememberable = request.kind === 'approval' && !!request.context && approvalMatchable(request.target, 'exact') && request.choices.some(choice => choice === 'accept' || choice === 'decline');
  const exactLabel = request.target?.kind === 'command' ? labels.exactCommand : request.target?.kind === 'mcp' || request.target?.kind === 'tool' ? labels.exactTool : labels.matches.exact;
  const matchOptions = useMemo(() => matchOptionsFor(request.target, exactLabel, labels.commandMatch, labels.prefixMatch, labels.globMatch), [request.target, exactLabel, labels.commandMatch, labels.prefixMatch, labels.globMatch]);
  const baseOption = matchOptions.find(option => option.key === matchKey) ?? matchOptions[matchOptions.length - 1];
  // When glob is selected the live edited pattern tokens override the seeded candidate.
  const editedPatterns = baseOption.match === 'glob' ? patternTokens(patternText) : undefined;
  const selectedOption: MatchOption = baseOption.match === 'glob' ? { ...baseOption, patterns: editedPatterns } : baseOption;
  const exactOnly = matchOptions.length === 1;
  const matchHelp = selectedOption.match === 'command' ? labels.commandHelp : selectedOption.match === 'prefix' ? labels.prefixHelp : selectedOption.match === 'glob' ? labels.globHelp : selectedOption.match === 'tool' ? labels.toolHelp : labels.exactHelp;
  const shellRestricted = request.target?.kind === 'command' && !approvalCommandMatch(request.target.command);
  // A glob rule is only rememberable once its edited pattern is a valid, matchable argument pattern.
  const globValid = selectedOption.match !== 'glob' || approvalMatchable(request.target, 'glob', undefined, editedPatterns);
  const canRemember = scope === 'once' || globValid;
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    heading.current?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);
  function chooseMatch(key: string) {
    matchTouched.current = true;
    setMatchKey(key);
    const option = matchOptions.find(item => item.key === key);
    if (option?.match === 'glob' && !patternTouched.current) setPatternText((option.patterns ?? []).join(' '));
  }
  async function submit(choice: ApprovalAnswer) {
    if (inFlight.current || stopInFlight.current || (Array.isArray(choice) ? !choice.length || choice.some(value => !value.trim()) : !choice.trim())) return;
    inFlight.current = true;
    setSaving(true); setError('');
    try {
      const remember: ApprovalRemember | undefined = rememberable && scope !== 'once' && (choice === 'accept' || choice === 'decline')
        ? { scope, match: selectedOption.match, ...(selectedOption.prefix !== undefined ? { prefix: selectedOption.prefix } : {}), ...(selectedOption.match === 'glob' ? { patterns: editedPatterns ?? [] } : {}) }
        : undefined;
      await onAnswer(choice, remember);
    } catch (caught) {
      setError(uiErrorMessage(caught) || labels.error);
      inFlight.current = false;
      setSaving(false);
    }
  }
  async function suggest() {
    if (suggesting || locked) return;
    setSuggesting(true); setError('');
    try {
      const result = await window.desktop.suggestApproval(request.id);
      setSuggestion(result);
      // Prefill only the fields the user has not already edited; a recommendation never overwrites manual edits.
      if (!scopeTouched.current) setScope(result.scope);
      if (!matchTouched.current) {
        const resolved = suggestionMatchKey(result, matchOptions);
        setMatchKey(resolved);
        if (resolved === 'glob' && !patternTouched.current && result.patterns) setPatternText(result.patterns.join(' '));
      }
    } catch (caught) {
      setError(uiErrorMessage(caught) || labels.error);
    } finally { setSuggesting(false); }
  }
  async function stop() {
    if (stopInFlight.current) return;
    stopInFlight.current = true;
    setStopping(true); setStopError('');
    try { await (onStop ? onStop() : window.desktop.cancelAgent()); }
    catch (caught) {
      setStopError(uiErrorMessage(caught) || labels.stopError);
      stopInFlight.current = false;
      setStopping(false);
    }
  }
  function choiceLabel(choice: string) {
    if (isQuestion) return choice;
    if (choice === 'accept') return scope === 'once' ? t('ui.approval.accept') : labels.accept;
    if (choice === 'decline') return labels.decline;
    if (choice === 'cancel') return labels.cancel;
    if (choice === 'acceptForSession') return labels.session;
    return choice;
  }
  return <dialog ref={dialog} className="approval-dialog" data-part="approval-dialog" aria-labelledby={`${id}-title`} aria-describedby={request.detail ? `${id}-details` : undefined} onCancel={event => { event.preventDefault(); if (onLater) { if (!locked) onLater(); } else if (!isQuestion && request.choices.includes('cancel')) void submit('cancel'); }} onWheel={event => event.stopPropagation()}>
    <div className="approval-dialog-heading">
      <div><span className="approval-eyebrow">{isQuestion ? labels.question : labels.requested}</span><h2 ref={heading} id={`${id}-title`} tabIndex={-1}>{request.title}</h2></div>
      {onLater && <button type="button" className="text-button approval-later" disabled={locked} onClick={onLater}>{labels.later}</button>}
      {!isQuestion && request.choices.includes('cancel') && <button type="button" className="icon-button" aria-label={labels.cancel} title={labels.cancel} disabled={locked} onClick={() => void submit('cancel')}><X size={16} /></button>}
    </div>
    <div className="approval-dialog-body">
      {request.detail && <pre id={`${id}-details`} className={`approval-request-detail ${isQuestion ? 'approval-question-detail' : ''}`} aria-label={labels.details}>{request.detail}</pre>}
      {(request.reviewing || request.reviewReason) && <div className="approval-review-status" role="status">
        {request.reviewing && <span><LoaderCircle size={12} className="spin" aria-hidden="true" />{labels.reviewing}</span>}
        {request.reviewReason && <p>{request.reviewReason}</p>}
        {request.reviewing && <small>{labels.manual}</small>}
      </div>}
      {rememberable && <div className="approval-remember">
        <div className="approval-remember-controls">
          <label><span>{labels.scope}</span><select aria-label={labels.scope} value={scope} disabled={locked} onChange={event => { scopeTouched.current = true; setScope(event.target.value as typeof scope); }}>{scopes.map(value => <option key={value} value={value}>{labels.scopes[value]}</option>)}</select></label>
          {scope !== 'once' && <label><span>{labels.match}</span><select aria-label={labels.match} value={baseOption.key} disabled={locked} onChange={event => chooseMatch(event.target.value)}>{matchOptions.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>}
          <button type="button" className="button compact approval-suggest" disabled={locked || suggesting} onClick={() => void suggest()}><Sparkles size={13} aria-hidden="true" />{suggesting ? labels.suggesting : labels.suggest}</button>
        </div>
        {scope !== 'once' && selectedOption.match === 'glob' && <label className="approval-glob-field"><span>{labels.globPattern}</span><input type="text" aria-label={labels.globPattern} value={patternText} disabled={locked} spellCheck={false} autoComplete="off" placeholder={labels.globPlaceholder} maxLength={4000} onChange={event => { patternTouched.current = true; setPatternText(event.target.value); }} />{!globValid && <small className="approval-glob-invalid" role="alert">{labels.globInvalid}</small>}</label>}
        {scope !== 'once' && <div className="approval-remember-preview"><p className="approval-remember-help">{matchHelp}</p><RulePattern target={request.target} workspacePath={request.context?.workspacePath} option={selectedOption} label={labels.ruleMatchPreview} labels={labels} />{exactOnly && shellRestricted && <p className="approval-remember-help">{labels.exactOnlyHelp}</p>}</div>}
        {suggestion && <SuggestionCard suggestion={suggestion} target={request.target} />}
      </div>}
      {isQuestion && <form className="approval-answer" onSubmit={event => { event.preventDefault(); void submit(submittedAnswer); }}>
        {!!options.length && <fieldset className="approval-question-options" disabled={locked}>
          <legend>{multiSelect ? labels.chooseMultiple : labels.chooseOne}</legend>
          {options.map((option, index) => multiSelect ? <label key={option.label} className="approval-question-option"><input type="checkbox" checked={selectedAnswers.includes(option.label)} aria-labelledby={`${id}-choice-${index}`} aria-describedby={option.description ? `${id}-description-${index}` : undefined} onChange={event => setSelectedAnswers(current => event.target.checked ? [...current, option.label] : current.filter(value => value !== option.label))} /><span><strong id={`${id}-choice-${index}`}>{option.label}</strong>{option.description && <small id={`${id}-description-${index}`}>{option.description}</small>}</span></label> : <button type="button" key={option.label} className="approval-question-option" aria-labelledby={`${id}-choice-${index}`} aria-describedby={option.description ? `${id}-description-${index}` : undefined} disabled={locked} onClick={() => void submit(option.label)}><span><strong id={`${id}-choice-${index}`}>{option.label}</strong>{option.description && <small id={`${id}-description-${index}`}>{option.description}</small>}</span></button>)}
        </fieldset>}
        <label htmlFor={`${id}-answer`}>{multiSelect ? labels.additionalAnswer : labels.answer}</label>
        {request.isSecret ? <input id={`${id}-answer`} type="password" autoComplete="off" spellCheck={false} value={answer} onChange={event => setAnswer(event.target.value)} placeholder={labels.answerPlaceholder} maxLength={12_000} disabled={locked} /> : <textarea id={`${id}-answer`} value={answer} onChange={event => setAnswer(event.target.value)} placeholder={labels.answerPlaceholder} rows={3} maxLength={12_000} disabled={locked} />}
        <button type="submit" className="button primary" disabled={locked || !canSubmitAnswer}>{labels.sendAnswer}</button>
      </form>}
      {error && <p className="approval-error" role="alert">{error}</p>}
      {stopError && <p className="approval-error" role="alert">{stopError}</p>}
    </div>
    <div className="approval-dialog-footer">
      <button type="button" className="button approval-stop" aria-label={labels.stop} disabled={stopping} onClick={() => void stop()}><Square size={11} aria-hidden="true" />{labels.stop}</button>
      {!isQuestion && !!request.choices.length && <div className="approval-dialog-actions" aria-busy={locked}>
        {request.choices.map(choice => <button key={choice} type="button" className={`button ${!isQuestion && choice === 'accept' ? 'primary' : ''}`} disabled={locked || (!canRemember && (choice === 'accept' || choice === 'decline'))} onClick={() => void submit(choice)}>{choiceLabel(choice)}</button>)}
      </div>}
    </div>
    <span className="approval-submit-status" role="status">{stopping ? labels.stopping : saving ? labels.working : ''}</span>
  </dialog>;
}

interface SettingsProps {
  settings: ApprovalSettings;
  onRemove: (id: string) => Promise<void>;
  onUpdateRule: (id: string, remember: ApprovalRemember) => Promise<void>;
  onInstructions: (text: string) => Promise<void>;
  onSaveHistoryRule: (id: string, remember: ApprovalRemember) => Promise<void>;
}

function RuleEditor({ target, decision, context, initial, historyId, onSave, onCancel, label }: {
  target: ApprovalTarget;
  /** When set, the editor offers an AI suggestion for this history decision. */
  historyId?: string;
  decision: 'allow' | 'deny';
  context: ApprovalContext;
  initial?: ApprovalRule;
  onSave: (remember: ApprovalRemember) => Promise<void>;
  onCancel: () => void;
  label: string;
}) {
  const labels = useApprovalLabels();
  const id = useId();
  const inFlight = useRef(false);
  const [scope, setScope] = useState<ApprovalScope>(initial?.scope ?? 'conversation');
  const [matchKey, setMatchKey] = useState(initial?.match === 'prefix' ? `prefix:${initial.prefix}` : initial?.match ?? 'exact');
  const [patternText, setPatternText] = useState(initial?.patterns?.join(' ') ?? '');
  const patternTouched = useRef(false), scopeTouched = useRef(false), matchTouched = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [suggestion, setSuggestion] = useState<ApprovalSuggestion | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const exactLabel = target?.kind === 'command' ? labels.exactCommand : target?.kind === 'mcp' || target?.kind === 'tool' ? labels.exactTool : labels.matches.exact;
  const options = matchOptionsFor(target, exactLabel, labels.commandMatch, labels.prefixMatch, labels.globMatch).filter(option => approvalMatchable(target, option.match, option.prefix, option.patterns));
  const base = options.find(option => option.key === matchKey) ?? options.at(-1);
  const editedPatterns = base?.match === 'glob' ? patternTokens(patternText) : undefined;
  const selected: MatchOption | undefined = base?.match === 'glob' ? { ...base, patterns: editedPatterns } : base;
  const globValid = !selected || selected.match !== 'glob' || approvalMatchable(target, 'glob', undefined, editedPatterns);
  if (!selected) return null;
  function chooseMatch(key: string) {
    matchTouched.current = true;
    setMatchKey(key);
    const option = options.find(item => item.key === key);
    if (option?.match === 'glob' && !patternTouched.current) setPatternText((option.patterns ?? []).join(' '));
  }
  async function suggest() {
    if (!historyId || suggesting || saving) return;
    setSuggesting(true); setError('');
    try {
      const result = await window.desktop.approvals.suggestHistoryRule(context, historyId);
      setSuggestion(result);
      // A rule editor always saves a rule, so a "once" recommendation leaves the scope unchanged.
      if (!scopeTouched.current && result.scope !== 'once') setScope(result.scope);
      if (!matchTouched.current) {
        const resolved = suggestionMatchKey(result, options);
        setMatchKey(resolved);
        if (resolved === 'glob' && !patternTouched.current && result.patterns) setPatternText(result.patterns.join(' '));
      }
    } catch (caught) { setError(uiErrorMessage(caught) || labels.error); }
    finally { setSuggesting(false); }
  }
  async function save() {
    if (inFlight.current || !selected || !globValid) return;
    inFlight.current = true; setSaving(true); setError('');
    try { await onSave({ scope, match: selected.match, ...(selected.prefix !== undefined ? { prefix: selected.prefix } : {}), ...(selected.match === 'glob' ? { patterns: editedPatterns ?? [] } : {}) }); }
    catch (caught) { setError(uiErrorMessage(caught) || labels.error); }
    finally { inFlight.current = false; setSaving(false); }
  }
  return <form className="approval-history-rule-editor approval-remember" data-part="rule-editor" aria-label={label} onSubmit={event => { event.preventDefault(); void save(); }}>
    <p className="approval-remember-help">{labels.historyRuleHelp}</p>
    <div className="approval-remember-controls">
      <label htmlFor={`${id}-scope`}><span>{labels.ruleScope}</span><select id={`${id}-scope`} autoFocus value={scope} disabled={saving} onChange={event => { scopeTouched.current = true; setScope(event.target.value as ApprovalScope); }}>{(['conversation', 'project', 'global'] as const).map(value => <option key={value} value={value}>{labels.scopes[value]}</option>)}</select></label>
      <label htmlFor={`${id}-match`}><span>{labels.match}</span><select id={`${id}-match`} value={base!.key} disabled={saving} onChange={event => chooseMatch(event.target.value)}>{options.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>
      {historyId && <button type="button" className="button compact approval-suggest" data-part="history-rule-suggest" disabled={saving || suggesting} onClick={() => void suggest()}><Sparkles size={13} aria-hidden="true" />{suggesting ? labels.suggesting : labels.suggest}</button>}
    </div>
    {suggestion && <SuggestionCard suggestion={suggestion} target={target} />}
    {selected.match === 'glob' && <label className="approval-glob-field"><span>{labels.globPattern}</span><input id={`${id}-glob`} type="text" aria-label={labels.globPattern} value={patternText} disabled={saving} spellCheck={false} autoComplete="off" placeholder={labels.globPlaceholder} maxLength={4000} onChange={event => { patternTouched.current = true; setPatternText(event.target.value); }} />{!globValid && <small className="approval-glob-invalid" role="alert">{labels.globInvalid}</small>}</label>}
    <div className="approval-history-rule-preview">
      <div className="approval-record-meta"><span>{labels.ruleDecision}: <strong data-decision={decision}>{decision === 'allow' ? labels.accept : labels.decline}</strong></span><span>{labels.scopes[scope]}</span></div>
      <div data-part="history-rule-preview"><RulePattern target={target} workspacePath={context.workspacePath} option={selected} label={labels.ruleMatchPreview} labels={labels} /></div>
      <p className="approval-remember-help">{selected.match === 'exact' ? labels.exactHelp : selected.match === 'command' ? labels.commandHelp : selected.match === 'prefix' ? labels.prefixHelp : selected.match === 'glob' ? labels.globHelp : labels.toolHelp}</p>
      {target.kind === 'command' && options.length === 1 && !approvalCommandMatch(target.command) && <p className="approval-remember-help">{labels.exactOnlyHelp}</p>}
      {scope !== 'global' && <p className="approval-rule-context"><span>{scope === 'conversation' ? labels.historyCurrentConversationHelp : labels.context}</span><code>{context.repositoryPath}</code>{scope === 'conversation' && <code>{context.conversationId}</code>}</p>}
    </div>
    {error && <p className="approval-error" role="alert">{error}</p>}
    <div className="approval-history-rule-actions"><button type="button" className="button compact" disabled={saving} onClick={onCancel}>{labels.cancel}</button><button type="submit" className="button compact primary" disabled={saving || !globValid}>{saving ? labels.saving : labels.saveRule}</button></div>
  </form>;
}

const defaultModeOrder: ApprovalMode[] = ['default', 'smart', 'approve-for-me'];
/** Global default permission for future conversations; settable without an open repository. */
export function DefaultApprovalMode() {
  const labels = useApprovalLabels();
  const id = useId();
  const inFlight = useRef(false);
  // Reads only update a confirmed value. A pending user write owns both the optimistic value
  // and its error until it settles, so unrelated approval events cannot replace either one.
  const readVersion = useRef(0);
  const confirmed = useRef<ApprovalMode | null>(null);
  const writePending = useRef(false);
  const reloadAfterWrite = useRef(false);
  const reload = useRef<() => void>(() => {});
  const errorOwner = useRef<'read' | 'write' | null>(null);
  const errorLabel = useRef(labels.error);
  errorLabel.current = labels.error;
  const [mode, setMode] = useState<ApprovalMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => {
      // A write's result is authoritative. Remember the event and reconcile only after it
      // settles instead of letting this read overwrite the optimistic selection or its error.
      if (writePending.current) { reloadAfterWrite.current = true; return; }
      const request = ++readVersion.current;
      void window.desktop.approvals.readDefaults()
        .then(result => {
          if (!alive || writePending.current || request !== readVersion.current) return;
          confirmed.current = result.defaultMode;
          setMode(result.defaultMode);
          if (errorOwner.current !== 'write') { errorOwner.current = null; setError(''); }
        })
        .catch(caught => {
          if (!alive || writePending.current || request !== readVersion.current || errorOwner.current === 'write') return;
          errorOwner.current = 'read';
          setError(uiErrorMessage(caught) || errorLabel.current);
        });
    };
    reload.current = load;
    load();
    const unsubscribe = window.desktop.onAgentEvent(event => { if (event.type === 'approval-settings-changed') load(); });
    return () => { alive = false; ++readVersion.current; reload.current = () => {}; unsubscribe(); };
  }, []);
  async function change(next: ApprovalMode) {
    if (inFlight.current || next === mode) return;
    inFlight.current = true;
    const previous = confirmed.current ?? mode;
    writePending.current = true;
    ++readVersion.current;
    setMode(next); setSaving(true); setSaved(false); setError('');
    try {
      const result = await window.desktop.approvals.setDefaultMode(next);
      confirmed.current = result.defaultMode;
      errorOwner.current = null;
      setMode(result.defaultMode); setSaved(true); setError('');
    } catch (caught) {
      // Always restore the last confirmed value; deferred reads must not leave an
      // unconfirmed optimistic selection visible or erase this write's failure.
      setMode(previous);
      errorOwner.current = 'write';
      setError(uiErrorMessage(caught) || errorLabel.current);
    } finally {
      writePending.current = false;
      inFlight.current = false;
      setSaving(false);
      if (reloadAfterWrite.current) { reloadAfterWrite.current = false; reload.current(); }
    }
  }
  return <section className="approval-default-mode" data-part="approval-default-mode" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}><label htmlFor={`${id}-select`}>{labels.defaultMode}</label></h3>
    <p className="approval-settings-help">{labels.defaultModeHelp}</p>
    <div className="approval-default-mode-controls">
      <select id={`${id}-select`} value={mode ?? 'default'} disabled={mode === null || saving} onChange={event => void change(event.target.value as ApprovalMode)}>
        {defaultModeOrder.map(value => <option key={value} value={value}>{labels.modes[value]}</option>)}
      </select>
      <span role="status">{saving ? labels.saving : saved ? labels.defaultSaved : ''}</span>
    </div>
    {error && <p className="approval-error" role="alert">{error}</p>}
  </section>;
}

export function ApprovalSettingsPanel({ settings, onRemove, onUpdateRule, onInstructions, onSaveHistoryRule }: SettingsProps) {  const labels = useApprovalLabels();
  const { formatDate } = useI18n();
  const id = useId();
  const [instructions, setInstructions] = useState(settings.smartInstructions);
  const previous = useRef(settings.smartInstructions);
  const savingRef = useRef(false);
  const removingRef = useRef(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [removing, setRemoving] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [editingHistory, setEditingHistory] = useState<string | null>(null);
  const [editingRule, setEditingRule] = useState<string | null>(null);
  const [savedHistory, setSavedHistory] = useState<string | null>(null);
  const contextKey = JSON.stringify(settings.context);
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  useEffect(() => { setEditingHistory(null); setEditingRule(null); setSavedHistory(null); }, [contextKey]);
  useEffect(() => { if (editingHistory && !settings.history.some(entry => entry.id === editingHistory)) setEditingHistory(null); }, [editingHistory, settings.history]);
  useEffect(() => { if (editingRule && !settings.rules.some(rule => rule.id === editingRule)) setEditingRule(null); }, [editingRule, settings.rules]);
  useEffect(() => {
    const old = previous.current;
    previous.current = settings.smartInstructions;
    setInstructions(current => current === old ? settings.smartInstructions : current);
  }, [settings.smartInstructions]);
  async function save() {
    if (savingRef.current) return;
    savingRef.current = true; setSaving(true); setSaved(false); setError('');
    try { await onInstructions(instructions); setSaved(true); }
    catch (caught) { setError(caught instanceof Error ? caught.message : labels.error); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function remove(ruleId: string) {
    if (removingRef.current.has(ruleId)) return;
    removingRef.current.add(ruleId); setRemoving([...removingRef.current]); setError('');
    try { await onRemove(ruleId); }
    catch (caught) { setError(caught instanceof Error ? caught.message : labels.error); }
    finally { removingRef.current.delete(ruleId); setRemoving([...removingRef.current]); }
  }
  const timestamp = (value: string) => formatDate(value, { dateStyle: 'medium', timeStyle: 'short' });
  return <div className="approval-settings" data-part="approval-settings">
    <section className="approval-instructions" aria-labelledby={`${id}-instructions-title`}>
      <h3 id={`${id}-instructions-title`}><label htmlFor={`${id}-instructions`}>{labels.instructions}</label></h3>
      <p className="approval-settings-help">{labels.instructionsHelp}</p>
      <textarea id={`${id}-instructions`} value={instructions} rows={4} maxLength={20_000} placeholder={labels.instructionsPlaceholder} onChange={event => { setInstructions(event.target.value); setSaved(false); }} />
      <div className="approval-instructions-footer"><span role="status">{saving ? labels.saving : saved ? labels.saved : ''}</span><button type="button" className="button compact" disabled={saving || instructions === settings.smartInstructions} onClick={() => void save()}>{labels.save}</button></div>
    </section>
    {error && <p className="approval-error" role="alert">{error}</p>}
    <section aria-labelledby={`${id}-rules-title`}>
      <h3 id={`${id}-rules-title`}>{labels.rules}<span>{settings.rules.length}</span></h3>
      {!settings.rules.length ? <p className="approval-settings-empty">{labels.noRules}</p> : <ul className="approval-rule-list">
        {settings.rules.map(rule => <li key={rule.id} className="approval-rule" data-rule={rule.id}>
          <div className="approval-record-heading"><strong title={rule.label}>{rule.label}</strong><span><button type="button" className="text-button approval-history-save" aria-expanded={editingRule === rule.id} disabled={editingRule !== null || editingHistory !== null} onClick={() => setEditingRule(rule.id)}>{labels.editRule}</button><button type="button" className="icon-button" aria-label={`${labels.remove}: ${rule.label}`} title={labels.remove} disabled={removing.includes(rule.id)} onClick={() => void remove(rule.id)}><Trash2 size={13} /></button></span></div>
          <div className="approval-record-meta"><span data-decision={rule.decision}>{labels.decisions[rule.decision]}</span><span>{labels.scopes[rule.scope]}</span><span>{labels.matches[rule.match]}</span><time dateTime={rule.createdAt}>{timestamp(rule.createdAt)}</time></div>
          <details><summary>{labels.target}</summary><RulePattern target={rule.target} workspacePath={settings.context.workspacePath} option={{ key: rule.match === 'prefix' ? `prefix:${rule.prefix}` : rule.match, match: rule.match, ...(rule.prefix === undefined ? {} : { prefix: rule.prefix }), ...(rule.patterns === undefined ? {} : { patterns: rule.patterns }), label: rule.label }} label={labels.ruleMatchPreview} labels={labels} />{rule.match !== 'exact' && <p>{rule.match === 'command' ? labels.commandHelp : rule.match === 'prefix' ? labels.prefixHelp : rule.match === 'glob' ? labels.globHelp : labels.toolHelp}</p>}{rule.scope !== 'global' && <p className="approval-rule-context">{labels.context}: <code>{rule.repositoryPath}</code>{rule.scope === 'conversation' && <code>{rule.conversationId}</code>}</p>}</details>
          {editingRule === rule.id && <RuleEditor key={`${contextKey}:${rule.id}`} target={rule.target} decision={rule.decision} context={settings.context} initial={rule} label={labels.editRule} onCancel={() => setEditingRule(null)} onSave={async remember => { await onUpdateRule(rule.id, remember); if (contextRef.current === contextKey) setEditingRule(current => current === rule.id ? null : current); }} />}
        </li>)}
      </ul>}
    </section>
    <section aria-labelledby={`${id}-history-title`}>
      <h3 id={`${id}-history-title`}>{labels.history}<span>{settings.history.length}</span></h3>
      <p className="approval-settings-help approval-history-help">{labels.historySavedHelp}</p>
      {!settings.history.length ? <p className="approval-settings-empty">{labels.noHistory}</p> : <ol className="approval-history-list">
        {settings.history.map(entry => <li key={entry.id} className="approval-history-entry" data-history-id={entry.id}>
          <div className="approval-record-heading"><strong>{entry.title}</strong>{entry.target && (entry.decision === 'allow' || entry.decision === 'deny') && approvalMatchable(entry.target, 'exact') && <button type="button" className="text-button approval-history-save" data-part="history-save-rule" aria-expanded={editingHistory === entry.id} disabled={editingHistory !== null} onClick={() => { setEditingHistory(entry.id); setSavedHistory(null); }}>{labels.saveHistoryRule}</button>}</div>
          <div className="approval-record-meta"><span data-decision={entry.decision}>{labels.decisions[entry.decision]}</span><span data-source={entry.source}>{labels.sources[entry.source]}</span><time dateTime={entry.createdAt}>{timestamp(entry.createdAt)}</time></div>
          {entry.reason && <p className="approval-history-reason"><span>{labels.reason}: </span>{entry.reason}</p>}
          {entry.target && <details><summary>{labels.target}</summary><pre>{describeTarget(entry.target)}</pre><p className="approval-rule-context">{labels.context}: <code>{entry.repositoryPath}</code><code>{entry.conversationId}</code></p></details>}
          {savedHistory === entry.id && <p className="approval-history-saved" role="status">{labels.historyRuleSaved}</p>}
          {editingHistory === entry.id && <RuleEditor key={`${contextKey}:${entry.id}`} historyId={entry.id} target={entry.target!} decision={entry.decision as 'allow' | 'deny'} context={settings.context} label={labels.saveHistoryRule} onCancel={() => setEditingHistory(null)} onSave={async remember => {
            await onSaveHistoryRule(entry.id, remember);
            if (contextRef.current !== contextKey) return;
            setEditingHistory(current => current === entry.id ? null : current); setSavedHistory(entry.id);
          }} />}
        </li>)}
      </ol>}
    </section>
  </div>;
}
