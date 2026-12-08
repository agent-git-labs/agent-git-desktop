import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { docsPages } from './docs-content.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const base = '/agent-git-desktop/';
const origin = `https://agent-git-labs.github.io${base}`;
const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' })[entity]).replace(/\s+/g, ' ').trim();
const groups = [...new Set(docsPages.map(page => page.group))];
const pageHref = slug => `${base}docs/${slug}/`;
const searchIcon = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
const nav = current => groups.map(group => `<div class="nav-group"><p>${escape(group)}</p>${docsPages.filter(page => page.group === group).map(page => `<a href="${pageHref(page.slug)}"${page.slug === current ? ' aria-current="page"' : ''}>${escape(page.title)}</a>`).join('')}</div>`).join('');
const pageLink = (page, direction) => page ? `<a class="adjacent-page ${direction}" href="${pageHref(page.slug)}"><span>${direction === 'previous' ? '← Previous' : 'Next →'}</span><strong>${escape(page.title)}</strong></a>` : '<span></span>';

function render(page, index) {
  const permalink = `${origin}docs/${page.slug}/`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#202125"><meta name="description" content="${escape(page.description)}">
  <meta property="og:title" content="${escape(page.title)} — Agent Git Docs"><meta property="og:description" content="${escape(page.description)}">
  <meta property="og:type" content="article"><meta property="og:url" content="${permalink}">
  <meta property="og:image" content="${origin}assets/social.png"><meta name="twitter:card" content="summary_large_image">
  <title>${escape(page.title)} — Agent Git Docs</title><link rel="canonical" href="${permalink}">
  <link rel="icon" type="image/svg+xml" href="${base}assets/icon.svg"><link rel="stylesheet" href="${base}docs.css">
  <script src="${base}docs.js" defer></script>
</head>
<body data-search-url="${base}docs/search.json">
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="docs-header">
    <a class="docs-brand" href="${base}" aria-label="Agent Git home"><img src="${base}assets/mark.svg" width="30" height="30" alt=""><span>agent<span class="brand-light">git</span><b>.</b></span></a>
    <a class="docs-label" href="${pageHref('overview')}">Documentation</a>
    <button class="search-trigger" type="button" aria-haspopup="dialog">${searchIcon}<span>Search documentation</span><kbd>⌘ K</kbd></button>
    <nav aria-label="Main navigation"><a class="header-github" href="https://github.com/agent-git-labs/agent-git-desktop">GitHub <span aria-hidden="true">↗</span></a><a class="get-app" href="${base}#download">Get Agent Git <span aria-hidden="true">↗</span></a></nav>
  </header>
  <div class="mobile-docs-bar"><button id="sidebar-toggle" aria-expanded="false" aria-controls="docs-sidebar" type="button"><span aria-hidden="true">☰</span> ${escape(page.group)}</button><a href="#page-toc">On this page ↓</a></div>
  <div class="sidebar-backdrop" hidden></div>
  <div class="docs-layout">
    <aside class="docs-sidebar" id="docs-sidebar" aria-label="Documentation navigation"><div class="sidebar-top"><span>DOCUMENTATION</span><button class="sidebar-close" aria-label="Close navigation" type="button">×</button></div><nav>${nav(page.slug)}</nav><a class="sidebar-home" href="${base}">← Back to Agent Git</a></aside>
    <main id="main" class="doc-main" tabindex="-1">
      <div class="article-eyebrow"><span>${escape(page.group)}</span><button id="copy-page" class="copy-page" type="button" aria-label="Copy page as text">Copy page <span aria-hidden="true">⧉</span></button></div>
      <article id="doc-article"><header class="article-header"><h1>${escape(page.title)}</h1><p class="article-description">${escape(page.description)}</p></header>
      ${page.sections.map(section => `<section class="doc-section" aria-labelledby="${escape(section.id)}"><h2 id="${escape(section.id)}"><a href="#${escape(section.id)}">${escape(section.title)}<span class="heading-anchor" aria-hidden="true">#</span></a></h2>${section.html}</section>`).join('\n')}
      </article>
      <nav class="adjacent-pages" aria-label="Previous and next pages">${pageLink(docsPages[index - 1], 'previous')}${pageLink(docsPages[index + 1], 'next')}</nav>
      <footer class="article-footer"><span>Agent Git · Made for the way you work.</span><a href="https://github.com/agent-git-labs/agent-git-desktop/blob/main/website/docs-content.mjs">Edit this page ↗</a></footer>
    </main>
    <aside class="page-toc" id="page-toc" aria-label="On this page"><p>On this page</p><nav>${page.sections.map(section => `<a href="#${escape(section.id)}">${escape(section.title)}</a>`).join('')}</nav><div class="toc-help"><span>A good place to start.</span><a href="${pageHref('quickstart')}">Your first conversation ↗</a></div></aside>
  </div>
  <dialog id="search-dialog" aria-labelledby="search-title"><h2 class="sr-only" id="search-title">Search documentation</h2><div class="search-input-row">${searchIcon}<input id="search-input" type="search" placeholder="Find something in the docs…" autocomplete="off" spellcheck="false" aria-label="Search documentation" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="search-results"><button id="search-close" type="button" aria-label="Close search"><kbd>Esc</kbd></button></div><p id="search-status" role="status" aria-live="polite">Start typing to search the documentation.</p><ul id="search-results" role="listbox" aria-label="Search results"></ul><footer class="search-footer"><span><kbd>↑</kbd><kbd>↓</kbd> to navigate</span><span><kbd>↵</kbd> to open</span></footer></dialog>
  <div id="copy-status" class="sr-only" role="status" aria-live="polite"></div>
</body></html>\n`;
}

const seen = new Set();
for (const [index, page] of docsPages.entries()) {
  if (!/^[a-z0-9-]+$/.test(page.slug) || seen.has(page.slug)) throw new Error(`Invalid or duplicate page slug: ${page.slug}`);
  seen.add(page.slug);
  if (page.sections.some(section => !/^[a-z0-9-]+$/.test(section.id)) || new Set(page.sections.map(section => section.id)).size !== page.sections.length) throw new Error(`Invalid section IDs: ${page.slug}`);
  const directory = join(root, 'docs', page.slug);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'index.html'), render(page, index));
}
if (!seen.has('overview')) throw new Error('The documentation needs an overview page.');
await writeFile(join(root, 'docs/index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=./overview/"><link rel="canonical" href="${origin}docs/overview/"><title>Agent Git Documentation</title></head><body><p><a href="./overview/">Open the Agent Git documentation →</a></p></body></html>\n`);
await writeFile(join(root, 'docs/search.json'), JSON.stringify(docsPages.map(page => ({ title: page.title, description: page.description, group: page.group, url: pageHref(page.slug), body: page.sections.map(section => `${section.title} ${plain(section.html)}`).join(' ') }))));
await writeFile(join(root, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${['', ...docsPages.map(page => `docs/${page.slug}/`)].map(path => `  <url><loc>${origin}${path}</loc></url>`).join('\n')}\n</urlset>\n`);
await writeFile(join(root, '.nojekyll'), '');
const homepage = await readFile(join(root, 'index.html'), 'utf8');
if (!homepage.includes('<html')) throw new Error('The homepage is missing.');
console.log(`Generated ${docsPages.length} documentation pages and the search index in website/.`);
