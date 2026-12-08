import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import './HelpIconButton.css';

export function HelpTooltip({ label, help, children, part, className = '', focusable }: {
  label: string; help: string; part?: string; className?: string; focusable?: boolean;
  children: (props: { describedBy?: string; close: () => void }) => ReactNode;
}) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null), tooltip = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const cancel = () => { clearTimeout(timer.current); timer.current = undefined; };
  const close = () => { cancel(); setOpen(false); };
  const show = (event: SyntheticEvent) => {
    if (tooltip.current?.contains(event.target as Node)) return;
    if ((event.target as Element).closest('.help-icon-trigger') !== anchor.current) { close(); return; }
    cancel(); timer.current = setTimeout(() => setOpen(true), 250);
  };
  const hide = () => { cancel(); timer.current = setTimeout(() => setOpen(false), 120); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!anchor.current || !tooltip.current) return;
      const bounds = anchor.current.getBoundingClientRect(), panel = tooltip.current.getBoundingClientRect();
      const dialog = anchor.current.closest('dialog[open]')?.getBoundingClientRect();
      const left = Math.max(8, (dialog?.left ?? 0) + 8), right = Math.min(window.innerWidth - 8, (dialog?.right ?? window.innerWidth) - 8);
      const top = Math.max(8, (dialog?.top ?? 0) + 8), bottom = Math.min(window.innerHeight - 8, (dialog?.bottom ?? window.innerHeight) - 8);
      const above = bounds.top - panel.height - 6;
      setPosition({ left: Math.max(left, Math.min(bounds.left + bounds.width / 2 - panel.width / 2, right - panel.width)), top: Math.max(top, Math.min(above >= top ? above : bounds.bottom + 6, bottom - panel.height)) });
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); document.removeEventListener('scroll', place, true); };
  }, [open, label, help]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [open]);
  return <>
    <span ref={anchor} className={`help-icon-trigger ${className}`} data-part={part} tabIndex={focusable ? 0 : undefined} aria-label={focusable ? label : undefined} aria-describedby={focusable && open ? id : undefined} onMouseOver={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onClick={close}>
      {children({ describedBy: open ? id : undefined, close })}
    </span>
    {open && createPortal(<div ref={tooltip} id={id} role="tooltip" className="help-icon-tooltip" style={position ?? { visibility: 'hidden' }} onMouseEnter={cancel} onMouseLeave={hide}>
      <strong>{label}</strong><span>{help}</span>
    </div>, anchor.current?.closest('dialog[open]') ?? document.body)}
  </>;
}

export function HelpIconButton({ label, help, disabled, busy, onClick, onMouseDown, children, part, variant = 'icon', className = '', 'aria-haspopup': ariaHasPopup, 'aria-pressed': ariaPressed }: {
  part?: string; variant?: 'icon' | 'toolbar'; className?: string; label: string; help: string; disabled?: boolean; busy?: boolean; onClick: () => void; onMouseDown?: MouseEventHandler<HTMLButtonElement>; children: ReactNode; 'aria-haspopup'?: 'dialog'; 'aria-pressed'?: boolean;
}) {
  const unavailable = disabled || busy;
  return <HelpTooltip label={label} help={help} part={part} focusable={unavailable}>
    {({ describedBy, close }) => <button type="button" className={`${variant === 'toolbar' ? 'toolbar-button' : 'icon-button'} ${className}`} aria-label={label} aria-describedby={describedBy} aria-haspopup={ariaHasPopup} aria-pressed={ariaPressed} aria-busy={busy || undefined} disabled={unavailable} onMouseDown={onMouseDown} onClick={() => { close(); onClick(); }}>
      {children}
    </button>}
  </HelpTooltip>;
}
