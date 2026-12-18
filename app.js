/* global window, document, fetch, FormData, AbortController, history, location, navigator, URL, ResizeObserver, setTimeout, clearTimeout */
(() => {
  'use strict';

  const API_URL = 'https://codes.thisisnotawebsitedotcom.com/';
  const SITE_URL = 'https://thisisnotawebsitedotcom.com/';

  const FEATURED = [
    { id: 'axolotl', note: 'The simplest kind of answer: plain text.' },
    { id: 'billcipher', note: 'One of the redirect-only link codes.' },
    { id: 'naitsuaf', note: 'The interactive soul contract (live HTML).' },
    { id: 'valliscineris', note: 'A full video response (live fetch).' },
    { id: 'blacksheep', note: 'A fill-in-the-blank game, stored offline.' },
    { id: 'wipbill', note: 'A backstage code. Watch the mode switch.' },
  ];

  const SHORT_KIND = {
    text: 'TEXT',
    links: 'LINK',
    image: 'IMAGE',
    video: 'VIDEO',
    audio: 'AUDIO',
    html: 'HTML',
    file: 'FILE',
  };

  const state = {
    catalog: null,
    codes: [],
    byId: new Map(),
    mode: 'frontstage',
    filter: 'all',
    query: '',
    queryRaw: '',
    filtered: [],
    selectedId: null,
    offlineCount: 0,
    token: 0,
    liveCache: new Map(),
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  // ------------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------------

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[char]));
  }

  function normalizeCode(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9?∞§]/g, '');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function formatFirstSeen(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'Unknown';
    try {
      return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (err) {
      return 'Unknown';
    }
  }

  function prettyUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.replace(/^www\./, '');
      const path = url.pathname === '/' ? '' : url.pathname;
      return host + path + url.search + url.hash;
    } catch (err) {
      return rawUrl;
    }
  }

  function hostOf(rawUrl) {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./, '');
    } catch (err) {
      return 'external link';
    }
  }

  function searchTextFor(entry) {
    if (!entry._search) {
      entry._search = normalizeCode([
        entry.code,
        entry.id,
        entry.text || '',
        entry.hint || '',
        entry.preview || '',
        ...(entry.links || []),
      ].join(' '));
    }
    return entry._search;
  }

  function showToast(message) {
    const toast = $('#toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.remove('is-visible'), 1900);
  }

  async function copyText(text, label) {
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      showToast(`${label} copied`);
    } catch (err) {
      showToast('Copy failed — select the text manually');
    }
  }

  // ------------------------------------------------------------------------
  // Routing
  // ------------------------------------------------------------------------

  function idFromHash() {
    const match = location.hash.match(/^#code\/(.+)$/);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch (err) {
      return match[1];
    }
  }

  function routeFromLocation() {
    const id = idFromHash();
    if (id && state.byId.has(id)) {
      const entry = state.byId.get(id);
      if (entry.mode !== state.mode) {
        applyMode(entry.mode, { keepSelection: true });
        resetQuerySilent();
      }
      state.selectedId = id;
      state.token += 1;
      renderList();
      renderDetail();
      return;
    }
    if (state.selectedId !== null) {
      state.selectedId = null;
      state.token += 1;
      renderList();
      renderDetail();
    }
  }

  // ------------------------------------------------------------------------
  // Sidebar: stats, mode, filter, list
  // ------------------------------------------------------------------------

  function renderStats() {
    const total = state.catalog.meta && state.catalog.meta.total ? state.catalog.meta.total : state.codes.length;
    const stats = [
      [total, 'CODES DECRYPTED'],
      [state.codes.filter((entry) => entry.mode === 'frontstage').length, 'FRONTSTAGE'],
      [state.codes.filter((entry) => entry.mode === 'backstage').length, 'BACKSTAGE'],
      [state.offlineCount, 'READY OFFLINE'],
    ];
    $('#topStats').innerHTML = stats
      .map(([value, label]) => `<div class="top-stat"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`)
      .join('');
  }

  function applyMode(mode, { keepSelection = false } = {}) {
    state.mode = mode;
    $$('.mode-btn').forEach((btn) => {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const input = $('#codeInput');
    input.placeholder = mode === 'backstage' ? 'bill (backstage)' : 'axolotl';
    $('#modeHint').textContent = mode === 'backstage' ? 'backstage band · wip auto-prefixed' : 'frontstage band';

    const current = state.selectedId ? state.byId.get(state.selectedId) : null;
    if (!keepSelection && current && current.mode !== mode) {
      state.selectedId = null;
      state.token += 1;
      history.replaceState(null, '', location.pathname + location.search);
      renderDetail();
    }
    renderList();
  }

  function kindMatchesFilter(entry, filter) {
    if (filter === 'all') return true;
    if (filter === 'media') return ['image', 'video', 'audio'].includes(entry.kind);
    return entry.kind === filter;
  }

  function matchesFilter(entry) {
    if (entry.mode !== state.mode) return false;
    if (!kindMatchesFilter(entry, state.filter)) return false;
    if (!state.query) return true;
    return searchTextFor(entry).includes(state.query);
  }

  function renderList() {
    const list = $('#codeList');
    if (!list) return;
    const modeCodes = state.codes.filter((entry) => entry.mode === state.mode);
    const filtered = modeCodes.filter(matchesFilter);
    state.filtered = filtered;
    const narrowed = Boolean(state.query) || state.filter !== 'all';
    $('#listCount').textContent = narrowed
      ? `${filtered.length} of ${modeCodes.length} codes`
      : `${modeCodes.length} codes`;

    if (!filtered.length) {
      list.innerHTML = `<li class="empty">No ${escapeHtml(state.mode)} code matches “${escapeHtml(state.queryRaw || state.query)}”.<br />Try another search or press RESET.</li>`;
      return;
    }

    list.innerHTML = filtered.map((entry) => {
      const active = entry.id === state.selectedId;
      const kind = escapeHtml(entry.kind);
      const shortKind = escapeHtml(SHORT_KIND[entry.kind] || entry.kind);
      return `<li>
        <button type="button" class="code-row${active ? ' is-active' : ''}" data-id="${escapeHtml(entry.id)}" title="Decode ${escapeHtml(entry.code)}">
          <span class="row-code">${escapeHtml(entry.code.toUpperCase())}</span>
          <span class="row-kind kind-${kind}">${shortKind}</span>
          <span class="row-preview">${escapeHtml(entry.preview || '')}</span>
        </button>
      </li>`;
    }).join('');
  }

  function setFilter(filter) {
    state.filter = filter;
    $$('#filters .filter').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.filter === filter));
    renderList();
  }

  function resetQuerySilent() {
    const input = $('#codeInput');
    if (input) input.value = '';
    state.query = '';
    state.queryRaw = '';
  }

  function resetView() {
    resetQuerySilent();
    state.selectedId = null;
    state.token += 1;
    state.filter = 'all';
    $$('#filters .filter').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.filter === 'all'));
    history.replaceState(null, '', location.pathname + location.search);
    renderList();
    renderDetail();
    const input = $('#codeInput');
    if (input) input.focus();
  }

  function openRandom() {
    const pool = state.filtered.length ? state.filtered : state.codes.filter((entry) => entry.mode === state.mode);
    if (!pool.length) return;
    const entry = pool[Math.floor(Math.random() * pool.length)];
    resetQuerySilent();
    selectEntry(entry.id, { pushHistory: true });
  }

  // ------------------------------------------------------------------------
  // Selecting + decoding codes
  // ------------------------------------------------------------------------

  function selectEntry(id, { pushHistory = true } = {}) {
    const entry = state.byId.get(id);
    if (!entry) return;
    if (entry.mode !== state.mode) {
      applyMode(entry.mode, { keepSelection: true });
      resetQuerySilent();
    }
    if (!kindMatchesFilter(entry, state.filter)) {
      state.filter = 'all';
      $$('#filters .filter').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.filter === 'all'));
    }
    state.selectedId = id;
    if (pushHistory) {
      const hash = `#code/${encodeURIComponent(id)}`;
      if (location.hash !== hash) history.pushState({ id }, '', hash);
    }
    renderList();
    renderDetail();
    scrollActiveRowIntoList();
    if (window.matchMedia('(max-width: 960px)').matches) {
      const detail = $('#detail');
      if (detail) detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function scrollActiveRowIntoList() {
    const list = $('#codeList');
    const row = $('#codeList .code-row.is-active');
    if (!list || !row) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < listRect.top) {
      list.scrollTop -= (listRect.top - rowRect.top) + 8;
    } else if (rowRect.bottom > listRect.bottom) {
      list.scrollTop += (rowRect.bottom - listRect.bottom) + 8;
    }
  }

  function findEntryForInput(mode, norm) {
    const list = state.codes.filter((entry) => entry.mode === mode);
    const stripped = norm.replace(/^wip/, '');
    return list.find((entry) => normalizeCode(entry.code) === norm)
      || list.find((entry) => normalizeCode(entry.id) === norm)
      || (stripped !== norm ? list.find((entry) => normalizeCode(entry.code) === stripped) : null)
      || (mode === 'backstage' ? list.find((entry) => normalizeCode(entry.id) === `wip${norm}`) : null);
  }

  function decodeCurrentInput() {
    const input = $('#codeInput');
    const raw = input.value.trim();
    const norm = normalizeCode(raw);
    state.query = norm;
    state.queryRaw = raw;
    if (!norm) {
      input.focus();
      return;
    }

    let entry = findEntryForInput(state.mode, norm);
    if (!entry) {
      const otherMode = state.mode === 'frontstage' ? 'backstage' : 'frontstage';
      entry = findEntryForInput(otherMode, norm);
      if (entry) {
        applyMode(otherMode, { keepSelection: true });
        setFilter('all');
        resetQuerySilent();
        showToast(`Found in ${otherMode.toUpperCase()}`);
      }
    }

    if (!entry) {
      const candidates = state.codes
        .filter((item) => item.mode === state.mode)
        .filter((item) => kindMatchesFilter(item, state.filter))
        .filter((item) => searchTextFor(item).includes(norm));
      if (candidates.length === 1) entry = candidates[0];
    }

    if (!entry) {
      resetQuerySilent();
      showNotFound(raw, norm);
      return;
    }

    resetQuerySilent();
    selectEntry(entry.id, { pushHistory: true });
  }

  function showNotFound(raw, norm) {
    state.selectedId = null;
    state.token += 1;
    history.replaceState(null, '', location.pathname + location.search);
    const modeCodes = state.codes.filter((entry) => entry.mode === state.mode);
    const suggestions = norm
      ? modeCodes.filter((entry) => searchTextFor(entry).includes(norm)).slice(0, 6)
      : [];
    const suggestionsHtml = suggestions.length
      ? `<div class="related-block">
          <h4>CLOSE MATCHES IN ${escapeHtml(state.mode.toUpperCase())}</h4>
          <div class="link-list">
            ${suggestions.map((entry) => `<button type="button" class="starter" data-open="${escapeHtml(entry.id)}">
              <span class="starter-num">${escapeHtml((SHORT_KIND[entry.kind] || entry.kind).toUpperCase())}</span>
              <b>${escapeHtml(entry.code.toUpperCase())}</b>
              <small>${escapeHtml(entry.preview || '')}</small>
            </button>`).join('')}
          </div>
        </div>`
      : '';
    $('#detail').innerHTML = `<div class="fallback">
      <span class="tag tag-live">NO MATCH</span>
      <h3>The code service gave no answer.</h3>
      <p>“<code>${escapeHtml(raw)}</code>” is not one of the ${modeCodes.length} known ${escapeHtml(state.mode)} codes in this index. Check the spelling, try the other mode, or show the full list.</p>
      ${suggestionsHtml}
      <div class="fallback-actions">
        <button type="button" class="act-btn" data-reset-view="true">SHOW ALL CODES</button>
      </div>
    </div>`;
    renderList();
  }

  // ------------------------------------------------------------------------
  // Idle screen
  // ------------------------------------------------------------------------

  function renderIdle() {
    const starters = FEATURED.map((item, index) => {
      const entry = state.byId.get(item.id);
      if (!entry) return '';
      const badge = entry.mode === 'backstage' ? 'BACKSTAGE' : (SHORT_KIND[entry.kind] || entry.kind).toUpperCase();
      return `<button type="button" class="starter" data-open="${escapeHtml(entry.id)}">
        <span class="starter-num">${String(index + 1).padStart(2, '0')} · ${escapeHtml(badge)}</span>
        <b>${escapeHtml(entry.code.toUpperCase())}</b>
        <small>${escapeHtml(item.note)}</small>
      </button>`;
    }).join('');

    $('#detail').innerHTML = `<div class="idle">
      <div class="idle-sigil" aria-hidden="true">
        <svg viewBox="0 0 200 200" role="img">
          <circle cx="100" cy="100" r="86" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="2 7" opacity=".35"/>
          <circle cx="100" cy="100" r="74" fill="none" stroke="currentColor" stroke-width=".7" opacity=".16"/>
          <path d="M100 24 176 158H24Z" fill="rgba(255,212,71,.045)" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/>
          <path d="M100 50 151 142H49Z" fill="none" stroke="currentColor" stroke-width="1" opacity=".32"/>
          <path d="M65 96h70M68 109h64" stroke="currentColor" stroke-width="2.2" opacity=".85"/>
          <ellipse cx="100" cy="111" rx="31" ry="16" fill="#060707" stroke="currentColor" stroke-width="2.6"/>
          <circle cx="100" cy="111" r="7.5" fill="currentColor"/>
          <circle cx="100" cy="111" r="2.4" fill="#060707"/>
          <path d="M100 24V9M24 158l-9 5M176 158l9 5" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".5"/>
        </svg>
      </div>
      <p class="eyebrow">UNOFFICIAL FAN ARCHIVE · 636 CODES</p>
      <h2>The code is the key.</h2>
      <p class="idle-copy">Every known code from <em>thisisnotawebsitedotcom.com</em> is decoded here: plain text, links, interactive pages, images, videos and audio. Type a code like <code>AXOLOTL</code>, switch to <code>BACKSTAGE</code>, or pick a starting point below.</p>
      <div class="idle-starters">${starters}</div>
      <p class="idle-note">Text, links and 233 compact HTML responses are stored in this repo · large responses load on demand from the live code service</p>
    </div>`;
  }

  // ------------------------------------------------------------------------
  // Entry rendering
  // ------------------------------------------------------------------------

  function linksHtml(links, compact = false) {
    if (!Array.isArray(links) || !links.length) return '';
    return `<div class="link-list${compact ? ' compact' : ''}">${links.map((url, index) => `
      <a class="link-card" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
        <span class="link-num">${String(index + 1).padStart(2, '0')}</span>
        <span class="link-text">
          <span class="link-host">${escapeHtml(hostOf(url))}</span>
          <span class="link-path">${escapeHtml(prettyUrl(url))}</span>
        </span>
        <span class="link-arrow" aria-hidden="true">↗</span>
      </a>`).join('')}</div>`;
  }

  function loadingHtml(entry, message, detail) {
    return `<div class="loading">
      <span class="spinner" aria-hidden="true"></span>
      <span>${escapeHtml(message)}</span>
      <small>${escapeHtml(detail)}</small>
    </div>`;
  }

  function renderEntryData(entry) {
    const firstSeen = formatFirstSeen(entry.firstSeen);
    const bundled = Boolean(entry.response);
    const storage = bundled
      ? `<code>${escapeHtml(entry.response)}</code> (bundled snapshot)`
      : (['text', 'links'].includes(entry.kind)
        ? 'Decoded text stored in this repository'
        : 'Not bundled — fetched live from the code service');
    const media = Array.isArray(entry.media) ? entry.media : [];
    let mediaHtml = '';
    if (media.length) {
      const shown = media.slice(0, 20);
      const items = shown.map((item) => {
        if (item.src) {
          return `<li><a href="${escapeHtml(item.src)}" target="_blank" rel="noopener noreferrer">${escapeHtml(prettyUrl(item.src))}</a> <span>(${escapeHtml(item.type)})</span></li>`;
        }
        if (item.embedded) {
          return `<li>Embedded ${escapeHtml(item.type)} (base64, inside the response)</li>`;
        }
        return `<li>${escapeHtml(item.type)} — fetched from the code service when opened</li>`;
      });
      if (media.length > shown.length) items.push(`<li>…and ${media.length - shown.length} more in the response</li>`);
      mediaHtml = `<div class="data-block"><h4>REFERENCED MEDIA (${media.length})</h4><ul class="media-list">${items.join('')}</ul></div>`;
    }
    const excerpt = entry.kind === 'html' && entry.text && entry.text.trim()
      ? `<details class="excerpt-details">
          <summary>DECODED TEXT ${entry.text.length >= 6000 ? '(FIRST 6,000 CHARACTERS)' : ''}</summary>
          <pre>${escapeHtml(entry.text)}</pre>
        </details>`
      : '';
    return `<details class="entry-data">
      <summary>RESPONSE DATA &amp; SOURCES</summary>
      <div class="data-grid">
        <div class="data-item"><span>API code</span><code>${escapeHtml(entry.apiCode || entry.id)}</code></div>
        <div class="data-item"><span>Content type</span><code>${escapeHtml(entry.contentType || '—')}</code></div>
        <div class="data-item"><span>Response size</span><div>${escapeHtml(formatBytes(entry.bytes))}</div></div>
        <div class="data-item"><span>First seen</span><div>${escapeHtml(firstSeen)}</div></div>
        <div class="data-item"><span>Storage</span><div>${storage}</div></div>
        <div class="data-item"><span>Code service</span><div><a href="${API_URL}" target="_blank" rel="noopener noreferrer">codes.thisisnotawebsitedotcom.com</a></div></div>
        <div class="data-item"><span>SHA-256</span><code title="${escapeHtml(entry.sha256 || '')}">${escapeHtml((entry.sha256 || '').slice(0, 16))}…</code></div>
        <div class="data-item"><span>Catalog ID</span><code>${escapeHtml(entry.id)}</code></div>
      </div>
      ${mediaHtml}
      ${excerpt}
    </details>`;
  }

  function renderDetail() {
    const entry = state.selectedId ? state.byId.get(state.selectedId) : null;
    if (!entry) {
      state.token += 1;
      renderIdle();
      return;
    }
    const token = ++state.token;
    const modeTag = entry.mode === 'backstage' ? 'BACKSTAGE' : 'FRONTSTAGE';
    const originTag = entry.response
      ? '<span class="tag tag-offline">OFFLINE SNAPSHOT</span>'
      : (['text', 'links'].includes(entry.kind)
        ? '<span class="tag tag-offline">DECODED</span>'
        : '<span class="tag tag-live">LIVE FETCH</span>');
    const detail = $('#detail');
    detail.innerHTML = `<article class="entry">
      <header class="entry-head">
        <div class="entry-tags">
          <span class="tag tag-${escapeHtml(entry.mode)}">${modeTag}</span>
          <span class="tag tag-kind-${escapeHtml(entry.kind)}">${escapeHtml((entry.label || entry.kind).toUpperCase())}</span>
          ${originTag}
        </div>
        <div class="entry-title-row">
          <h2 class="entry-title">${escapeHtml(entry.code.toUpperCase())}</h2>
          <div class="entry-actions">
            <button type="button" class="act-btn" data-copy="code">COPY CODE</button>
            <button type="button" class="act-btn" data-copy="link">COPY LINK</button>
            <a class="act-btn" href="${SITE_URL}" target="_blank" rel="noopener noreferrer">ORIGINAL SITE ↗</a>
          </div>
        </div>
        ${entry.mode === 'backstage' ? `<p class="backstage-note">Backstage code. On the original site, type <code>backstage</code> to enter this mode. API code: <code>${escapeHtml(entry.id)}</code>.</p>` : ''}
      </header>
      <div class="entry-body">
        <div id="entryMount"></div>
        <div id="entryExtra"></div>
      </div>
      ${renderEntryData(entry)}
    </article>`;
    mountEntryBody(entry, token);
  }

  function mountEntryBody(entry, token) {
    const mount = $('#entryMount');
    const extra = $('#entryExtra');
    if (!mount || !extra) return;

    if (entry.kind === 'text') {
      const longClass = (entry.text || '').length > 500 ? ' is-long' : '';
      mount.innerHTML = `<div class="text-response${longClass}">
        <pre>${escapeHtml(entry.text || '')}</pre>
        <div class="text-foot">
          <span>Decoded plaintext · ${escapeHtml((entry.text || '').length.toLocaleString('en-US'))} characters</span>
          <button type="button" class="act-btn" data-copy="text">COPY TEXT</button>
        </div>
      </div>`;
      extra.innerHTML = '';
      return;
    }

    if (entry.kind === 'links') {
      mount.innerHTML = entry.links && entry.links.length
        ? linksHtml(entry.links)
        : `<div class="fallback"><span class="tag tag-live">NO LINKS</span><h3>No links were found in this response.</h3></div>`;
      extra.innerHTML = '';
      return;
    }

    if (['image', 'video', 'audio'].includes(entry.kind)) {
      extra.innerHTML = '';
      mount.innerHTML = loadingHtml(
        entry,
        `FETCHING ${(entry.label || entry.kind).toUpperCase()} RESPONSE…`,
        `${formatBytes(entry.bytes)} · live from codes.thisisnotawebsitedotcom.com`
      );
      loadMedia(entry, mount, token);
      return;
    }

    if (entry.kind === 'html') {
      extra.innerHTML = entry.links && entry.links.length
        ? `<div class="related-block"><h4>LINKS IN THIS RESPONSE (${entry.links.length})</h4>${linksHtml(entry.links, true)}</div>`
        : '';
      mount.innerHTML = loadingHtml(
        entry,
        entry.response ? 'DECRYPTING STORED RESPONSE…' : 'FETCHING LIVE RESPONSE…',
        entry.response
          ? `${formatBytes(entry.bytes)} · offline snapshot stored in this repository`
          : `${formatBytes(entry.bytes)} · large response fetched from the live code service`
      );
      loadHtml(entry, mount, token);
      return;
    }

    mount.innerHTML = fallbackHtml(entry, new Error('This response type is not supported by the viewer.'));
    extra.innerHTML = '';
  }

  // ------------------------------------------------------------------------
  // Live code service
  // ------------------------------------------------------------------------

  function fetchLive(entry) {
    if (state.liveCache.has(entry.id)) return state.liveCache.get(entry.id);
    const promise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const form = new FormData();
        form.append('code', entry.apiCode);
        const response = await fetch(API_URL, {
          method: 'POST',
          body: form,
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!response.ok) throw new Error(`Code service returned HTTP ${response.status}`);
        return await response.blob();
      } finally {
        clearTimeout(timer);
      }
    })();
    state.liveCache.set(entry.id, promise);
    promise.catch(() => state.liveCache.delete(entry.id));
    return promise;
  }

  async function loadHtml(entry, mount, token) {
    try {
      let htmlText;
      if (entry.response) {
        const response = await fetch(entry.response, { cache: 'no-store' });
        if (!response.ok) throw new Error(`Stored snapshot returned HTTP ${response.status}`);
        htmlText = await response.text();
      } else {
        const blob = await fetchLive(entry);
        htmlText = await blob.text();
      }
      if (token !== state.token) return;
      mount.innerHTML = '';
      const frame = document.createElement('iframe');
      frame.className = 'response-frame';
      frame.title = `Interactive response for ${entry.code}`;
      frame.loading = 'eager';
      frame.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
      frame.setAttribute('allow', 'autoplay; fullscreen; encrypted-media');
      frame.srcdoc = buildSrcdoc(htmlText, entry);
      mount.appendChild(frame);
      const hint = document.createElement('p');
      hint.className = 'frame-hint';
      hint.textContent = entry.response
        ? 'Stored snapshot · click images, buttons and links inside'
        : 'Live response · click images, buttons and links inside';
      mount.appendChild(hint);
    } catch (err) {
      if (token !== state.token) return;
      mount.innerHTML = fallbackHtml(entry, err);
    }
  }

  async function loadMedia(entry, mount, token) {
    try {
      const blob = await fetchLive(entry);
      if (token !== state.token) return;
      const url = URL.createObjectURL(blob);
      const size = formatBytes(entry.bytes);
      let mediaTag = '';
      if (entry.kind === 'image') {
        mediaTag = `<img src="${url}" alt="${escapeHtml(entry.preview || `Image response for ${entry.code}`)}" />`;
      } else if (entry.kind === 'video') {
        mediaTag = `<video src="${url}" controls autoplay playsinline preload="metadata"></video>`;
      } else if (entry.kind === 'audio') {
        mediaTag = `<audio src="${url}" controls autoplay preload="metadata"></audio>`;
      }
      mount.innerHTML = `<figure class="media-response">
        ${mediaTag}
        <figcaption class="media-caption">${escapeHtml(entry.label || entry.kind)} response · ${size} · live from the code service</figcaption>
        <div class="media-links">
          <a class="act-btn" href="${url}" target="_blank" rel="noopener noreferrer">OPEN MEDIA IN NEW TAB ↗</a>
          <a class="act-btn" href="${SITE_URL}" target="_blank" rel="noopener noreferrer">ORIGINAL SITE ↗</a>
        </div>
      </figure>`;
    } catch (err) {
      if (token !== state.token) return;
      mount.innerHTML = fallbackHtml(entry, err);
    }
  }

  function fallbackMediaHtml(entry) {
    const urls = (entry.media || [])
      .filter((item) => item && item.src && /^https?:\/\//i.test(item.src))
      .map((item) => item.src);
    if (!urls.length) return '';
    const shown = urls.slice(0, 12);
    const items = shown.map((url) => `<li><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(prettyUrl(url))}</a></li>`);
    if (urls.length > shown.length) items.push(`<li>…and ${urls.length - shown.length} more</li>`);
    return `<div class="data-block"><h4>REFERENCED MEDIA (${urls.length})</h4><ul class="media-list">${items.join('')}</ul></div>`;
  }

  function fallbackHtml(entry, error) {
    const reason = error && error.name === 'AbortError'
      ? 'Request timed out.'
      : ((error && error.message) || 'Network request failed.');
    const excerpt = entry.kind === 'html' && entry.text && entry.text.trim()
      ? `<div class="excerpt"><h4>DECODED TEXT AVAILABLE IN THIS RESPONSE</h4><pre>${escapeHtml(entry.text)}</pre></div>`
      : '';
    return `<div class="fallback">
      <span class="tag tag-live">LIVE FETCH FAILED</span>
      <h3>This response lives on the code service.</h3>
      <p>This ${escapeHtml((entry.label || entry.kind).toLowerCase())} response is ${escapeHtml(formatBytes(entry.bytes))}, so it is not stored in the repository. The viewer asks <code>codes.thisisnotawebsitedotcom.com</code> for it when you open this code. Check your connection and retry, or use the original site.</p>
      <p class="error-detail">${escapeHtml(reason)}</p>
      ${fallbackMediaHtml(entry)}
      ${excerpt}
      <div class="fallback-actions">
        <button type="button" class="act-btn" data-retry="true">RETRY FETCH</button>
        <button type="button" class="act-btn" data-copy="code">COPY CODE</button>
        <a class="act-btn" href="${SITE_URL}" target="_blank" rel="noopener noreferrer">OPEN ORIGINAL SITE ↗</a>
      </div>
    </div>`;
  }

  // ------------------------------------------------------------------------
  // Sandboxed HTML response frame
  // ------------------------------------------------------------------------

  function iframeShim() {
    var doc = document;
    var body = doc.body;
    var topEls = Array.prototype.filter.call(body.children, function (el) {
      return el.tagName !== 'SCRIPT';
    });
    var send = function () {
      var height = Math.ceil(Math.max(
        doc.documentElement.scrollHeight,
        body.scrollHeight,
        body.offsetHeight,
        200
      ));
      parent.postMessage({ type: 'tinawdc:frame-height', height: height }, '*');
    };
    var unhide = function (el) {
      if (el) el.classList.remove('hidden');
    };

    // Random text: pick one variant each time the response is opened.
    Array.prototype.forEach.call(doc.querySelectorAll('[data-randomtext]'), function (el) {
      var raw = el.getAttribute('data-text') || '';
      var parts = raw.split(';').filter(function (part) { return part.trim(); });
      if (parts.length) el.innerHTML = parts[Math.floor(Math.random() * parts.length)];
      unhide(el);
    });

    // Random content blocks: reveal one random child.
    Array.prototype.forEach.call(doc.querySelectorAll('[data-randomcontent]'), function (el) {
      var kids = Array.prototype.filter.call(el.children, function (kid) { return kid.nodeType === 1; });
      if (!kids.length) return;
      kids.forEach(function (kid) { kid.classList.add('hidden'); });
      unhide(kids[Math.floor(Math.random() * kids.length)]);
      unhide(el);
    });

    // Sequential text: click cycles through the fragments.
    Array.prototype.forEach.call(doc.querySelectorAll('.sequential-text'), function (root) {
      var frags = Array.prototype.slice.call(root.querySelectorAll('.text-fragment'));
      if (!frags.length) return;
      var index = parseInt(root.getAttribute('data-sequence') || '0', 10) || 0;
      var draw = function () {
        frags.forEach(function (frag, i) {
          if (i === index) {
            frag.innerHTML = frag.getAttribute('data-text') || '';
            unhide(frag);
          } else {
            frag.classList.add('hidden');
          }
        });
        root.style.cursor = 'pointer';
        send();
        setTimeout(send, 80);
      };
      root.addEventListener('click', function (event) {
        if (event.target.closest && event.target.closest('[data-content]')) return;
        index = (index + 1) % frags.length;
        draw();
      });
      draw();
    });

    // Sticker boards: every overlay is a full 16:9 transparent sheet. Stack them
    // in one fixed-ratio board so all stickers line up as designed.
    Array.prototype.forEach.call(doc.querySelectorAll('.has-overlays'), function (root) {
      unhide(root);
      root.style.position = 'relative';
      root.style.width = '100%';
      root.style.maxWidth = '980px';
      root.style.aspectRatio = '3362 / 1818';
      root.style.margin = '0 auto';
      root.style.overflow = 'hidden';
      root.style.background = 'radial-gradient(120% 120% at 50% 45%, #16221f 0%, #050807 68%)';
      root.style.borderRadius = '10px';
      root.style.border = '1px solid rgba(116, 247, 200, 0.18)';
      Array.prototype.forEach.call(root.querySelectorAll('.overlay'), function (im) {
        unhide(im);
        im.style.position = 'absolute';
        im.style.inset = '0';
        im.style.width = '100%';
        im.style.height = '100%';
        im.style.maxWidth = 'none';
        im.style.objectFit = 'contain';
        im.style.margin = '0';
        im.style.pointerEvents = 'none';
      });
      var label = root.getAttribute('data-alloverlays');
      if (label) {
        var caption = doc.createElement('p');
        caption.innerHTML = label;
        caption.style.cssText = 'margin:14px 0 0;text-align:center;font-size:12px;font-weight:700;letter-spacing:.18em;line-height:1.6;color:#ffd447;text-transform:uppercase;';
        if (root.parentNode) root.parentNode.insertBefore(caption, root.nextSibling);
      }
    });

    // Hidden image galleries: show one image and cycle on click.
    var gallery = function (imgs) {
      if (!imgs.length) return;
      var index = 0;
      var show = function (i) {
        imgs.forEach(function (im, j) {
          if (j === i) unhide(im); else im.classList.add('hidden');
        });
        send();
      };
      show(index);
      imgs.forEach(function (im, i) {
        im.style.cursor = 'zoom-in';
        im.addEventListener('click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          show((i + 1) % imgs.length);
        });
      });
    };
    Array.prototype.forEach.call(doc.querySelectorAll('[data-imageshown]'), function (root) {
      var imgs = Array.prototype.slice.call(root.querySelectorAll('img[src]'));
      gallery(imgs);
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-controller~="content"]'), function (root) {
      if (root.matches('.has-text, .has-link, .has-overlays, .sequential-text, [data-randomtext], [data-imageshown]')) return;
      var imgs = Array.prototype.slice.call(root.querySelectorAll('img[src]'));
      if (!imgs.length) return;
      var anyVisible = imgs.some(function (im) {
        return !im.classList.contains('hidden') && !im.closest('.hidden');
      });
      if (!anyVisible) gallery(imgs);
    });

    // Top-level hidden blocks that normally wait for Stimulus.
    topEls.forEach(function (el) {
      if (el.classList.contains('hidden') && !el.matches('.has-text, .has-link')) unhide(el);
    });

    // Audio answers: reveal the player.
    Array.prototype.forEach.call(doc.querySelectorAll('audio'), function (audio) {
      audio.controls = true;
      audio.classList.remove('hidden');
      audio.style.display = 'block';
      audio.style.margin = '8px auto';
      audio.style.maxWidth = '100%';
      audio.style.width = '100%';
    });

    // Video: controls + click to play/pause.
    Array.prototype.forEach.call(doc.querySelectorAll('video'), function (video) {
      video.controls = true;
      video.style.maxWidth = '100%';
      video.style.height = 'auto';
      video.addEventListener('click', function (event) {
        if (event.target !== video) return;
        if (video.paused) {
          var played = video.play();
          if (played && typeof played.catch === 'function') played.catch(function () {});
        } else {
          video.pause();
        }
      });
    });

    // Content buttons reveal their target element.
    Array.prototype.forEach.call(doc.querySelectorAll('[data-content]'), function (btn) {
      btn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        var id = btn.getAttribute('data-content');
        var target = id ? doc.getElementById(id) : null;
        if (!target) return;
        unhide(target);
        send();
        setTimeout(send, 280);
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      });
    });

    // Open-box controls.
    Array.prototype.forEach.call(doc.querySelectorAll('[data-content-open-param]'), function (el) {
      el.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        var target = doc.getElementById(el.getAttribute('data-content-open-param'));
        if (!target) return;
        target.classList.toggle('hidden');
        send();
        setTimeout(send, 380);
      });
    });

    // Multi-step image clues: click advances to the next image.
    Array.prototype.forEach.call(doc.querySelectorAll('img[data-next]'), function (im) {
      im.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        var next = doc.getElementById(im.getAttribute('data-next'));
        if (!next) return;
        im.classList.add('hidden');
        unhide(next);
        send();
        setTimeout(send, 280);
      });
    });

    // Fancybox images open in a new tab instead of a missing lightbox.
    Array.prototype.forEach.call(doc.querySelectorAll('img[data-fancybox]'), function (im) {
      im.style.cursor = 'zoom-in';
      im.addEventListener('click', function (event) {
        event.preventDefault();
        var src = im.currentSrc || im.src;
        if (src) window.open(src, '_blank', 'noopener');
      });
    });

    // External links open in a new tab.
    Array.prototype.forEach.call(doc.querySelectorAll('a[href]'), function (a) {
      var href = a.getAttribute('href') || '';
      if (/^https?:/i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
    });

    // Close buttons should not navigate the frame.
    Array.prototype.forEach.call(doc.querySelectorAll('[data-fancybox-close]'), function (btn) {
      btn.addEventListener('click', function (event) { event.preventDefault(); });
    });

    window.addEventListener('load', send);
    window.addEventListener('resize', send);
    doc.addEventListener('click', function () { setTimeout(send, 320); });
    if (window.ResizeObserver) {
      try { new ResizeObserver(send).observe(body); } catch (err) { /* ignore */ }
    }
    [50, 250, 700, 1500, 3000].forEach(function (ms) { setTimeout(send, ms); });
    send();
  }

  const SHIM_SOURCE = `(${iframeShim.toString()})();`;

  function buildSrcdoc(rawHtml, entry) {
    const cssHref = new URL('vendor/site.css', location.href).href;
    const override = `
      html {
        background: #000 !important;
        color: #fff;
        overflow-x: hidden;
        scrollbar-width: thin;
        scrollbar-color: #2c4942 #050807;
      }
      html::-webkit-scrollbar { width: 8px; height: 8px; }
      html::-webkit-scrollbar-track { background: #050807; }
      html::-webkit-scrollbar-thumb { background: #2c4942; border-radius: 999px; }
      html::-webkit-scrollbar-thumb:hover { background: #3f6a60; }
      body {
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
        margin: 0 !important;
        padding: 28px 20px 28px !important;
        min-height: 0 !important;
        max-width: none !important;
        background: #000 !important;
        color: #fff !important;
        font-family: ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace !important;
        overflow-x: hidden;
      }
      img, video { max-width: 100%; height: auto; }
      button, [role="button"], a { cursor: pointer; }
      a { color: #ffd447; }
      .hidden { display: none !important; }
    `;
    return `<!doctype html><html><head><meta charset="utf-8"><base href="${SITE_URL}"><link rel="stylesheet" href="${cssHref}"><style>${override}</style></head><body data-kind="${escapeHtml(entry.kind)}">${rawHtml}<script>${SHIM_SOURCE}<\/script></body></html>`;
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'tinawdc:frame-height') return;
    const frames = $$('iframe.response-frame');
    for (const frame of frames) {
      if (frame.contentWindow === event.source) {
        const height = Math.max(220, Math.min(6500, Math.ceil(Number(data.height) || 340)));
        frame.style.height = `${height}px`;
        break;
      }
    }
  });

  // ------------------------------------------------------------------------
  // Event wiring
  // ------------------------------------------------------------------------

  function bindEvents() {
    const input = $('#codeInput');
    $('#decodeForm').addEventListener('submit', (event) => {
      event.preventDefault();
      decodeCurrentInput();
    });
    input.addEventListener('input', () => {
      state.queryRaw = input.value.trim();
      state.query = normalizeCode(input.value);
      renderList();
    });

    $('#clearBtn').addEventListener('click', resetView);
    $('#randomBtn').addEventListener('click', openRandom);

    $$('.mode-btn').forEach((btn) => btn.addEventListener('click', () => applyMode(btn.dataset.mode)));
    $$('#filters .filter').forEach((btn) => btn.addEventListener('click', () => setFilter(btn.dataset.filter)));

    $('#codeList').addEventListener('click', (event) => {
      const row = event.target.closest('.code-row');
      if (row) selectEntry(row.dataset.id, { pushHistory: true });
    });

    window.addEventListener('popstate', routeFromLocation);
    window.addEventListener('hashchange', routeFromLocation);

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (document.activeElement === input) {
          if (input.value) {
            resetQuerySilent();
            renderList();
          } else {
            input.blur();
          }
        } else if (state.selectedId) {
          state.selectedId = null;
          state.token += 1;
          history.pushState(null, '', location.pathname + location.search);
          renderList();
          renderDetail();
        }
        return;
      }
      if (event.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
        event.preventDefault();
        input.focus();
      }
    });

    $('#detail').addEventListener('click', (event) => {
      const openBtn = event.target.closest('[data-open]');
      if (openBtn) {
        const id = openBtn.dataset.open;
        if (id) {
          resetQuerySilent();
          selectEntry(id, { pushHistory: true });
        }
        return;
      }
      const resetBtn = event.target.closest('[data-reset-view]');
      if (resetBtn) {
        resetView();
        return;
      }
      const copyBtn = event.target.closest('[data-copy]');
      if (copyBtn) {
        const action = copyBtn.dataset.copy;
        const entry = state.selectedId ? state.byId.get(state.selectedId) : null;
        if (action === 'link') copyText(location.href, 'Permalink');
        else if (action === 'code' && entry) copyText(entry.code, 'Code');
        else if (action === 'text' && entry) copyText(entry.text || '', 'Text');
        return;
      }
      const retryBtn = event.target.closest('[data-retry]');
      if (retryBtn) {
        const entry = state.selectedId ? state.byId.get(state.selectedId) : null;
        if (entry) mountEntryBody(entry, state.token);
        return;
      }
    });
  }

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------

  async function boot() {
    try {
      const response = await fetch('data/codes.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const catalog = await response.json();
      if (!catalog || !Array.isArray(catalog.codes)) throw new Error('Catalog has an unexpected shape.');
      state.catalog = catalog;
      state.codes = catalog.codes;
      state.byId = new Map(state.codes.map((entry) => [entry.id, entry]));
      state.offlineCount = state.codes.filter((entry) => entry.response || ['text', 'links'].includes(entry.kind)).length;
      renderStats();
      bindEvents();
      applyMode('frontstage', { keepSelection: true });
      const hashId = idFromHash();
      if (hashId && state.byId.has(hashId)) {
        const entry = state.byId.get(hashId);
        if (entry.mode !== 'frontstage') applyMode(entry.mode, { keepSelection: true });
        state.selectedId = hashId;
        renderList();
        renderDetail();
      } else {
        renderDetail();
      }
    } catch (err) {
      $('#detail').innerHTML = `<div class="fallback">
        <span class="tag tag-live">LOAD ERROR</span>
        <h3>The catalog could not be loaded.</h3>
        <p>This viewer fetches <code>data/codes.json</code> from the same folder. Serve this repository with a local web server, for example <code>python3 -m http.server 8000</code>, then open <code>http://localhost:8000/</code>.</p>
        <p class="error-detail">${escapeHtml(err && err.message ? err.message : String(err))}</p>
      </div>`;
      $('#listCount').textContent = 'OFFLINE';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
