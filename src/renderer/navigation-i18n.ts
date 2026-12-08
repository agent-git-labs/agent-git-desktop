import { useI18n } from './i18n';

const labels = {
  en: {
    newWindow: 'New window',
    saveBeforeClose: 'The window could not save its editor changes. Resolve the save error before closing.',
    running: 'Running', approvalNeeded: 'Approval required', inputNeeded: 'Your answer is needed', queued: 'Messages queued', reviewApproval: 'Review pending request',
    tabs: 'Open files', closeTab: 'Close file', closeOthers: 'Close other files', closeAll: 'Close all files', tabActions: 'File tab actions',
    quickOpen: 'Quick open file', quickPlaceholder: 'Search files by name or path…', quickHelp: '↑ ↓ to select · Enter to open · Esc to close', noFiles: 'No matching files.',
    branchSearch: 'Search branches', branchPlaceholder: 'Search local branches…', noBranches: 'No matching local branches.',
    conversationSearch: 'Search conversations', conversationPlaceholder: 'Search titles, branches, and messages…', searching: 'Searching conversation history…', noConversations: 'No matching conversations.', searchFailed: 'History search failed. Showing matching titles and previews.',
  },
  'zh-CN': {
    newWindow: '新建窗口',
    saveBeforeClose: '当前窗口未能保存编辑内容，请处理保存错误后再关闭。',
    running: '正在运行', approvalNeeded: '需要批准', inputNeeded: '需要你的回答', queued: '有待发送消息', reviewApproval: '处理待确认请求',
    tabs: '打开的文件', closeTab: '关闭文件', closeOthers: '关闭其他文件', closeAll: '关闭所有文件', tabActions: '文件标签操作',
    quickOpen: '快速打开文件', quickPlaceholder: '搜索文件名或路径…', quickHelp: '↑ ↓ 选择 · Enter 打开 · Esc 关闭', noFiles: '没有匹配的文件。',
    branchSearch: '搜索分支', branchPlaceholder: '搜索本地分支…', noBranches: '没有匹配的本地分支。',
    conversationSearch: '搜索对话', conversationPlaceholder: '搜索标题、分支和消息…', searching: '正在搜索对话历史…', noConversations: '没有匹配的对话。', searchFailed: '历史搜索失败，暂时显示匹配的标题和预览。',
  },
  de: {
    newWindow: 'Neues Fenster',
    saveBeforeClose: 'Die Änderungen konnten nicht gespeichert werden. Beheben Sie den Speicherfehler, bevor Sie das Fenster schließen.',
    running: 'Wird ausgeführt', approvalNeeded: 'Genehmigung erforderlich', inputNeeded: 'Ihre Antwort ist erforderlich', queued: 'Nachrichten in der Warteschlange', reviewApproval: 'Ausstehende Anfrage prüfen',
    tabs: 'Geöffnete Dateien', closeTab: 'Datei schließen', closeOthers: 'Andere Dateien schließen', closeAll: 'Alle Dateien schließen', tabActions: 'Dateireiter-Aktionen',
    quickOpen: 'Datei schnell öffnen', quickPlaceholder: 'Dateiname oder Pfad suchen…', quickHelp: '↑ ↓ auswählen · Enter öffnen · Esc schließen', noFiles: 'Keine passenden Dateien.',
    branchSearch: 'Branches suchen', branchPlaceholder: 'Lokale Branches suchen…', noBranches: 'Keine passenden lokalen Branches.',
    conversationSearch: 'Unterhaltungen suchen', conversationPlaceholder: 'Titel, Branches und Nachrichten suchen…', searching: 'Verlauf wird durchsucht…', noConversations: 'Keine passenden Unterhaltungen.', searchFailed: 'Verlaufssuche fehlgeschlagen. Passende Titel und Vorschauen werden angezeigt.',
  },
};

export function useNavigationLabels() {
  return labels[useI18n().locale];
}
