/**
 * Setup information for each chat provider. Shared between the main process (exposed via
 * bridge_list setup field) and the renderer (credential help links).
 * Never import renderer-only or main-only modules here.
 */
export interface BridgeSetupInfo {
  url: string;
  /** One-line hint shown next to the credential field, in English, Simplified Chinese, and German. */
  hint: Record<'en' | 'zh-CN' | 'de', string>;
  /** Short instructions on how to obtain the credential (plain text, no HTML). */
  instructions: Record<'en' | 'zh-CN' | 'de', string>;
}

export const BRIDGE_SETUP: Record<string, BridgeSetupInfo> = {
  discord: {
    url: 'https://discord.com/developers/applications',
    hint: {
      en: 'Create an application → Bot → Reset Token. Enable Message Content Intent. Grant View Channels, Send Messages, and Read Message History. Automatic channel creation needs Manage Channels; compact mode also needs Create Public Threads and Send Messages in Threads.',
      'zh-CN': '创建应用 → Bot → 重置 Token。启用 Message Content Intent。授予查看频道、发送消息和读取消息历史权限。自动创建频道需要「管理频道」；紧凑模式还需要「创建公共帖子」和「在帖子中发送消息」。',
      de: 'Anwendung erstellen → Bot → Token zurücksetzen. Message Content Intent aktivieren. View Channels, Send Messages und Read Message History gewähren. Automatische Kanalerstellung benötigt Manage Channels; der kompakte Modus außerdem Create Public Threads und Send Messages in Threads.',
    },
    instructions: {
      en: 'Go to discord.com/developers/applications → New Application → Bot → Reset Token. Enable Message Content Intent. Invite the bot using the OAuth2 URL Generator with the bot scope and View Channels, Send Messages, and Read Message History. Add Manage Channels to create channels named after conversations or projects. Compact mode requires Create Public Threads and Send Messages in Threads; reopening a locked, archived thread also requires Manage Threads. Embed Links enables colored message cards; labeled text is used otherwise.',
      'zh-CN': '前往 discord.com/developers/applications → 新建应用 → Bot → 重置 Token。启用 Message Content Intent。使用 OAuth2 URL 生成器邀请 Bot，选择 bot 作用域及查看频道、发送消息和读取消息历史权限。如需按对话或项目名创建频道，授予「管理频道」。紧凑模式需要「创建公共帖子」和「在帖子中发送消息」；重新打开已锁定并归档的 thread 还需要「管理帖子」。「嵌入链接」用于显示彩色信息卡，缺少时使用分类文本。',
      de: 'Gehe zu discord.com/developers/applications → Neue Anwendung → Bot → Token zurücksetzen. Message Content Intent aktivieren. Bot über den OAuth2-URL-Generator mit dem Scope bot und View Channels, Send Messages sowie Read Message History einladen. Manage Channels erlaubt Kanäle mit Unterhaltungs- oder Projektnamen. Der kompakte Modus erfordert Create Public Threads und Send Messages in Threads; zum erneuten Öffnen gesperrter, archivierter Threads ist außerdem Manage Threads erforderlich. Embed Links ermöglicht farbige Karten; andernfalls wird beschrifteter Text verwendet.',
    },
  },
  slack: {
    url: 'https://api.slack.com/apps',
    hint: {
      en: 'Create an app → OAuth & Permissions → Bot Token Scopes: channels:history, chat:write → Install to workspace → copy Bot User OAuth Token.',
      'zh-CN': '创建应用 → OAuth & Permissions → Bot Token 权限：channels:history、chat:write → 安装到工作区 → 复制 Bot User OAuth Token。',
      de: 'App erstellen → OAuth & Permissions → Bot Token Scopes: channels:history, chat:write → Im Workspace installieren → Bot User OAuth Token kopieren.',
    },
    instructions: {
      en: 'Go to api.slack.com/apps → Create New App → OAuth & Permissions → add Bot Token Scopes: channels:history and chat:write → Install to workspace → copy the Bot User OAuth Token.',
      'zh-CN': '前往 api.slack.com/apps → 创建新应用 → OAuth & Permissions → 添加 Bot Token 权限范围：channels:history 和 chat:write → 安装到工作区 → 复制 Bot User OAuth Token。',
      de: 'Gehe zu api.slack.com/apps → Neue App erstellen → OAuth & Permissions → Bot Token Scopes hinzufügen: channels:history und chat:write → Im Workspace installieren → Bot User OAuth Token kopieren.',
    },
  },
  teams: {
    url: 'https://learn.microsoft.com/graph/auth/',
    hint: {
      en: 'Obtain a Microsoft Graph access token with ChannelMessage.Read.All and ChannelMessage.Send permissions.',
      'zh-CN': '获取 Microsoft Graph 访问令牌，需具备 ChannelMessage.Read.All 和 ChannelMessage.Send 权限。',
      de: 'Microsoft-Graph-Zugriffstoken mit den Berechtigungen ChannelMessage.Read.All und ChannelMessage.Send abrufen.',
    },
    instructions: {
      en: 'Register an app in the Azure portal → API Permissions → Microsoft Graph → Delegated: ChannelMessage.Read.All, ChannelMessage.Send → acquire a token for the user or service account.',
      'zh-CN': '在 Azure 门户中注册应用 → API 权限 → Microsoft Graph → 委托权限：ChannelMessage.Read.All、ChannelMessage.Send → 为用户或服务账户获取访问令牌。',
      de: 'App im Azure-Portal registrieren → API-Berechtigungen → Microsoft Graph → Delegiert: ChannelMessage.Read.All, ChannelMessage.Send → Token für Benutzer oder Dienstkonto abrufen.',
    },
  },
  'teams-webhook': {
    url: 'https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook',
    hint: {
      en: 'Create an Incoming Webhook connector in a Teams channel → copy the webhook URL into an environment variable.',
      'zh-CN': '在 Teams 频道中创建传入 Webhook 连接器 → 将 Webhook URL 复制到环境变量中。',
      de: 'Eingehenden Webhook-Connector in einem Teams-Kanal erstellen → Webhook-URL in eine Umgebungsvariable kopieren.',
    },
    instructions: {
      en: 'In Microsoft Teams: open a channel → Connectors → Incoming Webhook → copy the URL. Store it in the environment variable referenced in the credential field.',
      'zh-CN': '在 Microsoft Teams 中：打开频道 → 连接器 → 传入 Webhook → 复制 URL。将其存储在凭据字段所引用的环境变量中。',
      de: 'In Microsoft Teams: Kanal öffnen → Connectors → Incoming Webhook → URL kopieren. In der Umgebungsvariable speichern, die im Anmeldedatenfeld angegeben ist.',
    },
  },
};
