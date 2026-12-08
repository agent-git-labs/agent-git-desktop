import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from './i18n';

export function ResizeHandle({ side }: { side: 'sidebar' | 'chat' }) {
  const { t } = useI18n();
  const drag = useRef<{ start: number; width: number } | null>(null);
  const renderLayout = () => {
    let style = document.getElementById('layout-user-css');
    if (!style) { style = document.createElement('style'); style.id = 'layout-user-css'; const custom = document.getElementById('custom-user-css'); if (custom) document.head.insertBefore(style, custom); else document.head.appendChild(style); }
    const values = { sidebar: localStorage.getItem('agent-git-sidebar'), chat: localStorage.getItem('agent-git-chat') };
    // Runtime dimensions must outrank token layers regardless of CSS import order.
    // Keep this before custom-user-css so an explicit custom stylesheet still wins.
    style.textContent = `:root { ${values.sidebar ? `--sidebar-width: ${values.sidebar}px;` : ''} ${values.chat ? `--chat-width: ${values.chat}px;` : ''} }`;
  };
  const apply = (width: number) => {
    const bounded = Math.min(side === 'sidebar' ? 370 : 540, Math.max(side === 'sidebar' ? 195 : 280, width));
    localStorage.setItem(`agent-git-${side}`, String(bounded));
    renderLayout();
  };
  useEffect(() => {
    renderLayout();
    const sync = (event: StorageEvent) => { if (!event.key || event.key === 'agent-git-sidebar' || event.key === 'agent-git-chat') renderLayout(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const panel = document.querySelector(`[data-part="${side}"]`);
    drag.current = { start: event.clientX, width: panel?.getBoundingClientRect().width ?? (side === 'sidebar' ? 238 : 340) };
    document.body.classList.add('resizing');
  };
  return <div className={`resize-handle resize-${side}`} role="separator" aria-label={side === 'sidebar' ? t('ui.resize.sidebar') : t('ui.resize.chat')} aria-orientation="vertical" tabIndex={0}
    onPointerDown={pointerDown} onPointerMove={event => { if (drag.current) apply(drag.current.width + (event.clientX - drag.current.start) * (side === 'sidebar' ? 1 : -1)); }}
    onLostPointerCapture={() => { drag.current = null; document.body.classList.remove('resizing'); }}
    onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); const width = document.querySelector(`[data-part="${side}"]`)!.getBoundingClientRect().width; apply(width + (event.key === 'ArrowRight' ? 16 : -16) * (side === 'sidebar' ? 1 : -1)); } }} />;
}
