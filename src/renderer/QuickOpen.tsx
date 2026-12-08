import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FileCode2, Search } from 'lucide-react';
import { useNavigationLabels } from './navigation-i18n';
import './navigation.css';

interface Props { initialQuery?: string; files: string[]; recent: string[]; choose: (path: string) => Promise<boolean>; close: () => void }

function score(path: string, query: string): number {
  const value = path.toLowerCase(), name = value.split('/').at(-1)!;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (value.includes(query)) return 3;
  const tokens = query.split(/\s+/);
  return tokens.every(token => value.includes(token)) ? 4 : -1;
}

export function QuickOpen({ initialQuery = '', files, recent, choose, close }: Props) {
  const labels = useNavigationLabels();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState(false);
  const results = useMemo(() => {
    const input = query.trim().toLowerCase();
    const candidates = [...new Set([...recent.filter(path => files.includes(path)), ...files])];
    if (!input) return candidates.slice(0, 80);
    return candidates.map(path => ({ path, rank: score(path, input) })).filter(item => item.rank >= 0).sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path)).slice(0, 80).map(item => item.path);
  }, [query, files, recent]);
  const activeIndex = Math.min(active, results.length - 1);
  useEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close(); }, []);
  useEffect(() => { list.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' }); }, [activeIndex]);
  async function open(path: string | undefined) {
    if (!path || opening) return;
    setOpening(true);
    try { if (await choose(path)) close(); }
    finally { setOpening(false); }
  }
  return <dialog ref={dialog} className="quick-open" aria-label={labels.quickOpen} onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === dialog.current) close(); }}>
    <div className="quick-open-search"><Search size={16} /><input autoFocus role="combobox" aria-label={labels.quickOpen} aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={activeIndex >= 0 ? `${id}-${activeIndex}` : undefined} placeholder={labels.quickPlaceholder} value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={event => {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); setActive(index => results.length ? (index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length : 0); }
      if (event.key === 'Enter') { event.preventDefault(); void open(results[activeIndex]); }
    }} /><kbd>Esc</kbd></div>
    <div className="quick-open-results" ref={list} id={`${id}-list`} role="listbox" aria-label={labels.quickOpen} aria-busy={opening}>
      {results.map((path, index) => <button key={path} id={`${id}-${index}`} type="button" role="option" aria-selected={index === activeIndex} tabIndex={-1} disabled={opening} onPointerMove={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => void open(path)}><FileCode2 size={14} /><span><strong>{path.split('/').at(-1)}</strong><small>{path}</small></span></button>)}
      {!results.length && <p className="navigation-empty">{labels.noFiles}</p>}
    </div>
    <div className="quick-open-help">{labels.quickHelp}</div>
  </dialog>;
}
