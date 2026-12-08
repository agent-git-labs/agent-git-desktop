import type { Repository } from '../shared/types';

export type MessageLink = { kind: 'external'; url: string } | { kind: 'file'; path: string; line?: number; column?: number };

export function isAllowedMessageHref(href: string): boolean {
  if (!href || /[\u0000-\u001f\u007f\\]/.test(href) || href !== href.trim() || href.startsWith('//') || href.startsWith('#')) return false;
  if (/^https:/i.test(href)) {
    try {
      const url = new URL(href);
      return /^https:\/\//i.test(href) && !!url.hostname && !url.username && !url.password;
    } catch { return false; }
  }
  // A root-level filename with a line suffix can otherwise resemble a URI scheme.
  if (/^[^/:]+\.[^/:]+:[1-9]\d*(?::[1-9]\d*)?$/.test(href)) return true;
  return !/^[a-z][a-z\d+.-]*:/i.test(href);
}

export function resolveMessageLink(href: string, repo: Pick<Repository, 'path' | 'repositoryPath'>): MessageLink | null {
  if (!isAllowedMessageHref(href)) return null;
  if (/^https:/i.test(href)) return { kind: 'external', url: href };
  const location = href.match(/(?::(-?\d+)(?::(-?\d+))?|#L(-?\d+)(?:C(-?\d+)|-L(-?\d+))?)$/);
  if (location?.slice(1).some(value => value !== undefined && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))))) return null;
  let file = location ? href.slice(0, location.index) : href;
  try { file = decodeURIComponent(file); } catch { return null; }
  if (!isAllowedMessageHref(file) || /^https:/i.test(file)) return null;
  if (file.startsWith('/')) {
    const roots = [repo.path, repo.repositoryPath].filter((root): root is string => !!root).map(root => root.replace(/\/+$/, '')).sort((a, b) => b.length - a.length);
    const root = roots.find(root => file.startsWith(`${root}/`));
    if (!root) return null;
    file = file.slice(root.length + 1);
  }
  const parts = file.split('/');
  if (parts.some(part => part === '..' || part.toLowerCase() === '.git')) return null;
  file = parts.filter(part => part && part !== '.').join('/');
  // The file preview reader validates existence and symbolic links. Generated files may be absent from the Git snapshot.
  if (!file) return null;
  const line = location ? Number(location[1] ?? location[3]) : undefined;
  const column = location?.[2] || location?.[4] ? Number(location[2] ?? location[4]) : undefined;
  return { kind: 'file', path: file, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) };
}
