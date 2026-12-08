import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileCode2, MoreHorizontal, X } from 'lucide-react';
import type { EditorTab } from '../shared/types';
import { useNavigationLabels } from './navigation-i18n';
import './navigation.css';

interface Props {
  tabs: EditorTab[];
  activePath: string;
  dirty: boolean;
  select: (tab: EditorTab) => void;
  close: (path?: string, mode?: 'all' | 'others') => void;
  reveal: (path: string) => void;
  revealLabel: string;
  revealDisabled?: boolean;
}

export function EditorTabs({ tabs, activePath, dirty, select, close, reveal, revealLabel, revealDisabled }: Props) {
  const labels = useNavigationLabels();
  const [menu, setMenu] = useState<{ path: string; x: number; y: number; align: 'left' | 'right' } | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number }>();
  const root = useRef<HTMLDivElement>(null);
  const actionsRoot = useRef<HTMLDivElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = root.current?.querySelector('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePath, tabs.length]);
  useLayoutEffect(() => {
    if (!menu || !menuRoot.current) return;
    const bounds = menuRoot.current.getBoundingClientRect();
    const left = menu.align === 'right' ? menu.x - bounds.width : menu.x;
    setMenuPosition({
      left: Math.max(8, Math.min(left, window.innerWidth - bounds.width - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - bounds.height - 8)),
    });
  }, [menu, labels, revealLabel]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!menuRoot.current?.contains(event.target as Node) && !actionsRoot.current?.contains(event.target as Node)) setMenu(null); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null); };
    const dismiss = () => setMenu(null);
    const scroll = (event: Event) => { if (!menuRoot.current?.contains(event.target as Node)) dismiss(); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [menu]);
  return <div className="editor-tabs-control" data-part="editor-tabs">
    <div ref={root} className="editor-tabs" role="tablist" aria-label={labels.tabs} onWheel={event => {
      if (!event.deltaX && event.currentTarget.scrollWidth > event.currentTarget.clientWidth) event.currentTarget.scrollLeft += event.deltaY;
    }}>
      {tabs.map(tab => <div className={`editor-tab ${tab.path === activePath ? 'active' : ''}`} key={tab.path} onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(tab.path); } }} onContextMenu={event => {
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        setMenu({ path: tab.path, x: keyboard ? bounds.left : event.clientX, y: keyboard ? bounds.bottom + 4 : event.clientY, align: 'left' });
      }}>
        <button type="button" role="tab" aria-selected={tab.path === activePath} aria-label={tab.path} tabIndex={tab.path === activePath ? 0 : -1} title={`${tab.path}${tab.mode === 'diff' ? ' · Diff' : ''}`} onClick={() => select(tab)} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = tabs.indexOf(tab);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
          select(tabs[next]);
          (root.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next])?.focus();
        }}><FileCode2 size={13} /><span>{tab.path.split('/').at(-1)}</span>{tab.mode === 'diff' && <small>Diff</small>}{tab.path === activePath && dirty && <i className="dirty-dot" />}</button>
        <button type="button" className="editor-tab-close" aria-label={`${labels.closeTab}: ${tab.path}`} title={labels.closeTab} onClick={() => close(tab.path)}><X size={11} /></button>
      </div>)}
    </div>
    <div className="editor-tabs-actions" ref={actionsRoot}>
      <button type="button" className="icon-button" aria-label={labels.tabActions} title={labels.tabActions} aria-haspopup="menu" aria-expanded={menu !== null} onClick={event => {
        const path = activePath || tabs[0]?.path;
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenu(value => value || !path ? null : { path, x: bounds.right, y: bounds.bottom + 4, align: 'right' });
      }}><MoreHorizontal size={14} /></button>
      {menu && createPortal(<div ref={menuRoot} className="editor-tabs-menu" role="menu" aria-label={labels.tabActions} style={menuPosition ?? { visibility: 'hidden' }}>
        <button role="menuitem" disabled={revealDisabled} onClick={() => { reveal(menu.path); setMenu(null); }}>{revealLabel}</button>
        <button role="menuitem" onClick={() => { close(menu.path); setMenu(null); }}>{labels.closeTab}</button>
        <button role="menuitem" onClick={() => { close(menu.path, 'others'); setMenu(null); }}>{labels.closeOthers}</button>
        <button role="menuitem" onClick={() => { close(undefined, 'all'); setMenu(null); }}>{labels.closeAll}</button>
      </div>, document.body)}
    </div>
  </div>;
}
