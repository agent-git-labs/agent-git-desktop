import { useState, type ReactNode } from 'react';
import { useI18n } from './i18n';

export function ImagePreview({ path, dataUrl, fallback }: { path: string; dataUrl: string; fallback: ReactNode }) {
  const { formatNumber } = useI18n();
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  if (failed) return fallback;
  return <div className="image-preview" data-part="image-preview">
    <div className="image-preview-canvas"><img src={dataUrl} alt={path} draggable={false} onError={() => setFailed(true)} onLoad={event => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} /></div>
    {dimensions && <div className="image-preview-info">{formatNumber(dimensions.width)} × {formatNumber(dimensions.height)} px</div>}
  </div>;
}
