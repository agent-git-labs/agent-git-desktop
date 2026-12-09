import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { IconButton } from './IconButton';
import { useI18n } from './i18n';

const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;

export function ImagePreview({ path, dataUrl, fallback }: { path: string; dataUrl: string; fallback: ReactNode }) {
  const { t, formatNumber } = useI18n();
  const canvasRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const anchorRef = useRef<{ x: number; y: number; imageX: number; imageY: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const fitZoom = dimensions && viewport.width > 0 && viewport.height > 0
    ? Math.min(1, viewport.width / dimensions.width, viewport.height / dimensions.height) : 1;
  const minZoom = Math.min(0.1, fitZoom);
  const scale = zoom ?? fitZoom;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => setViewport({ width: canvas.clientWidth, height: canvas.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [failed]);

  const changeZoom = useCallback((next: number, pointer?: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image || !dimensions) return;
    const clamped = Math.max(minZoom, Math.min(MAX_ZOOM, next));
    if (clamped === scale) return;
    const canvasBounds = canvas.getBoundingClientRect();
    const imageBounds = image.getBoundingClientRect();
    const x = pointer ? pointer.x - canvasBounds.left : canvas.clientWidth / 2;
    const y = pointer ? pointer.y - canvasBounds.top : canvas.clientHeight / 2;
    anchorRef.current = {
      x, y,
      imageX: (canvasBounds.left + x - imageBounds.left) / scale,
      imageY: (canvasBounds.top + y - imageBounds.top) / scale,
    };
    setZoom(clamped);
  }, [dimensions, minZoom, scale]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dimensions) return;
    const anchor = anchorRef.current;
    if (anchor) {
      canvas.scrollLeft = anchor.imageX * scale - anchor.x + Math.max(0, (canvas.clientWidth - dimensions.width * scale) / 2);
      canvas.scrollTop = anchor.imageY * scale - anchor.y + Math.max(0, (canvas.clientHeight - dimensions.height * scale) / 2);
      anchorRef.current = null;
    } else if (zoom === null) {
      canvas.scrollTo(0, 0);
    }
  }, [dimensions, scale, zoom]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1);
      changeZoom(scale * Math.exp(-Math.max(-500, Math.min(500, delta)) * 0.002), { x: event.clientX, y: event.clientY });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [changeZoom, failed, scale]);

  if (failed) return fallback;
  return <div className="image-preview" data-part="image-preview">
    <div className="image-preview-controls" role="group" aria-label={t('ui.image.zoomControls')}>
      <IconButton title={t('ui.image.zoomOut')} onClick={() => changeZoom(scale / ZOOM_STEP)} disabled={!dimensions || scale <= minZoom}><ZoomOut size={16} /></IconButton>
      <span className="image-preview-scale" aria-live="polite">{dimensions ? formatNumber(scale, { style: 'percent', maximumFractionDigits: 1 }) : '—'}</span>
      <IconButton title={t('ui.image.zoomIn')} onClick={() => changeZoom(scale * ZOOM_STEP)} disabled={!dimensions || scale >= MAX_ZOOM}><ZoomIn size={16} /></IconButton>
      <button type="button" className="button compact" disabled={!dimensions} title={t('ui.image.actualSize')} onClick={() => { changeZoom(1); setZoom(1); }}>{formatNumber(1, { style: 'percent' })}</button>
      <button type="button" className="button compact" disabled={!dimensions} aria-pressed={zoom === null} onClick={() => { anchorRef.current = null; setZoom(null); }}>{t('ui.image.fit')}</button>
    </div>
    <div ref={canvasRef} className="image-preview-canvas" tabIndex={0} role="region" aria-label={path} title={t('ui.image.zoomHint')}>
      <img ref={imageRef} src={dataUrl} alt={path} draggable={false}
        style={dimensions ? { width: dimensions.width * scale, height: dimensions.height * scale } : { visibility: 'hidden' }}
        onError={() => setFailed(true)} onLoad={event => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />
    </div>
    {dimensions && <div className="image-preview-info">{formatNumber(dimensions.width)} × {formatNumber(dimensions.height)} px</div>}
  </div>;
}
