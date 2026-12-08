import { useI18n } from './i18n';

const labels = {
  en: {
    newWindow: 'New window',
    newWindowHelp: 'Open another Agent Git window while keeping this window’s conversation and draft.',
    revealInFinder: 'Show in Finder', revealInFileManager: 'Show in File Manager',
    saveBeforeClose: 'The window could not save its editor changes. Resolve the save error before closing.',
    running: 'Running', approvalNeeded: 'Approval required', inputNeeded: 'Your answer is needed', queued: 'Messages queued', reviewApproval: 'Review pending request',
    tabs: 'Open files', closeTab: 'Close file', closeOthers: 'Close other files', closeAll: 'Close all files', tabActions: 'File tab actions',
    quickOpen: 'Quick open file', quickPlaceholder: 'Search files by name or path…', quickHelp: '↑ ↓ to select · Enter to open · Esc to close', noFiles: 'No matching files.',
    branchSearch: 'Search branches', branchPlaceholder: 'Search local and remote branches…', noBranches: 'No matching branches.',
    mainBranchTitle: 'Create a branch before starting?', mainBranchHelp: 'You are on main. Create a branch for this request and send your message in the new conversation.', continueOnMain: 'Continue on main',
    branchStartHelp: 'Create a clean branch from main, then automatically send your original message in its new conversation.', generateBranchName: 'Generate branch name', generateBranchNameHelp: 'Suggest a branch name from your message using the configured sidecar.',
    conversationSearch: 'Search conversations', conversationPlaceholder: 'Search titles, branches, and messages…', searching: 'Searching conversation history…', noConversations: 'No matching conversations.', searchFailed: 'History search failed. Showing matching titles and previews.',
  },
  'zh-CN': {
    newWindow: '新建窗口',
    newWindowHelp: '打开另一个 Agent Git 窗口，保留当前窗口的对话和草稿。',
    revealInFinder: '在 Finder 中显示', revealInFileManager: '在文件管理器中显示',
    saveBeforeClose: '当前窗口未能保存编辑内容，请处理保存错误后再关闭。',
    running: '正在运行', approvalNeeded: '需要批准', inputNeeded: '需要你的回答', queued: '有待发送消息', reviewApproval: '处理待确认请求',
    tabs: '打开的文件', closeTab: '关闭文件', closeOthers: '关闭其他文件', closeAll: '关闭所有文件', tabActions: '文件标签操作',
    quickOpen: '快速打开文件', quickPlaceholder: '搜索文件名或路径…', quickHelp: '↑ ↓ 选择 · Enter 打开 · Esc 关闭', noFiles: '没有匹配的文件。',
    branchSearch: '搜索分支', branchPlaceholder: '搜索本地和远程分支…', noBranches: '没有匹配的分支。',
    mainBranchTitle: '开始前创建新分支？', mainBranchHelp: '你当前在 main 上。可以先为这条请求创建分支，再自动将原消息发送到新对话。', continueOnMain: '继续在 main 上',
    branchStartHelp: '从 main 创建干净分支，切换到新对话后自动发送原消息。', generateBranchName: '生成分支名', generateBranchNameHelp: '使用配置的 sidecar，根据你的消息生成分支名。',
    conversationSearch: '搜索对话', conversationPlaceholder: '搜索标题、分支和消息…', searching: '正在搜索对话历史…', noConversations: '没有匹配的对话。', searchFailed: '历史搜索失败，暂时显示匹配的标题和预览。',
  },
  de: {
    newWindow: 'Neues Fenster',
    newWindowHelp: 'Ein weiteres Agent-Git-Fenster öffnen. Die Unterhaltung und der Entwurf dieses Fensters bleiben erhalten.',
    revealInFinder: 'Im Finder anzeigen', revealInFileManager: 'Im Dateimanager anzeigen',
    saveBeforeClose: 'Die Änderungen konnten nicht gespeichert werden. Beheben Sie den Speicherfehler, bevor Sie das Fenster schließen.',
    running: 'Wird ausgeführt', approvalNeeded: 'Genehmigung erforderlich', inputNeeded: 'Ihre Antwort ist erforderlich', queued: 'Nachrichten in der Warteschlange', reviewApproval: 'Ausstehende Anfrage prüfen',
    tabs: 'Geöffnete Dateien', closeTab: 'Datei schließen', closeOthers: 'Andere Dateien schließen', closeAll: 'Alle Dateien schließen', tabActions: 'Dateireiter-Aktionen',
    quickOpen: 'Datei schnell öffnen', quickPlaceholder: 'Dateiname oder Pfad suchen…', quickHelp: '↑ ↓ auswählen · Enter öffnen · Esc schließen', noFiles: 'Keine passenden Dateien.',
    branchSearch: 'Branches suchen', branchPlaceholder: 'Lokale und Remote-Branches suchen…', noBranches: 'Keine passenden Branches.',
    mainBranchTitle: 'Vor dem Start einen Branch erstellen?', mainBranchHelp: 'Sie sind auf main. Erstellen Sie einen Branch für diese Anfrage und senden Sie Ihre Nachricht anschließend in der neuen Unterhaltung.', continueOnMain: 'Auf main fortfahren',
    branchStartHelp: 'Einen sauberen Branch von main erstellen und die ursprüngliche Nachricht automatisch in der neuen Unterhaltung senden.', generateBranchName: 'Branch-Namen generieren', generateBranchNameHelp: 'Mit dem konfigurierten Sidecar einen Branch-Namen aus Ihrer Nachricht vorschlagen.',
    conversationSearch: 'Unterhaltungen suchen', conversationPlaceholder: 'Titel, Branches und Nachrichten suchen…', searching: 'Verlauf wird durchsucht…', noConversations: 'Keine passenden Unterhaltungen.', searchFailed: 'Verlaufssuche fehlgeschlagen. Passende Titel und Vorschauen werden angezeigt.',
  },
};

export function useNavigationLabels() {
  return labels[useI18n().locale];
}
