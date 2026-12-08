import { useEffect, useRef, useState } from 'react';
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
}

export function EditorTabs({ tabs, activePath, dirty, select, close }: Props) {
  const labels = useNavigationLabels();
  const [menu, setMenu] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = root.current?.querySelector('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePath, tabs.length]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!menuRoot.current?.contains(event.target as Node)) setMenu(null); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [menu]);
  return <div className="editor-tabs-control" data-part="editor-tabs">
    <div ref={root} className="editor-tabs" role="tablist" aria-label={labels.tabs} onWheel={event => {
      if (!event.deltaX && event.currentTarget.scrollWidth > event.currentTarget.clientWidth) event.currentTarget.scrollLeft += event.deltaY;
    }}>
      {tabs.map(tab => <div className={`editor-tab ${tab.path === activePath ? 'active' : ''}`} key={tab.path} onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(tab.path); } }} onContextMenu={event => { event.preventDefault(); setMenu(tab.path); }}>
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
    <div className="editor-tabs-actions" ref={menuRoot}>
      <button type="button" className="icon-button" aria-label={labels.tabActions} title={labels.tabActions} aria-haspopup="menu" aria-expanded={menu !== null} onClick={() => setMenu(value => value ? null : activePath || tabs[0]?.path || null)}><MoreHorizontal size={14} /></button>
      {menu && <div className="editor-tabs-menu" role="menu" aria-label={labels.tabActions}>
        <button role="menuitem" onClick={() => { close(menu); setMenu(null); }}>{labels.closeTab}</button>
        <button role="menuitem" onClick={() => { close(menu, 'others'); setMenu(null); }}>{labels.closeOthers}</button>
        <button role="menuitem" onClick={() => { close(undefined, 'all'); setMenu(null); }}>{labels.closeAll}</button>
      </div>}
    </div>
  </div>;
}
