(() => {
  const dialog = document.querySelector('#search-dialog');
  const input = document.querySelector('#search-input');
  const results = document.querySelector('#search-results');
  const status = document.querySelector('#search-status');
  let searchIndex;
  let selected = -1;
  let returnFocus;
  let searchRequest;

  async function loadSearch() {
    if (searchIndex) return searchIndex;
    if (!searchRequest) searchRequest = fetch(document.body.dataset.searchUrl).then(response => {
      if (!response.ok) throw new Error('Search index unavailable.');
      return response.json();
    }).then(data => {
      if (!Array.isArray(data)) throw new Error('Invalid search index.');
      searchIndex = data;
      return data;
    }).catch(error => { searchRequest = undefined; throw error; });
    return searchRequest;
  }

  async function openSearch() {
    returnFocus = document.activeElement;
    if (!dialog.open) dialog.showModal();
    input.focus();
    try { await loadSearch(); renderResults(); }
    catch { status.textContent = 'Search could not load. Use the documentation navigation or try again.'; }
  }

  function selectResult(index) {
    const options = [...results.querySelectorAll('[role="option"]')];
    selected = options.length ? (index + options.length) % options.length : -1;
    options.forEach((option, position) => option.setAttribute('aria-selected', String(position === selected)));
    if (selected >= 0) {
      input.setAttribute('aria-activedescendant', options[selected].id);
      options[selected].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }

  function renderResults() {
    results.replaceChildren();
    selected = -1;
    input.removeAttribute('aria-activedescendant');
    const query = input.value.trim().toLowerCase();
    if (!query) { status.textContent = 'Start typing to search the documentation.'; return; }
    if (!searchIndex) { status.textContent = 'Loading documentation…'; return; }
    const words = query.split(/\s+/);
    const matches = searchIndex.map(page => {
      const title = page.title.toLowerCase(), description = page.description.toLowerCase(), body = page.body.toLowerCase();
      const combined = `${title} ${description} ${body}`;
      const score = words.every(word => combined.includes(word)) ? words.reduce((total, word) => total + (title.includes(word) ? 12 : 0) + (description.includes(word) ? 4 : 0) + (body.includes(word) ? 1 : 0), 0) : 0;
      return { page, score };
    }).filter(match => match.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
    status.textContent = matches.length ? `${matches.length} ${matches.length === 1 ? 'result' : 'results'} for “${input.value.trim()}”` : `No results for “${input.value.trim()}”. Try “Discord”, “worktree”, or “approval”.`;
    matches.forEach(({ page }, index) => {
      const row = document.createElement('li'); row.id = `search-result-${index}`; row.setAttribute('role', 'option'); row.setAttribute('aria-selected', 'false');
      const link = document.createElement('a');
      const destination = new URL(page.url, location.href);
      if (destination.origin !== location.origin) return;
      link.href = destination.href; link.tabIndex = -1;
      const title = document.createElement('p'); title.className = 'result-title'; title.append(document.createTextNode(page.title));
      const group = document.createElement('span'); group.className = 'result-group'; group.textContent = page.group; title.append(group);
      const snippet = document.createElement('p'); snippet.className = 'result-snippet';
      let text = page.description;
      if (!words.some(word => text.toLowerCase().includes(word))) {
        const first = page.body.toLowerCase().indexOf(words[0]);
        const start = Math.max(0, first - 55);
        text = `${start ? '…' : ''}${page.body.slice(start, start + 175)}${page.body.length > start + 175 ? '…' : ''}`;
      }
      snippet.textContent = text;
      link.append(title, snippet); row.append(link); results.append(row);
      row.addEventListener('pointermove', () => selectResult(index));
    });
    selectResult(0);
  }

  document.querySelectorAll('.search-trigger').forEach(button => button.addEventListener('click', openSearch));
  document.querySelector('#search-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => returnFocus?.focus());
  dialog.addEventListener('click', event => { if (event.target === dialog) { const box = dialog.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close(); } });
  input.addEventListener('input', renderResults);
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dialog.close(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); selectResult(selected + (event.key === 'ArrowDown' ? 1 : -1)); }
    if (event.key === 'Enter' && selected >= 0) { event.preventDefault(); results.children[selected]?.querySelector('a')?.click(); }
  });
  document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); dialog.open ? dialog.close() : openSearch(); }
  });

  const sidebar = document.querySelector('#docs-sidebar');
  const toggle = document.querySelector('#sidebar-toggle');
  const backdrop = document.querySelector('.sidebar-backdrop');
  function setSidebar(open) {
    sidebar.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    backdrop.hidden = !open;
    document.body.style.overflow = open ? 'hidden' : '';
    if (open) sidebar.querySelector('.sidebar-close').focus();
  }
  toggle.addEventListener('click', () => setSidebar(toggle.getAttribute('aria-expanded') !== 'true'));
  sidebar.querySelector('.sidebar-close').addEventListener('click', () => { setSidebar(false); toggle.focus(); });
  backdrop.addEventListener('click', () => setSidebar(false));
  document.addEventListener('keydown', event => {
    if (!sidebar.classList.contains('is-open')) return;
    if (event.key === 'Escape') { setSidebar(false); toggle.focus(); }
    if (event.key === 'Tab') {
      const focusable = [...sidebar.querySelectorAll('a,button')];
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  matchMedia('(min-width:761px)').addEventListener('change', event => { if (event.matches) setSidebar(false); });

  async function copyText(text, button) {
    const original = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      document.querySelector('#copy-status').textContent = 'Copied to clipboard.';
    } catch {
      button.textContent = 'Select to copy';
      document.querySelector('#copy-status').textContent = 'Clipboard access is unavailable. Select the text and copy it manually.';
    }
    setTimeout(() => { button.textContent = original; }, 2000);
  }
  document.querySelectorAll('pre').forEach(pre => {
    const wrapper = document.createElement('div'); wrapper.className = 'code-wrap'; pre.before(wrapper); wrapper.append(pre);
    const button = document.createElement('button'); button.type = 'button'; button.className = 'copy-code'; button.textContent = 'Copy'; button.setAttribute('aria-label', 'Copy code');
    button.addEventListener('click', () => copyText(pre.textContent, button)); wrapper.append(button);
  });
  document.querySelector('#copy-page').addEventListener('click', event => {
    const clone = document.querySelector('#doc-article').cloneNode(true);
    clone.querySelectorAll('button,.heading-anchor').forEach(element => element.remove());
    clone.querySelectorAll('h1,h2,h3').forEach(heading => { heading.textContent = `${'#'.repeat(Number(heading.tagName.slice(1)))} ${heading.textContent}`; });
    clone.querySelectorAll('pre').forEach(pre => { pre.textContent = `\n\x60\x60\x60\n${pre.textContent}\n\x60\x60\x60\n`; });
    clone.querySelectorAll('p,li,h1,h2,h3,pre,section').forEach(element => element.append(document.createTextNode('\n\n')));
    copyText(clone.textContent.replace(/\n{3,}/g, '\n\n').trim(), event.currentTarget);
  });
  document.querySelectorAll('.doc-section table').forEach(table => { const wrapper = document.createElement('div'); wrapper.className = 'table-scroll'; wrapper.tabIndex = 0; wrapper.setAttribute('role', 'region'); wrapper.setAttribute('aria-label', 'Scrollable reference table'); table.before(wrapper); wrapper.append(table); });

  const headings = [...document.querySelectorAll('.doc-section h2')];
  const tocLinks = [...document.querySelectorAll('.page-toc nav a')];
  function updateToc() {
    let active = headings[0];
    for (const heading of headings) { if (heading.getBoundingClientRect().top <= 160) active = heading; }
    tocLinks.forEach(link => { if (link.hash === `#${active?.id}`) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current'); });
  }
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(updateToc, { rootMargin: '-100px 0px -60% 0px', threshold: [0, 1] });
    headings.forEach(heading => observer.observe(heading));
  }
  updateToc();
})();
