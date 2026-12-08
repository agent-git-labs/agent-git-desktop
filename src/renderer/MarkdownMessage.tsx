import { memo, useMemo, type MouseEvent } from 'react';
import DOMPurify from 'dompurify';
import { Marked, Renderer } from 'marked';
import { isAllowedMessageHref } from './markdownLinks';
import './MarkdownMessage.css';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const renderer = new Renderer();
// Raw HTML is displayed as text. Images remain links until explicitly opened.
renderer.html = ({ text }) => escapeHtml(text);
renderer.link = function ({ href, title, tokens }) {
  const label = this.parser.parseInline(tokens);
  return isAllowedMessageHref(href) ? `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${label}</a>` : label;
};
renderer.image = ({ href, text }) => isAllowedMessageHref(href) ? `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>` : escapeHtml(text);
const renderTable = renderer.table;
renderer.table = function (token) { return `<div class="markdown-table">${renderTable.call(this, token)}</div>`; };
const markdown = new Marked({ renderer, gfm: true, breaks: true });

export const MarkdownMessage = memo(function MarkdownMessage({ text, onOpenLink }: { text: string; onOpenLink: (href: string) => void }) {
  const html = useMemo(() => DOMPurify.sanitize(markdown.parse(text, { async: false }), {
    ALLOWED_TAGS: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'a', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'input'],
    ALLOWED_ATTR: ['href', 'title', 'class', 'start', 'align', 'type', 'checked', 'disabled'],
    ALLOWED_URI_REGEXP: /^(?:(?![a-z][a-z\d+.-]*:)|https:\/\/|[^/:]+\.[^/:]+:[1-9]\d*(?::[1-9]\d*)?$)/i,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  }), [text]);
  const handleLink = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = event.target instanceof Element ? event.target.closest('a') : null;
    if (!anchor || !event.currentTarget.contains(anchor)) return;
    event.preventDefault();
    if (event.type === 'click') {
      const href = anchor.getAttribute('href');
      if (href && isAllowedMessageHref(href)) onOpenLink(href);
    }
  };
  return <div className="message-content markdown-message" data-part="markdown-message" onClick={handleLink} onAuxClick={handleLink} dangerouslySetInnerHTML={{ __html: html }} />;
});
