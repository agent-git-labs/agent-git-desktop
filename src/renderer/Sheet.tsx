import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './IconButton';
import { useI18n } from './i18n';

export function Sheet({ title, subtitle, onClose, children, wide = false }: { title: string; subtitle?: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className={`sheet ${wide ? 'sheet-wide' : ''}`} data-part="sheet" onCancel={event => { event.preventDefault(); onClose(); }} onMouseDown={event => { pressedBackdrop.current = event.target === ref.current; }} onClick={event => { if (event.target === ref.current && pressedBackdrop.current) onClose(); pressedBackdrop.current = false; }} onWheel={event => event.stopPropagation()}>
    <div className="sheet-heading"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton title={t('ui.common.close')} onClick={onClose}><X size={17} /></IconButton></div>
    {children}
  </dialog>;
}
