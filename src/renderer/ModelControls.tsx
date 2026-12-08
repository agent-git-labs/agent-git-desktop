import { Check, ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TranslationKey } from '../shared/i18n';
import type { AgentModel } from '../shared/types';
import { useI18n } from './i18n';
import './ModelControls.css';

interface Props {
  models: AgentModel[];
  model?: string;
  effort?: string;
  loading: boolean;
  disabled?: boolean;
  modelFallback?: string;
  effortFallback?: string;
  effortModel?: string;
  selectModel: (model: string) => void;
  selectEffort: (effort: string) => void;
}

interface Choice { value: string; label: string; description?: string }
interface PickerProps {
  kind: 'model' | 'effort';
  label: string;
  value?: string;
  fallback: string;
  choices: Choice[];
  disabled: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  select: (value: string) => void;
}

const effortLabels: Record<string, TranslationKey> = {
  none: 'ui.chat.effortNone',
  minimal: 'ui.chat.effortMinimal',
  low: 'ui.chat.effortLow',
  medium: 'ui.chat.effortMedium',
  high: 'ui.chat.effortHigh',
  xhigh: 'ui.chat.effortExtraHigh',
  max: 'ui.chat.effortMax',
  ultra: 'ui.chat.effortUltra',
};

function ModelPicker({ kind, label, value, fallback, choices, disabled, open, setOpen, select }: PickerProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<CSSProperties>();
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const selected = choices.find(choice => choice.value === value);
  const activeIndex = Math.min(active, choices.length - 1);
  const visible = open && !disabled && choices.length > 0;
  const positioned = !!position;

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }, [setOpen]);

  function show() {
    if (disabled) return;
    setActive(Math.max(0, choices.findIndex(choice => choice.value === value)));
    setPortal(trigger.current?.closest<HTMLDialogElement>('dialog[open]') ?? document.body);
    setPosition(undefined);
    setOpen(true);
  }

  function choose(index: number) {
    const choice = choices[index];
    if (!choice) return;
    select(choice.value);
    close(true);
  }

  useLayoutEffect(() => {
    if (!visible) return;
    const updatePosition = () => {
      if (!trigger.current) return;
      const bounds = trigger.current.getBoundingClientRect();
      const margin = 8;
      const gap = 6;
      const width = Math.min(kind === 'model' ? 300 : 270, window.innerWidth - margin * 2);
      const above = bounds.top - gap - margin;
      const below = window.innerHeight - bounds.bottom - gap - margin;
      const upwards = above >= 160 || above >= below;
      setPosition({
        width,
        left: Math.max(margin, Math.min(bounds.left, window.innerWidth - width - margin)),
        ...(upwards ? { bottom: window.innerHeight - bounds.top + gap } : { top: bounds.bottom + gap }),
        maxHeight: Math.max(60, Math.min(360, upwards ? above : below)),
      });
    };
    updatePosition();
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !popup.current?.contains(event.target)) updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    const observer = new ResizeObserver(updatePosition);
    if (trigger.current) observer.observe(trigger.current);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      observer.disconnect();
    };
  }, [visible, kind]);

  useLayoutEffect(() => {
    if (visible && positioned) list.current?.focus({ preventScroll: true });
  }, [visible, positioned]);

  useLayoutEffect(() => {
    if (!visible || !position || !list.current) return;
    const option = list.current.children[activeIndex] as HTMLElement | undefined;
    if (!option) return;
    const viewport = list.current.getBoundingClientRect();
    const bounds = option.getBoundingClientRect();
    if (bounds.top < viewport.top) list.current.scrollTop -= viewport.top - bounds.top;
    else if (bounds.bottom > viewport.bottom) list.current.scrollTop += bounds.bottom - viewport.bottom;
  }, [visible, activeIndex, position]);

  useEffect(() => {
    if (!visible) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !trigger.current?.contains(target) && !popup.current?.contains(target)) close(false);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
    };
  }, [visible, close]);

  useEffect(() => {
    if (open && (disabled || !choices.length)) close(false);
  }, [open, disabled, choices.length, close]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      trigger.current?.focus();
      close(false);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      setActive(event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      choose(activeIndex);
    }
  }

  return <>
    <button ref={trigger} type="button" className="composer-model-trigger" data-kind={kind} data-value={value ?? ''} aria-label={label} aria-describedby={`${id}-value`} aria-haspopup="listbox" aria-expanded={visible} aria-controls={visible ? `${id}-list` : undefined} title={`${label}: ${selected?.label ?? fallback}`} disabled={disabled} onClick={() => visible ? close(false) : show()} onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(); }
    }}>
      <span id={`${id}-value`}>{selected?.label ?? fallback}</span><ChevronDown size={11} aria-hidden="true" />
    </button>
    {visible && createPortal(<div ref={popup} className="composer-model-popover" data-part={`${kind}-menu`} style={position ?? { visibility: 'hidden' }}>
      <div className="composer-model-heading" aria-hidden="true">{label}</div>
      <div ref={list} className="composer-model-options" id={`${id}-list`} role="listbox" aria-label={label} aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined} tabIndex={-1} onKeyDown={navigate}>
        {choices.map((choice, index) => <div key={choice.value} id={`${id}-option-${index}`} role="option" aria-selected={choice.value === value} aria-labelledby={`${id}-label-${index}`} aria-describedby={choice.description ? `${id}-description-${index}` : undefined} className={`composer-model-option ${index === activeIndex ? 'focused' : ''}`} data-value={choice.value} onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => choose(index)} title={choice.description}>
          <span className="composer-model-choice"><span id={`${id}-label-${index}`} className="composer-model-name">{choice.label}</span>{choice.description && <span id={`${id}-description-${index}`} className="composer-model-description">{choice.description}</span>}</span>
          <span className="composer-model-check">{choice.value === value && <Check size={14} aria-hidden="true" />}</span>
        </div>)}
      </div>
    </div>, portal ?? document.body)}
  </>;
}

export function ModelControls({ models, model, effort, loading, selectModel, selectEffort, modelFallback, effortFallback, effortModel, disabled = false }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState<'model' | 'effort' | null>(null);
  const chosen = models.find(item => item.model === (effortModel ?? model));
  const efforts = chosen?.supportedReasoningEfforts ?? [];
  const modelOpen = useCallback((value: boolean) => setOpen(current => value ? 'model' : current === 'model' ? null : current), []);
  const effortOpen = useCallback((value: boolean) => setOpen(current => value ? 'effort' : current === 'effort' ? null : current), []);
  return <div className="composer-model-controls" data-part="model-controls">
    <ModelPicker kind="model" label={t('ui.chat.model')} value={model} fallback={loading ? t('ui.chat.modelsLoading') : modelFallback ?? t('ui.chat.modelDefault')} choices={models.map(item => ({ value: item.model, label: item.displayName, description: item.description }))} disabled={disabled || loading || !models.length} open={open === 'model'} setOpen={modelOpen} select={selectModel} />
    <ModelPicker kind="effort" label={t('ui.chat.effort')} value={effort} fallback={effortFallback ?? t('ui.chat.effortDefault')} choices={efforts.map(item => ({ value: item.reasoningEffort, label: effortLabels[item.reasoningEffort] ? t(effortLabels[item.reasoningEffort]) : item.reasoningEffort.replace(/[_-]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()), description: item.description }))} disabled={disabled || loading || !efforts.length} open={open === 'effort'} setOpen={effortOpen} select={selectEffort} />
  </div>;
}
