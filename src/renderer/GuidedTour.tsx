import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import type { TranslationKey } from '../shared/i18n';
import { useI18n } from './i18n';
import './GuidedTour.css';

export interface TourStep { id: string; targets: string[]; title: TranslationKey; body: TranslationKey }
type Box = { left: number; top: number; width: number; height: number };

const PADDING = 6, GAP = 12, MARGIN = 12;

function visible(element: Element) {
  const bounds = element.getBoundingClientRect();
  return bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility !== 'hidden';
}

export function targetBox(selectors: string[]): Box | null {
  const boxes = selectors.flatMap(selector => {
    const element = [...document.querySelectorAll(selector)].find(visible);
    return element ? [element.getBoundingClientRect()] : [];
  });
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map(box => box.left)), top = Math.min(...boxes.map(box => box.top));
  const right = Math.max(...boxes.map(box => box.right)), bottom = Math.max(...boxes.map(box => box.bottom));
  return { left: left - PADDING, top: top - PADDING, width: right - left + PADDING * 2, height: bottom - top + PADDING * 2 };
}

export function cardPosition(target: Box | null, card: { width: number; height: number }, view: { width: number; height: number }) {
  const clampX = (x: number) => Math.max(MARGIN, Math.min(x, view.width - card.width - MARGIN));
  const clampY = (y: number) => Math.max(MARGIN, Math.min(y, view.height - card.height - MARGIN));
  if (!target) return { left: clampX((view.width - card.width) / 2), top: clampY((view.height - card.height) / 2) };
  const centerX = target.left + target.width / 2 - card.width / 2, centerY = target.top + target.height / 2 - card.height / 2;
  const right = target.left + target.width, bottom = target.top + target.height;
  if (view.height - bottom - GAP >= card.height + MARGIN) return { left: clampX(centerX), top: bottom + GAP };
  if (target.top - GAP >= card.height + MARGIN) return { left: clampX(centerX), top: target.top - GAP - card.height };
  if (target.left - GAP >= card.width + MARGIN) return { left: target.left - GAP - card.width, top: clampY(centerY) };
  if (view.width - right - GAP >= card.width + MARGIN) return { left: right + GAP, top: clampY(centerY) };
  return { left: clampX(centerX), top: clampY(bottom - card.height - MARGIN) };
}

const same = (a: Box | null, b: Box | null) => a === b || !!a && !!b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;

export function GuidedTour({ steps, index, onIndex, onClose }: { steps: TourStep[]; index: number; onIndex: (index: number) => void; onClose: () => void }) {
  const { t, formatNumber } = useI18n();
  const step = steps[index];
  const card = useRef<HTMLDivElement>(null), next = useRef<HTMLButtonElement>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const last = index === steps.length - 1;

  useEffect(() => {
    let frame = 0, current: Box | null = null;
    const track = () => {
      const measured = targetBox(step.targets);
      if (!same(measured, current)) { current = measured; setBox(measured); }
      frame = requestAnimationFrame(track);
    };
    track();
    return () => cancelAnimationFrame(frame);
  }, [step]);
  useLayoutEffect(() => {
    if (!card.current) return;
    const bounds = card.current.getBoundingClientRect();
    setPosition(cardPosition(box, { width: bounds.width, height: bounds.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [box, index, t]);
  useEffect(() => { next.current?.focus({ preventScroll: true }); }, [index]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowRight') { if (last) onClose(); else onIndex(index + 1); }
      else if (event.key === 'ArrowLeft') { if (index > 0) onIndex(index - 1); }
      else return;
      event.preventDefault(); event.stopPropagation();
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [index, last, onClose, onIndex]);

  return createPortal(<div className="guided-tour" data-part="guided-tour" data-step={step.id}>
    <div className="guided-tour-blocker" onPointerDown={event => event.preventDefault()} />
    <div className={`guided-tour-spotlight ${box ? '' : 'is-empty'}`} style={box ?? undefined} aria-hidden="true" />
    <div ref={card} className="guided-tour-card" role="dialog" aria-modal="true" aria-labelledby="guided-tour-title" aria-describedby="guided-tour-body" style={position ?? { visibility: 'hidden' }}>
      <div className="guided-tour-heading"><span className="guided-tour-progress">{t('ui.tour.progress', { current: formatNumber(index + 1), total: formatNumber(steps.length) })}</span><button type="button" className="icon-button" aria-label={t('ui.tour.skip')} title={t('ui.tour.skip')} onClick={onClose}><X size={13} /></button></div>
      <h3 id="guided-tour-title">{t(step.title)}</h3>
      <p id="guided-tour-body">{t(step.body)}</p>
      <div className="guided-tour-dots" aria-hidden="true">{steps.map((item, dot) => <span key={item.id} className={dot === index ? 'active' : ''} />)}</div>
      <div className="guided-tour-actions">
        <button type="button" className="text-button" onClick={onClose}>{t('ui.tour.skip')}</button>
        <div>
          {index > 0 && <button type="button" className="button compact" onClick={() => onIndex(index - 1)}><ArrowLeft size={13} />{t('ui.tour.back')}</button>}
          <button ref={next} type="button" className="button primary compact" onClick={() => last ? onClose() : onIndex(index + 1)}>{t(last ? 'ui.tour.done' : 'ui.tour.next')}{!last && <ArrowRight size={13} />}</button>
        </div>
      </div>
    </div>
  </div>, document.body);
}
