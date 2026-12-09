import { FileCode2, FolderOpen } from 'lucide-react';
import type { FileMetadata } from '../shared/types';
import { useI18n } from './i18n';

export function FileMetadataPreview({ metadata, description, revealLabel, onReveal }: {
  metadata: FileMetadata;
  description?: string;
  revealLabel: string;
  onReveal?: () => void;
}) {
  const { t, formatDate, formatNumber } = useI18n();
  return <section className="file-metadata" data-part="file-metadata" aria-label={t('ui.files.details')}>
    <div className="file-metadata-card">
      <FileCode2 size={28} aria-hidden="true" />
      <h3>{t('ui.files.details')}</h3>
      {description && <p>{description}</p>}
      <dl>
        <dt>{t('ui.files.name')}</dt><dd>{metadata.path.split('/').pop()}</dd>
        <dt>{t('ui.files.type')}</dt><dd>{t(`ui.files.type.${metadata.type}`)}</dd>
        {metadata.size !== undefined && <><dt>{t('ui.files.size')}</dt><dd>{t('ui.files.sizeBytes', { size: formatNumber(metadata.size) })}</dd></>}
        {metadata.modifiedAt && <><dt>{t('ui.files.modified')}</dt><dd>{formatDate(metadata.modifiedAt, { dateStyle: 'medium', timeStyle: 'medium' })}</dd></>}
        <dt>{t('ui.files.path')}</dt><dd>{metadata.path}</dd>
      </dl>
      {onReveal && <button type="button" className="text-button" onClick={onReveal}><FolderOpen size={14} aria-hidden="true" />{revealLabel}</button>}
    </div>
  </section>;
}
