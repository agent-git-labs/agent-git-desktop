import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './HelpIconButton.css';

export function HelpIconButton({ label, help, disabled, busy, onClick, children, part, className = '', 'aria-haspopup': ariaHasPopup, 'aria-pressed': ariaPressed }: {
  part?: string; className?: string; label: string; help: string; disabled?: boolean; busy?: boolean; onClick: () => void; children: ReactNode; 'aria-haspopup'?: 'dialog'; 'aria-pressed'?: boolean;
}) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null), tooltip = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const unavailable = disabled || busy;
  const cancel = () => { clearTimeout(timer.current); timer.current = undefined; };
  const close = () => { cancel(); setOpen(false); };
  const show = () => { cancel(); timer.current = setTimeout(() => setOpen(true), 250); };
  const hide = () => { cancel(); timer.current = setTimeout(() => setOpen(false), 120); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!anchor.current || !tooltip.current) return;
      const bounds = anchor.current.getBoundingClientRect(), panel = tooltip.current.getBoundingClientRect();
      const above = bounds.top - panel.height - 6;
      setPosition({ left: Math.max(8, Math.min(bounds.left + bounds.width / 2 - panel.width / 2, window.innerWidth - panel.width - 8)), top: Math.max(8, Math.min(above >= 8 ? above : bounds.bottom + 6, window.innerHeight - panel.height - 8)) });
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
    <span ref={anchor} className="help-icon-trigger" data-part={part} tabIndex={unavailable ? 0 : undefined} aria-label={unavailable ? label : undefined} aria-describedby={unavailable && open ? id : undefined} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      <button type="button" className={`icon-button ${className}`} aria-label={label} aria-describedby={open ? id : undefined} aria-haspopup={ariaHasPopup} aria-pressed={ariaPressed} aria-busy={busy || undefined} disabled={unavailable} onClick={() => { close(); onClick(); }}>
        {children}
      </button>
    </span>
    {open && createPortal(<div ref={tooltip} id={id} role="tooltip" className="help-icon-tooltip" style={position ?? { visibility: 'hidden' }} onMouseEnter={cancel} onMouseLeave={hide}>
      <strong>{label}</strong><span>{help}</span>
    </div>, anchor.current?.closest('dialog[open]') ?? document.body)}
  </>;
}
