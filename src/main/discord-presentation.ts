import type { DiscordMessageStyle, DiscordTranscriptEntry } from '../shared/bridge-types';
import { getLocale } from './i18n';

export interface DiscordMessageEmbed {
  title: string;
  color: number;
  description?: string;
}

/** REST payload shared by new messages and edits, including explicit clearing of old cards. */
export interface DiscordMessagePayload {
  content: string;
  embeds: DiscordMessageEmbed[];
  allowed_mentions: { parse: []; replied_user: false };
  components: { type: 1; components: { type: 2; style: number; label: string; custom_id: string; disabled?: boolean }[] }[];
}

const colors: Record<DiscordMessageStyle, number> = {
  progress: 0x3498db, reply: 0x2ecc71, tool: 0x95a5a6, question: 0xf39c12,
  approval: 0xf39c12, error: 0xe74c3c, user: 0x9b59b6, notice: 0x95a5a6, status: 0x3498db,
};

const labels = {
  en: {
    styles: { progress: 'Progress', reply: 'Reply', tool: 'Tool call', question: 'Question', approval: 'Approval', error: 'Error', user: 'You', notice: 'Notice', status: 'Status' },
    statuses: { running: 'Running', completed: 'Completed', failed: 'Failed', pending: 'Waiting for you', resolved: 'Resolved' },
    toolControls: { expand: 'Expand details', collapse: 'Collapse', previous: 'Previous', next: 'Next' },
  },
  'zh-CN': {
    styles: { progress: '进展', reply: '回复', tool: '工具调用', question: '需要你回复', approval: '执行确认', error: '错误', user: '你', notice: '通知', status: '状态' },
    statuses: { running: '执行中', completed: '已完成', failed: '失败', pending: '等待确认', resolved: '已处理' },
    toolControls: { expand: '展开详情', collapse: '收起', previous: '上一页', next: '下一页' },
  },
  de: {
    styles: { progress: 'Fortschritt', reply: 'Antwort', tool: 'Werkzeugaufruf', question: 'Rückfrage', approval: 'Freigabe', error: 'Fehler', user: 'Du', notice: 'Hinweis', status: 'Status' },
    statuses: { running: 'Wird ausgeführt', completed: 'Abgeschlossen', failed: 'Fehlgeschlagen', pending: 'Wartet auf deine Antwort', resolved: 'Erledigt' },
    toolControls: { expand: 'Details anzeigen', collapse: 'Einklappen', previous: 'Zurück', next: 'Weiter' },
  },
};

/** Discord counts UTF-16 units; leave a complete surrogate pair on the next fragment. */
function safeEnd(text: string, end: number): number {
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end]) ? end - 1 : end;
}

function shortTitle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, safeEnd(text, limit - 1))}…`;
}

/** Prefer paragraph and line boundaries, while retaining every character in the original text. */
function fragments(text: string, limit: number): string[] {
  if (!text) return [''];
  const result: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const minimum = start + Math.floor(limit / 2);
      const paragraph = text.lastIndexOf('\n\n', end - 2);
      const line = text.lastIndexOf('\n', end - 1);
      if (paragraph >= minimum) end = paragraph + 2;
      else if (line >= minimum) end = line + 1;
      end = safeEnd(text, end);
    }
    result.push(text.slice(start, end)); start = end;
  }
  return result;
}

/** Present public transcript entries without changing their body or creating interactive approvals. */
export function discordMessagePayloads(entry: DiscordTranscriptEntry, embeds = true): DiscordMessagePayload[] {
  const copy = labels[getLocale()];
  const fallback: DiscordMessageStyle = entry.role === 'assistant' ? 'reply' : entry.role === 'tool' ? 'tool' : entry.role === 'user' ? 'user' : 'status';
  const style = entry.style && Object.hasOwn(colors, entry.style) ? entry.style : fallback;
  const detail = entry.title?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const status = entry.status ? copy.statuses[entry.status] : undefined;
  const base = copy.styles[style], suffix = status ? ` · ${status}` : '';
  const title = `${base}${detail && detail !== base ? ` · ${shortTitle(detail, 256 - base.length - suffix.length - 3)}` : ''}${suffix}`;
  const heading = `**${title.replace(/([\\*_`~|])/g, '\\$1')}**`;
  const color = entry.status === 'failed' ? colors.error : entry.status === 'resolved' && (style === 'approval' || style === 'question') ? colors.notice : colors[style];
  return fragments(entry.text, embeds ? 4096 : 2000 - heading.length - 1).map(body => ({
    content: embeds ? heading : `${heading}${body ? `\n${body}` : ''}`,
    embeds: embeds ? [{ title, color, ...(body ? { description: body } : {}) }] : [],
    allowed_mentions: { parse: [], replied_user: false },
    components: [],
  }));
}

export function discordToolControlLabels(): { expand: string; collapse: string; previous: string; next: string } {
  return { ...labels[getLocale()].toolControls };
}

function toolSummary(entry: DiscordTranscriptEntry): string {
  const title = entry.title?.trim();
  const lines = entry.text.split(/\r?\n/).map(line => line.trim()).filter(line => line && line !== title && !(entry.status && line.toLowerCase() === `status: ${entry.status}`));
  const summary = lines.slice(0, 3).join('\n');
  return shortTitle(lines.length > 3 ? `${summary}\n…` : summary, 240);
}

/** Keep one tool card in the channel; expansion pages retain its complete original details. */
export function discordToolMessagePayload(entry: DiscordTranscriptEntry, embeds = true, expanded = false, page = 0): { payload: DiscordMessagePayload; page: number; pages: number } {
  const payloads = discordMessagePayloads(entry, embeds), pages = payloads.length;
  if (!expanded && entry.role === 'tool') return { payload: discordMessagePayloads({ ...entry, text: toolSummary(entry) }, embeds)[0], page: 0, pages };
  const selected = Math.max(0, Math.min(pages - 1, Number.isNaN(page) ? 0 : Math.floor(page)));
  return { payload: payloads[selected], page: selected, pages };
}
