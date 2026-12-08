import { Check, ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ApprovalMode, ApprovalSettings } from '../shared/approval-types';
import { useApprovalLabels } from './approval-labels';
import './Approvals.css';

interface Props {
  settings: ApprovalSettings | null;
  loading: boolean;
  error?: string;
  onMode: (mode: ApprovalMode) => void;
  onManage: () => void;
}
const modes: ApprovalMode[] = ['default', 'smart', 'approve-for-me'];

export function ApprovalControls({ settings, loading, error, onMode, onManage }: Props) {
  const labels = useApprovalLabels();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<CSSProperties>();
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const mode = settings?.mode ?? 'default';
  const disabled = loading || !settings;
  const close = useCallback((restoreFocus: boolean) => { setOpen(false); if (restoreFocus) trigger.current?.focus(); }, []);
  const show = () => {
    if (disabled) return;
    setActive(modes.indexOf(mode));
    setPosition(undefined);
    setPortal(trigger.current?.closest<HTMLDialogElement>('dialog[open]') ?? document.body);
    setOpen(true);
  };
  function choose(index: number) {
    close(true);
    if (index === modes.length) onManage();
    else if (modes[index] !== mode) onMode(modes[index]);
  }
  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => {
      if (!trigger.current) return;
      const bounds = trigger.current.getBoundingClientRect();
      const width = Math.min(320, window.innerWidth - 16);
      const above = bounds.top - 14;
      const below = window.innerHeight - bounds.bottom - 14;
      const upwards = above >= 220 || above >= below;
      setPosition({ width, left: Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)), ...(upwards ? { bottom: window.innerHeight - bounds.top + 6 } : { top: bounds.bottom + 6 }), maxHeight: Math.max(60, Math.min(430, upwards ? above : below)) });
    };
    reposition();
    const onScroll = (event: Event) => { if (!(event.target instanceof Node) || !popup.current?.contains(event.target)) reposition(); };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', onScroll, true);
    const observer = new ResizeObserver(reposition);
    if (trigger.current) observer.observe(trigger.current);
    return () => { window.removeEventListener('resize', reposition); window.removeEventListener('scroll', onScroll, true); observer.disconnect(); };
  }, [open]);
  const positioned = !!position;
  useLayoutEffect(() => { if (open && positioned) menu.current?.focus({ preventScroll: true }); }, [open, positioned]);
  useLayoutEffect(() => { if (open) document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' }); }, [open, active, id]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (event.target instanceof Node && !trigger.current?.contains(event.target) && !popup.current?.contains(event.target)) close(false); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', outside, true); };
  }, [open, close]);
  useEffect(() => { if (disabled) close(false); }, [disabled, close]);
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'Tab') { trigger.current?.focus(); close(false); }
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      setActive(event.key === 'Home' ? 0 : event.key === 'End' ? modes.length : (active + (event.key === 'ArrowDown' ? 1 : -1) + modes.length + 1) % (modes.length + 1));
    } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); choose(active); }
  }
  return <div className="composer-approval-controls" data-part="approval-controls">
    <button ref={trigger} type="button" className="composer-approval-trigger" aria-label={labels.mode} aria-describedby={`${id}-value`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `${id}-menu` : undefined} data-mode={mode} disabled={disabled} title={error || `${labels.mode}: ${labels.modes[mode]}`} onClick={() => open ? close(false) : show()} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(); } }}>
      <span id={`${id}-value`}>{labels.modes[mode]}</span><ChevronDown size={11} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={popup} className="approval-mode-popover" data-part="approval-menu" style={position ?? { visibility: 'hidden' }}>
      <div className="approval-menu-heading">{labels.mode}</div>
      <div ref={menu} id={`${id}-menu`} role="menu" aria-label={labels.mode} aria-activedescendant={`${id}-option-${active}`} tabIndex={-1} onKeyDown={navigate}>
        {modes.map((value, index) => <div key={value} id={`${id}-option-${index}`} role="menuitemradio" aria-checked={value === mode} aria-labelledby={`${id}-label-${index}`} aria-describedby={`${id}-help-${index}`} className={`approval-mode-option ${active === index ? 'focused' : ''}`} data-mode={value} onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => choose(index)}>
          <span><strong id={`${id}-label-${index}`}>{labels.modes[value]}</strong><small id={`${id}-help-${index}`}>{labels.modeHelp[value]}</small></span><span className="approval-mode-check">{value === mode && <Check size={14} aria-hidden="true" />}</span>
        </div>)}
        <div className="approval-menu-divider" role="separator" />
        <div id={`${id}-option-${modes.length}`} role="menuitem" className={`approval-mode-manage ${active === modes.length ? 'focused' : ''}`} onPointerMove={() => setActive(modes.length)} onPointerDown={event => event.preventDefault()} onClick={() => choose(modes.length)}>{labels.manage}</div>
      </div>
      {error && <p className="approval-error" role="alert">{error}</p>}
    </div>, portal ?? document.body)}
  </div>;
}
