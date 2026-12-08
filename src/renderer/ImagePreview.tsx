import { useState } from 'react';
import { FileImage } from 'lucide-react';
import { useI18n } from './i18n';

export function ImagePreview({ path, dataUrl }: { path: string; dataUrl: string }) {
  const { t, formatNumber } = useI18n();
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  if (failed) return <div className="editor-empty"><FileImage size={28} /><h3>{t('ui.files.unavailable')}</h3><p>{t('ui.files.imageFailed')}</p></div>;
  return <div className="image-preview" data-part="image-preview">
    <div className="image-preview-canvas"><img src={dataUrl} alt={path} draggable={false} onError={() => setFailed(true)} onLoad={event => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} /></div>
    {dimensions && <div className="image-preview-info">{formatNumber(dimensions.width)} × {formatNumber(dimensions.height)} px</div>}
  </div>;
}
