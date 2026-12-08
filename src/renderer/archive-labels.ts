import { useI18n } from './i18n';

const labels = {
  en: {
    archived: 'Archived',
    readOnly: 'Archived · Read only',
    help: 'HEAD changed outside the app. This conversation and its Steps are preserved for review. Start a new conversation to continue working.',
    newConversation: 'Start a new conversation',
  },
  'zh-CN': {
    archived: '已归档',
    readOnly: '已归档 · 只读',
    help: 'HEAD 已在外部改变，此对话及其 Step 已保留供查看。请新建对话继续工作。',
    newConversation: '新建对话继续',
  },
  de: {
    archived: 'Archiviert',
    readOnly: 'Archiviert · Schreibgeschützt',
    help: 'HEAD wurde außerhalb der App geändert. Diese Unterhaltung und ihre Steps bleiben zur Ansicht erhalten. Öffne eine neue Unterhaltung, um weiterzuarbeiten.',
    newConversation: 'Neue Unterhaltung starten',
  },
};

export function useArchiveLabels() { return labels[useI18n().locale]; }
