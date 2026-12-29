(function() {
  'use strict';

  // Publish readiness only after both dependencies and the listener are ready.
  if (window.__tableCopyInjected === 2) return;
  if (!window.__TableCopyFormat?.formatTable || !window.__TableCopyUtil?.mergeWindow) return;

  // Self-load stylesheet so we don't need chrome.scripting.insertCSS.
  if (!document.getElementById('tablecopy-css')) {
    const link = document.createElement('link');
    link.id = 'tablecopy-css';
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('content.css');
    (document.head || document.documentElement).appendChild(link);
  }

  // Pure helpers come from sibling files loaded ahead of this one.
  const { formatTable, previewTableAsync } = window.__TableCopyFormat;
  const {
    mode, createCapture, setCapturePolicy, mergeWindow, paginationRoute, pageGaps,
    parseXUserNameText,
    isXTwitterHostname,
    shouldSkipXGenericRegion,
    isYouTubePlaylistPath,
    isSpotifyRecentsPath,
    isSpotifyRecentsDateLabel,
    getSpotifyEntityType,
    pickSpotifyPrimaryEntity,
    buildSpotifyRecentsRow,
    isLinkedInConnectionsPath,
    buildLinkedInConnectionRow,
    isGleangoAttendeesPath,
    buildGleangoAttendeeRow
  } = window.__TableCopyUtil;

  // ─── State ───────────────────────────────────────────────
  let isActive = false;
  let isPicking = false;
  let pendingCopy = null; // A right-click copy waiting for a click on its table.
  let detectedTables = [];
  let selectedTable = null;
  let selectedTableIndex = null;
  let outlinedTable = null; // The table the open popup chose by itself.
  let hoveredElement = null;
  let overlayEl = null;
  let lastContextElement = null;
  let detectedUrl = null;
  let generation = 0;
  let detection = null;
  let operation = null;
  let warning = '';
  let duplicatePolicy = 'current';
  let includeHiddenRows = false;
  let sequence = 0;
  let cachedEntry = null;
  const documentId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const identities = new WeakMap();
  let scrollCleanup = null;
  const viewOptions = {childList:true, subtree:true, characterData:true, attributes:true};

  function rememberContext(e) {
    const first = e.composedPath?.()[0];
    lastContextElement = {
      node: first?.nodeType === Node.ELEMENT_NODE ? first : e.target,
      route: routeKey(), time: Date.now()
    };
  }

  function yieldTask() {
    return globalThis.scheduler?.yield?.() || new Promise(resolve => setTimeout(resolve, 0));
  }

  function timeSlice(budget = 14) {
    let start = performance.now();
    return () => {
      if (performance.now() - start < budget) return null;
      return yieldTask().then(() => { start = performance.now(); });
    };
  }

  const DATA_ATTR = 'data-tablecopy';

  // ─── Shadow DOM Utilities ────────────────────────────────
  // These let us query inside open shadow roots that normal
  // querySelectorAll cannot pierce.

  function getShadowRoot(el) {
    if (!el) return null;
    // chrome.dom.openOrClosedShadowRoot requires an HTMLElement.
    // SVG elements, MathML elements, etc. will throw — guard with instanceof + try/catch.
    if (typeof chrome !== 'undefined' && chrome.dom && chrome.dom.openOrClosedShadowRoot) {
      if (!(el instanceof HTMLElement)) return el.shadowRoot || null;
      try {
        return chrome.dom.openOrClosedShadowRoot(el);
      } catch (e) {
        return el.shadowRoot || null;
      }
    }
    return el.shadowRoot || null;
  }

  // Populated for the duration of a detectAllTables() pass so the four
  // detection phases can share one shadow-root traversal.
  let _shadowRootCache = null;

  async function buildShadowRootList(pause) {
    const roots = [];
    const queue = [document];
    for (let i = 0; i < queue.length; i++) {
      // Table internals and anchors cannot host a shadow root. Their children
      // can, so filter the elements themselves without pruning subtrees.
      const all = queue[i].querySelectorAll(':not(td,th,tr,a,tbody,thead,tfoot,table)');
      for (let j = 0; j < all.length; j++) {
        if (!(j % 512)) { const wait = pause(); if (wait) await wait; }
        const sr = getShadowRoot(all[j]);
        if (sr) { roots.push(sr); queue.push(sr); }
      }
    }
    return roots;
  }

  /**
   * querySelectorAllDeep — finds ALL elements matching a selector,
   * including those nested inside any number of shadow roots.
   * Uses _shadowRootCache for document-rooted queries during a detection pass.
   */
  function querySelectorAllDeep(selector, root) {
    root = root || document;
    const results = [];

    if (root === document && _shadowRootCache) {
      for (const scope of [document, ..._shadowRootCache]) {
        for (const el of scope.querySelectorAll(selector)) results.push(el);
      }
      return results;
    }

    function search(node) {
      for (const el of node.querySelectorAll(selector)) results.push(el);
      const allEls = node.querySelectorAll('*');
      for (const el of allEls) {
        const sr = getShadowRoot(el);
        if (sr) search(sr);
      }
    }

    search(root);
    return results;
  }

  /**
   * Collect all text from an element, piercing shadow roots.
   * Returns an array of distinct text segments (useful for
   * treating each segment as a "column" in a card).
   */
  function collectDeepTextSegments(element) {
    const segments = [];
    const visited = new Set();

    function walk(node) {
      if (!node || visited.has(node)) return;
      visited.add(node);

      // If this node has a shadow root, walk it
      const sr = getShadowRoot(node);
      if (sr) {
        // Walk slotted content: slots project light DOM children
        const slots = sr.querySelectorAll('slot');
        if (slots.length > 0) {
          for (const slot of slots) {
            const assigned = slot.assignedNodes({ flatten: true });
            for (const assigned_node of assigned) {
              walk(assigned_node);
            }
          }
        } else {
          // No slots — walk shadow root children directly
          for (const child of sr.childNodes) {
            walk(child);
          }
        }
        return; // Don't also walk light DOM children to avoid duplication
      }

      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent.trim();
        if (text) segments.push(text);
        return;
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        // Skip hidden elements, script, style
        const tag = node.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'template') return;

        try {
          const style = window.getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden') return;
        } catch (e) { /* might not be in document */ }

        // Check for image alt text
        if (tag === 'img') {
          const alt = node.alt || node.title || '';
          if (alt.trim()) segments.push(alt.trim());
          return;
        }

        for (const child of node.childNodes) {
          walk(child);
        }
      }
    }

    walk(element);
    return segments;
  }

  /**
   * Get concatenated deep text from an element (pierces shadow DOM).
   */
  function getDeepText(element) {
    return collectDeepTextSegments(element).join(' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Walk UP from an element through shadow host boundaries.
   * Returns the chain of host elements up to the document.
   * Useful for matching hover targets to detected table containers.
   */
  function getHostChain(element) {
    const chain = [];
    let current = element;
    while (current) {
      chain.push(current);
      if (current.parentNode) {
        current = current.parentNode;
        if (current.nodeType === Node.DOCUMENT_FRAGMENT_NODE && current.host) {
          // This is a shadow root — jump to host
          current = current.host;
        }
      } else {
        break;
      }
    }
    return chain;
  }

  /**
   * Check if an element is within (or is) a detected table's element,
   * accounting for shadow DOM boundaries.
   */
  function isInsideDetectedTable(target, tableEl) {
    if (tableEl.contains(target)) return true;
    // Walk up through shadow hosts to check containment
    const chain = getHostChain(target);
    return chain.some(node => node === tableEl || tableEl.contains(node));
  }

  // ─── Table Detection ─────────────────────────────────────

  async function detectAllTables() {
    let specialized;
    if (isGleangoAttendeesPage()) specialized = await detectGleangoAttendees();
    else if (isLinkedInConnectionsPage()) specialized = await detectLinkedInConnections();
    else if (isSpotifyRecentsPage()) specialized = await detectSpotifyRecents();
    if (specialized?.length) return {tables:specialized, warning:''};

    const pause = timeSlice();
    _shadowRootCache = await buildShadowRootList(pause);
    try {
      const tables = [];
      const claimed = new Set();
      function add(entry) {
        if (!entry || claimed.has(entry.element)) return;
        claimed.add(entry.element);
        tables.push(entry);
      }
      const htmlTables = [];
      for (const table of querySelectorAllDeep('table')) {
        if (!isVisible(table) || table.closest('[data-tablecopy]')) continue;
        // Tables nested in navigation boxes are link lists, not data.
        if (table.parentElement?.closest('table') && table.closest('nav,[role="navigation"]')) continue;
        const entry = await htmlCandidate(table, pause);
        if (entry) htmlTables.push(entry);
        const wait = pause(); if (wait) await wait;
      }
      dropLayoutTables(htmlTables).forEach(add);
      for (const grid of querySelectorAllDeep('[role="table"], [role="grid"], [role="treegrid"]')) {
        if (grid.tagName === 'TABLE' || !isVisible(grid) || grid.closest('[data-tablecopy]')) continue;
        add(await ariaCandidate(grid, pause));
      }
      const feeds = [...await detectXPostFeeds(), ...await detectYouTubePlaylistVideos()];
      feeds.forEach(add);
      await detectDivTables(claimed, add, pause);
      await detectCardGrids(claimed, add, pause);
      // MutationObserver does not cross shadow boundaries. Attach each root
      // to its containing candidates, including nested hosts.
      if (_shadowRootCache.length) {
        const byElement = new Map(tables.map(entry => [entry.element,entry]));
        for (const root of _shadowRootCache) {
          for (const ancestor of getHostChain(root.host)) {
            const entry = byElement.get(ancestor);
            if (entry) (entry.shadowRoots ||= []).push(root);
          }
        }
      }
      const missing = specialized || (!feeds.length && (isYouTubePlaylistPage() || isXTwitterHostname(location.hostname)));
      return {tables, warning:missing ? 'Site data unavailable. Showing any other tables found.' : ''};
    } finally {
      _shadowRootCache = null;
    }
  }

  // A table holding other data tables is only a layout wrapper when it says so,
  // or when it has no header of its own and most of its text is inside them.
  function dropLayoutTables(entries) {
    const byElement = new Map(entries.map(entry => [entry.element, entry]));
    const nested = new Map();
    for (const {element} of entries) {
      for (let p = element.parentElement?.closest('table'); p; p = p.parentElement?.closest('table')) {
        const outer = byElement.get(p);
        if (!outer) continue;
        if (!nested.has(outer)) nested.set(outer, []);
        nested.get(outer).push(element);
      }
    }
    const length = el => (el.textContent || '').replace(/\s+/g, '').length;
    return entries.filter(entry => {
      const inner = nested.get(entry);
      if (!inner) return true;
      const table = entry.element;
      if (/^(presentation|none)$/.test(table.getAttribute('role') || '')) return false;
      if (table.caption || Array.from(table.rows).reduce((n, row) =>
        n + Array.from(row.cells).filter(cell => cell.tagName === 'TH').length, 0) >= 2) return true;
      const held = inner.filter(el => !inner.some(other => other !== el && other.contains(el)))
        .reduce((n, el) => n + length(el), 0);
      return !held || held * 2 <= length(table);
    });
  }

  // The first match is the outermost. Prefer a data table nested inside it.
  function findTableAt(target, entries = detectedTables) {
    let match;
    for (const entry of entries) {
      if (!isInsideDetectedTable(target, entry.element)) continue;
      if (!match || (entry.type === 'html-table' && match.type === 'html-table' &&
          match.element.contains(entry.element))) match = entry;
    }
    return match;
  }

  // Judged from computed style, never geometry: rows that are scrolled away or
  // off screen are still part of the table.
  // Rows share their groups, so one pass passes `groups` to style each once.
  function isRowHidden(row, table, groups = new Map()) {
    const {display, visibility} = getComputedStyle(row);
    // A table that is hidden as a whole (an inactive tab) keeps its rows.
    if ((visibility === 'hidden' || visibility === 'collapse') &&
        getComputedStyle(table).visibility === 'visible') return true;
    if (display === 'none') return true;
    const group = row.parentElement || row.getRootNode?.().host;
    if (!group || group === table) return false;
    if (!groups.has(group)) groups.set(group, isRowHidden(group, table, groups));
    return groups.get(group);
  }

  // Which source rows are left out, for counts, exports and captured pages.
  // Responsive pages often hide the header row and label cells another way, so
  // it stays as the source of column names unless a visible header follows it.
  function leftOutRows(rows, table, hasHeader, hasCells = () => true) {
    const groups = new Map();
    const out = rows.map(row => isRowHidden(row, table, groups) && hasCells(row));
    const head = hasHeader ? rows.findIndex(hasCells) : -1;
    if (!out[head]) return out;
    const next = rows.find((row,i) => i > head && !out[i] && hasCells(row));
    const isHeader = next && (next.parentElement?.tagName === 'THEAD' ||
      (next.querySelector('th,[role="columnheader"]') && !next.querySelector('td,[role="cell"],[role="gridcell"]')));
    if (!isHeader) out[head] = false;
    return out;
  }

  // Refresh the row count of a static table and return how many rows it leaves out.
  function countRows(entry) {
    if (entry.size == null || entry.acc) return 0;
    const {element} = entry;
    const html = entry.type === 'html-table';
    const rows = Array.from(html ? element.rows : ariaRows(element));
    const hidden = includeHiddenRows ? 0 : leftOutRows(rows, element, entry.meta.hasHeader,
      html ? undefined : row => querySelectorAllDeep(ARIA_CELLS, row).length > 0).filter(Boolean).length;
    entry.meta.rows = (html ? rows.length : entry.size) - hidden;
    return hidden;
  }

  // Filtering happens after extraction, so merged cells are already in place
  // and cached rows follow the page's current filter.
  function withoutHiddenRows(entry, matrix) {
    const table = {...matrix, hasHeader:entry.meta.hasHeader, hiddenRows:0};
    if (includeHiddenRows || !matrix.elements) return table;
    const out = leftOutRows(matrix.elements, entry.element, table.hasHeader);
    table.hiddenRows = out.filter(Boolean).length;
    if (!table.hiddenRows) return table;
    for (const key of ['data','links','ids','elements']) table[key] = matrix[key].filter((_,i) => !out[i]);
    return table;
  }

  // Detection reads dimensions only. Cell extraction can start after this pass.
  async function htmlCandidate(table, pause) {
    const rows = table.rows;
    if (rows.length < 2) return null;
    const spans = !!table.querySelector('td[colspan],th[colspan],td[rowspan],th[rowspan]');
    const pending = [];
    let cols = 0;
    for (let i = 0; i < rows.length; i++) {
      const cells = rows[i].cells;
      const width = spans ? await htmlRow(cells, pending, i, pause) : cells.length;
      if (width > cols) cols = width;
      if (!(i % 256)) { const wait = pause(); if (wait) await wait; }
    }
    if (cols < 2) return null;
    return {element:table, type:'html-table', spans, size:rows.length,
      meta:{rows:rows.length, cols, hasHeader:hasTableHeader(table), label:getTableLabel(table)}};
  }

  const ARIA_CELLS = '[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]';
  function ariaRows(grid) {
    return querySelectorAllDeep('[role="row"]', grid);
  }
  async function ariaCandidate(grid, pause) {
    const rows = ariaRows(grid);
    if (rows.length < 2) return null;
    const first = querySelectorAllDeep(ARIA_CELLS, rows[0]);
    const label = getTableLabel(grid);
    if (!first.length) {
      const fieldMap = buildFieldMap(rows);
      if (fieldMap.length < 2) return null;
      return {element:grid, type:'aria-table',
        meta:{rows:rows.length+1,cols:fieldMap.length,hasHeader:true,label},
        _cardGridMeta:{container:grid,rowSelector:'[role="row"]',fieldMap}};
    }
    let count = 0, cols = 0;
    for (let i = 0; i < rows.length; i++) {
      const width = querySelectorAllDeep(ARIA_CELLS, rows[i]).length;
      if (width) count++;
      cols = Math.max(cols, width);
      if (!(i % 64)) { const wait = pause(); if (wait) await wait; }
    }
    if (cols < 2 || count < 2) return null;
    const hasHeader = first.some(c => c.getAttribute('role') === 'columnheader');
    const entry = {element:grid, type:'aria-table', size:count, meta:{rows:count,cols,hasHeader,label}};
    if (Number(grid.getAttribute('aria-rowcount')) > rows.length &&
        rows.some(row => row.getAttribute('aria-rowindex') != null)) {
      entry._cardGridMeta = {container:grid,extractor:'indexed-aria',rowSelector:'[role="row"]'};
    }
    return entry;
  }

  function signature(el) {
    return el.tagName + '.' + Array.from(el.classList).sort().join('.');
  }

  // A repeated wrapper around actual tables is not another grid. Check each
  // row separately so independent nested tables remain candidates themselves.
  function wrapsTables(group, claimed) {
    return claimed.size && group.every(el => claimed.has(el) ||
      Array.from(el.querySelectorAll('table,[role="table"],[role="grid"],[role="treegrid"]')).some(t => claimed.has(t)));
  }

  async function detectDivTables(claimed, add, pause) {
    const containers = document.querySelectorAll('div, section, ul, ol, main, nav');
    for (let i = 0; i < containers.length; i++) {
      if (!(i % 256)) { const wait = pause(); if (wait) await wait; }
      const container = containers[i];
      if (container.childElementCount < 4 || claimed.has(container)) continue;
      // Reject rows made up of flat cells before any style or geometry read.
      let potential = 0;
      for (let child = container.firstElementChild; child; child = child.nextElementSibling) {
        if (child.childElementCount >= 2 && ++potential === 4) break;
      }
      if (potential < 4 || !isVisible(container) || shouldSkipGenericTableContainer(container) ||
          container.closest('[data-tablecopy],table,[role="table"],[role="grid"],[role="treegrid"]')) continue;

      const groups = new Map();
      const children = container.children;
      for (let j = 0; j < children.length; j++) {
        if (!(j % 128)) { const wait = pause(); if (wait) await wait; }
        const child = children[j];
        if (!isVisible(child)) continue;
        const key = signature(child);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(child);
      }
      for (const [key, group] of groups) {
        if (group.length < 4 || wrapsTables(group, claimed)) continue;
        const counts = group.map(el => el.childElementCount);
        const width = mode(counts);
        if (width < 2 || counts.filter(c => c === width).length < group.length * 0.8) continue;
        let nonempty = 0;
        for (const row of group) {
          if (hasSignificantText(row) || row.querySelector('img[alt],img[title]') || getShadowRoot(row)) nonempty++;
          if (nonempty === 4) break;
        }
        if (nonempty < 4) continue;
        const entry = {element:container, type:'div-table', signature:key,
          meta:{rows:group.length, cols:counts.reduce((a,b)=>Math.max(a,b),0), hasHeader:false, label:getTableLabel(container)}};
        if (group[0].getAttribute('data-index') != null && group[1].getAttribute('data-index') != null) {
          entry._cardGridMeta = {container,tag:group[0].localName,signature:key,extractor:'indexed-div'};
        }
        add(entry);
        break;
      }
    }
  }

  async function detectCardGrids(claimed, add, pause) {
    const queue = [document.body];
    for (let i = 0; i < queue.length; i++) {
      const container = queue[i];
      if (!container || claimed.has(container) || shouldSkipGenericTableContainer(container)) continue;
      const children = container.children;
      const groups = new Map();
      if (children.length >= 3) {
        for (let j = 0; j < children.length; j++) {
          if (!(j % 128)) { const wait = pause(); if (wait) await wait; }
          const child = children[j];
          if (claimed.has(child) || child.closest('[data-tablecopy]')) continue;
          const tag = child.localName;
          const key = tag.includes('-') ? tag : signature(child);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(child);
        }
      }
      let found = false;
      for (const group of groups.values()) {
        if (group.length < 3 || wrapsTables(group, claimed)) continue;
        const cards = [];
        for (const child of group) {
          if (isVisible(child) && hasSignificantText(child)) cards.push(child);
          if (!(cards.length % 64)) { const wait = pause(); if (wait) await wait; }
        }
        if (cards.length < 3) continue;
        const fieldMap = buildFieldMap(cards);
        if (!fieldMap.length) continue;
        const tag = cards[0].localName;
        const element = findBestContainerElement(container, cards);
        const label = getTableLabel(element) || getTableLabel(container) || tag.replace(/^[a-z]+-/, '');
        add({element, type:'card-grid', meta:{rows:cards.length+1,cols:fieldMap.length,hasHeader:true,label},
          _cardGridMeta:{container,tag,fieldMap,signature:tag.includes('-') ? null : signature(cards[0])}});
        found = true;
      }
      if (found) continue;
      for (const child of children) {
        if (claimed.has(child)) continue;
        if (/^(div|section|main|ul|ol)$/.test(child.localName) || child.localName.includes('-')) {
          queue.push(child);
          const sr = getShadowRoot(child);
          if (sr) for (const nested of sr.children) queue.push(nested);
        }
      }
    }
  }

  // ─── Site-specific extractors ────────────────────────────

  async function detectXPostFeeds() {
    if (!isXTwitterHostname(location.hostname)) return [];

    const results = [];
    const usedArticles = new Set();
    const containers = querySelectorAllDeep(
      '[role="feed"], [aria-label^="Timeline:"], main, [role="main"]'
    );

    for (const container of containers) {
      if (!isVisible(container)) continue;
      if (container.closest && container.closest('[' + DATA_ATTR + ']')) continue;
      if (shouldSkipXGenericRegion(location.hostname, getElementAncestryDescriptors(container))) continue;

      const articles = topLevelElements(querySelectorAllDeep('article', container))
        .filter(article => !usedArticles.has(article))
        .filter(article => isVisible(article))
        .filter(article => isXPostArticle(article));

      if (articles.length < 1) continue;

      const extracted = await extractFeed('x-posts', articles);
      if (!extracted || extracted.data.length < 2) continue;

      articles.forEach(article => usedArticles.add(article));

      const overlayEl = findCommonContainer(container, articles);
      const label = getXTimelineLabel(container) || 'X Posts';

      results.push({
        element: overlayEl,
        type: 'x-posts',
        initial: extracted,
        meta: {
          rows: extracted.data.length,
          cols: extracted.data[0].length,
          hasHeader: true,
          label: label
        },
        _cardGridMeta: {
          container: container,
          rowSelector: 'article',
          extractor: 'x-posts'
        }
      });
    }

    return results;
  }

  function topLevelElements(elements) {
    const candidates = new Set(elements);
    return elements.filter(el => {
      for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (candidates.has(ancestor)) return false;
      }
      return true;
    });
  }

  function isXPostArticle(article) {
    if (!article || article.closest && article.closest('[' + DATA_ATTR + ']')) return false;
    if (article.getAttribute && article.getAttribute('data-testid') === 'tweet') return true;

    const tweetMarkers = [
      '[data-testid="tweetText"]',
      '[data-testid="User-Name"]',
      '[data-testid="reply"]',
      '[data-testid="retweet"]',
      '[data-testid="like"]',
      '[data-testid="unlike"]'
    ];

    try {
      if (article.querySelector(tweetMarkers.join(','))) return true;
      return Array.from(article.querySelectorAll('a[href*="/status/"]'))
        .some(link => /\/status\/\d+/.test(link.getAttribute('href') || link.href || ''));
    } catch (e) {
      return false;
    }
  }

  function extractXPostData(articles) {
    const headers = ['Author', 'Handle', 'Date', 'Text', 'Post URL', 'Replies', 'Reposts', 'Likes', 'Views'];
    const data = [headers];
    const links = [headers.map(() => null)];

    for (const article of articles) {
      const extracted = extractXPostRow(article);
      if (!extracted) continue;
      if (extracted.row.some(cell => cell.trim() !== '')) {
        data.push(extracted.row);
        links.push(extracted.links);
      }
    }

    return { data, links };
  }

  function extractXPostRow(article) {
    const user = getXUserInfo(article);
    const postUrl = getXPostUrl(article);
    const date = getXPostDate(article);
    const text = getXPostText(article);

    return {
      row: [
        user.author,
        user.handle,
        date,
        text,
        postUrl,
        getXMetric(article, ['[data-testid="reply"]'], /repl(?:y|ies)/i),
        getXMetric(article, ['[data-testid="retweet"]'], /repost|retweet/i),
        getXMetric(article, ['[data-testid="like"]', '[data-testid="unlike"]'], /like/i),
        getXMetric(article, ['a[href*="/analytics"]', '[data-testid="analytics"]', '[aria-label*="views" i]'], /views?/i)
      ],
      links: [
        user.profileUrl || null,
        user.profileUrl || null,
        postUrl || null,
        postUrl || null,
        postUrl || null,
        null,
        null,
        null,
        null
      ]
    };
  }

  function getXUserInfo(article) {
    const userName = article.querySelector('[data-testid="User-Name"]');
    const parsed = parseXUserNameText(cleanInlineText(userName));
    const profileUrl = getXProfileUrl(userName, parsed.handle);
    return {
      author: parsed.author,
      handle: parsed.handle,
      profileUrl: profileUrl
    };
  }

  function getXProfileUrl(userName, handle) {
    if (!userName) return '';

    const links = Array.from(userName.querySelectorAll('a[href]'));
    const profile = links.find(link => {
      const href = link.getAttribute('href') || '';
      if (!href || href.includes('/status/')) return false;
      if (handle && href.toLowerCase().includes('/' + handle.slice(1).toLowerCase())) return true;
      return /^\/[A-Za-z0-9_]{1,20}$/.test(href);
    });

    return profile ? profile.href : '';
  }

  function getXPostText(article) {
    const textEls = Array.from(article.querySelectorAll('[data-testid="tweetText"]'));
    if (textEls.length === 0) return '';
    return textEls.map(el => cleanInlineText(el)).filter(Boolean).join('\n');
  }

  function getXPostDate(article) {
    const time = article.querySelector('time');
    if (!time) return '';
    return time.getAttribute('datetime') || cleanInlineText(time);
  }

  function getXPostUrl(article) {
    const time = article.querySelector('time');
    const timeLink = time && time.closest ? time.closest('a[href*="/status/"]') : null;
    if (timeLink) return timeLink.href || '';

    const statusLink = Array.from(article.querySelectorAll('a[href*="/status/"]'))
      .find(link => /\/status\/\d+/.test(link.getAttribute('href') || link.href || ''));
    return statusLink ? statusLink.href : '';
  }

  function getXMetric(article, selectors, ariaPattern) {
    for (const selector of selectors) {
      let el = null;
      try {
        el = article.querySelector(selector);
      } catch (e) {
        continue;
      }
      if (!el) continue;

      const text = cleanInlineText(el);
      if (text) return text;

      const aria = cleanInlineText({ textContent: el.getAttribute('aria-label') || '' });
      if (!aria) continue;

      const match = aria.match(/([\d,.]+[KMB]?)\s+([A-Za-z]+)/i);
      if (match && (!ariaPattern || ariaPattern.test(aria))) return match[1];
    }

    return '';
  }

  function getXTimelineLabel(container) {
    const label = container.getAttribute && container.getAttribute('aria-label');
    if (label && /^Timeline:/i.test(label)) return label.replace(/^Timeline:\s*/i, '').trim().slice(0, 60);
    const timeline = querySelectorAllDeep('[aria-label^="Timeline:"]', container)[0];
    const nestedLabel = timeline && timeline.getAttribute('aria-label');
    if (nestedLabel) return nestedLabel.replace(/^Timeline:\s*/i, '').trim().slice(0, 60);
    return '';
  }

  function findCommonContainer(container, elements) {
    if (!elements.length) return container;
    let current = elements[0].parentElement;
    while (current && current !== container) {
      if (elements.every(el => current.contains(el))) return current;
      current = current.parentElement;
    }
    return container;
  }

  function cleanInlineText(el) {
    if (!el) return '';
    const text = typeof el === 'string' ? el : (el.innerText || el.textContent || '');
    return text.replace(/\s+/g, ' ').trim();
  }

  // ─── Gleango Attendees Helpers ──────────────────────────

  const GLEANGO_ATTENDEE_ROW_SELECTOR = 'li';

  function isGleangoAttendeesPage() {
    return isGleangoAttendeesPath(location.hostname, location.pathname);
  }

  async function detectGleangoAttendees() {
    const rows = findGleangoAttendeeRows();
    if (rows.length < 1) return [];

    const extracted = await extractFeed('gleango-attendees', rows);
    if (!extracted || extracted.data.length < 2) return [];

    const container = rows[0].closest('ul');
    if (!container) return [];

    return [{
      element: container,
      type: 'gleango-attendees',
      initial: extracted,
      meta: {
        rows: extracted.data.length,
        cols: extracted.data[0].length,
        hasHeader: true,
        label: 'Gleango Attendees'
      },
      _cardGridMeta: {
        container,
        rowSelector: GLEANGO_ATTENDEE_ROW_SELECTOR,
        extractor: 'gleango-attendees'
      }
    }];
  }

  function findGleangoAttendeeRows() {
    const main = document.querySelector('main');
    if (!main) return [];
    return normalizeGleangoAttendeeRows(
      querySelectorAllDeep('ul li', main)
    );
  }

  function normalizeGleangoAttendeeRows(candidates) {
    const rows = [];
    const seen = new Set();

    for (const candidate of candidates || []) {
      if (!candidate || seen.has(candidate)) continue;
      if (candidate.closest && candidate.closest('[' + DATA_ATTR + ']')) continue;
      if (!isVisible(candidate) || !getGleangoAttendeeName(candidate)) continue;
      seen.add(candidate);
      rows.push(candidate);
    }

    return rows;
  }

  function getGleangoAttendeeName(row) {
    if (!row || !row.querySelectorAll) return '';
    const buttons = Array.from(row.querySelectorAll('button[aria-label]'));
    const nameButton = buttons.find(button => {
      const text = cleanInlineText(button);
      const aria = cleanInlineText(button.getAttribute('aria-label') || '');
      return text && aria && text === aria;
    });
    return nameButton ? cleanInlineText(nameButton) : '';
  }

  function getGleangoAttendeeSegments(row) {
    return (row && row.innerText || '').split(/\n+/)
      .map(segment => cleanInlineText(segment))
      .filter(Boolean);
  }

  function extractGleangoAttendeesData(rows) {
    const headers = ['Name', 'Title / Company'];
    const data = [headers];
    const links = [headers.map(() => null)];
    for (const row of normalizeGleangoAttendeeRows(rows)) {
      const extractedRow = buildGleangoAttendeeRow({
        name: getGleangoAttendeeName(row),
        segments: getGleangoAttendeeSegments(row)
      });
      if (!extractedRow[0]) continue;
      data.push(extractedRow);
      links.push(headers.map(() => null));
    }

    return { data, links };
  }

  // ─── LinkedIn Connections Helpers ───────────────────────

  const LINKEDIN_PROFILE_LINK_SELECTOR = [
    'a[href^="/in/"]',
    'a[href*="linkedin.com/in/"]'
  ].join(',');

  function isLinkedInConnectionsPage() {
    return isLinkedInConnectionsPath(location.hostname, location.pathname);
  }

  async function detectLinkedInConnections() {
    const rows = findLinkedInConnectionRows();
    if (rows.length < 1) return [];

    const extracted = await extractFeed('linkedin-connections', rows);
    if (!extracted || extracted.data.length < 2) return [];

    const main = document.querySelector('main') || document.body;
    const container = rows.every(row => main.contains(row))
      ? findCommonContainer(main, rows)
      : document.body;

    return [{
      element: container,
      type: 'linkedin-connections',
      initial: extracted,
      meta: {
        rows: extracted.data.length,
        cols: extracted.data[0].length,
        hasHeader: true,
        label: 'LinkedIn Connections'
      },
      _cardGridMeta: {
        container: container,
        rowSelector: LINKEDIN_PROFILE_LINK_SELECTOR,
        extractor: 'linkedin-connections'
      }
    }];
  }

  function findLinkedInConnectionRows() {
    const profileLinks = querySelectorAllDeep(LINKEDIN_PROFILE_LINK_SELECTOR)
      .filter(link => isVisible(link) && getLinkedInProfileUrl(link));
    return normalizeLinkedInConnectionRows(profileLinks);
  }

  function normalizeLinkedInConnectionRows(candidates) {
    const rows = [];
    const seen = new Set();

    for (const candidate of candidates || []) {
      if (!candidate || candidate.closest && candidate.closest('[' + DATA_ATTR + ']')) continue;
      const row = candidate.matches && candidate.matches(LINKEDIN_PROFILE_LINK_SELECTOR)
        ? findLinkedInConnectionRow(candidate)
        : candidate;
      if (!row || seen.has(row) || !isLinkedInConnectionRow(row)) continue;
      seen.add(row);
      rows.push(row);
    }

    return rows;
  }

  function findLinkedInConnectionRow(profileLink) {
    if (!profileLink) return null;

    const listItem = profileLink.closest && profileLink.closest('li');
    if (listItem && isLinkedInConnectionRow(listItem)) return listItem;

    let current = profileLink;
    for (let depth = 0; depth < 9 && current && current.parentElement; depth++) {
      current = current.parentElement;
      if (isLinkedInConnectionRow(current)) return current;
      if (current === document.body || current.tagName === 'MAIN') break;
    }
    return null;
  }

  function isLinkedInConnectionRow(row) {
    if (!row) return false;
    const segments = getLinkedInConnectionSegments(row);
    if (!segments.some(segment => /^Connected on\s+/i.test(segment))) return false;
    return getLinkedInProfileLinks(row).length > 0;
  }

  function getLinkedInProfileLinks(row) {
    if (!row) return [];
    const links = row.matches && row.matches(LINKEDIN_PROFILE_LINK_SELECTOR)
      ? [row]
      : querySelectorAllDeep(LINKEDIN_PROFILE_LINK_SELECTOR, row);
    return links.filter(link => getLinkedInProfileUrl(link));
  }

  function getLinkedInProfileUrl(link) {
    if (!link) return '';
    const href = link.getAttribute && (link.getAttribute('href') || link.href || '');
    if (!href) return '';

    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return '';
      if (!/^\/in\/[^/]+\/?$/i.test(url.pathname)) return '';
      return url.origin + url.pathname.replace(/\/+$/, '') + '/';
    } catch (e) {
      return '';
    }
  }

  function getLinkedInConnectionName(row, profileUrl) {
    const candidates = [];

    for (const link of getLinkedInProfileLinks(row)) {
      if (getLinkedInProfileUrl(link) !== profileUrl) continue;
      const text = cleanInlineText(link);
      if (text && text.length <= 100) candidates.push(text);

      const image = link.querySelector && link.querySelector('img[alt]');
      const alt = image && cleanInlineText(image.getAttribute('alt') || '');
      if (alt && alt.length <= 100) candidates.push(alt.replace(/['’]s profile photo$/i, ''));

      const aria = link.getAttribute && cleanInlineText(link.getAttribute('aria-label') || '');
      const ariaMatch = aria && aria.match(/^View\s+(.+?)(?:['’]s)?\s+profile$/i);
      if (ariaMatch) candidates.push(ariaMatch[1]);
    }

    return candidates
      .filter(candidate => !/^(Message|More actions)$/i.test(candidate))
      .sort((a, b) => a.length - b.length)[0] || '';
  }

  function getLinkedInConnectionSegments(row) {
    const rendered = (row && row.innerText || '').split(/\n+/)
      .map(segment => cleanInlineText(segment))
      .filter(Boolean);
    return rendered.length > 0 ? rendered : collectDeepTextSegments(row)
      .map(segment => cleanInlineText(segment))
      .filter(Boolean);
  }

  function extractLinkedInConnectionsData(rows) {
    const headers = ['Name', 'Headline', 'Connected On', 'Profile URL'];
    const data = [headers];
    const links = [headers.map(() => null)];
    for (const row of normalizeLinkedInConnectionRows(rows)) {
      const profileLink = getLinkedInProfileLinks(row)[0];
      const profileUrl = getLinkedInProfileUrl(profileLink);
      const name = getLinkedInConnectionName(row, profileUrl);
      const extractedRow = buildLinkedInConnectionRow({
        name,
        profileUrl,
        segments: getLinkedInConnectionSegments(row)
      });
      if (!extractedRow[0] || !extractedRow[3]) continue;
      data.push(extractedRow);
      links.push([profileUrl, null, null, profileUrl]);
    }

    return { data, links };
  }

  // ─── Spotify Recents Helpers ─────────────────────────────

  const SPOTIFY_RECENTS_ENTITY_LINK_SELECTOR = [
    'a[href*="/episode/"]',
    'a[href*="/track/"]',
    'a[href*="/album/"]',
    'a[href*="/playlist/"]',
    'a[href*="/artist/"]',
    'a[href*="/show/"]',
    'a[href*="/collection/"]'
  ].join(',');

  const SPOTIFY_RECENTS_ROW_SELECTOR = [
    '[data-encore-id="listRow"]',
    '[role="listitem"]',
    'li'
  ].join(',');

  const SPOTIFY_RECENTS_RESCAN_SELECTOR = [
    SPOTIFY_RECENTS_ROW_SELECTOR,
    SPOTIFY_RECENTS_ENTITY_LINK_SELECTOR,
    '[aria-expanded][aria-label]'
  ].join(',');

  function isSpotifyRecentsPage() {
    return isSpotifyRecentsPath(location.hostname, location.pathname);
  }

  async function detectSpotifyRecents() {
    const rows = findSpotifyRecentsRows();
    if (rows.length < 1) return [];

    const extracted = await extractFeed('spotify-recents', rows);
    if (!extracted || extracted.data.length < 2) return [];

    const main = document.querySelector('main') || document.body;
    const container = rows.every(row => main.contains(row))
      ? findCommonContainer(main, rows)
      : document.body;

    return [{
      element: container,
      type: 'spotify-recents',
      initial: extracted,
      meta: {
        rows: extracted.data.length,
        cols: extracted.data[0].length,
        hasHeader: true,
        label: 'Spotify Recents'
      },
      _cardGridMeta: {
        container: container,
        rowSelector: SPOTIFY_RECENTS_RESCAN_SELECTOR,
        extractor: 'spotify-recents'
      }
    }];
  }

  function findSpotifyRecentsRows() {
    const stableRows = querySelectorAllDeep(SPOTIFY_RECENTS_ROW_SELECTOR)
      .filter(row => isVisible(row) && isSpotifyRecentsRow(row));
    const entityLinks = querySelectorAllDeep(SPOTIFY_RECENTS_ENTITY_LINK_SELECTOR)
      .filter(link => isVisible(link));
    const headings = querySelectorAllDeep('h1, h2, h3, h4');
    const expandables = querySelectorAllDeep('[aria-expanded][aria-label]')
      .filter(el => isVisible(el))
      .filter(el => getSpotifyExpandableTitle(el))
      .filter(el => getSpotifyRecentsDate(el, headings))
      .filter(el => collectSpotifyRecentsSegments(el).some(text => /\b(added|played)\b/i.test(text)));

    return normalizeSpotifyRecentsRows([...stableRows, ...entityLinks, ...expandables]);
  }

  function normalizeSpotifyRecentsRows(candidates) {
    const unique = [];
    const seen = new Set();

    for (const candidate of candidates || []) {
      if (!candidate || candidate.closest && candidate.closest('[' + DATA_ATTR + ']')) continue;
      const row = matchesSpotifyEntityLink(candidate)
        ? findSpotifyRecentsFallbackRow(candidate)
        : (candidate.matches && candidate.matches('[aria-expanded][aria-label]')
          ? findSpotifyRecentsFallbackRow(candidate)
          : candidate);
      if (!row || seen.has(row) || !isSpotifyRecentsRow(row)) continue;
      seen.add(row);
      unique.push(row);
    }

    // Keep the deepest matching row so a wrapping list item cannot swallow
    // several individual recents entries.
    return unique.filter(row => !unique.some(other => other !== row && row.contains(other)));
  }

  function matchesSpotifyEntityLink(el) {
    try {
      return !!(el && el.matches && el.matches(SPOTIFY_RECENTS_ENTITY_LINK_SELECTOR));
    } catch (e) {
      return false;
    }
  }

  function isSpotifyRecentsRow(row) {
    if (!row || row.closest && row.closest('[' + DATA_ATTR + ']')) return false;
    return getSpotifyRecentsEntityCandidates(row).length > 0 || !!getSpotifyExpandableTitle(row);
  }

  function findSpotifyRecentsFallbackRow(element) {
    if (!element) return null;

    const stable = element.closest ? element.closest(SPOTIFY_RECENTS_ROW_SELECTOR) : null;
    if (stable && countSpotifyEntityUrls(stable) <= 4) return stable;

    let current = element;
    let best = element;
    for (let depth = 0; depth < 8 && current && current.parentElement; depth++) {
      const parent = current.parentElement;
      const entityCount = countSpotifyEntityUrls(parent);
      if (entityCount > 4) break;

      const segments = collectSpotifyRecentsSegments(parent);
      if (segments.length >= 2) best = parent;
      if (parent.matches && parent.matches(SPOTIFY_RECENTS_ROW_SELECTOR)) return parent;
      if (parent === document.body || parent.tagName === 'MAIN') break;
      current = parent;
    }
    return best;
  }

  function countSpotifyEntityUrls(element) {
    return new Set(
      getSpotifyRecentsEntityCandidates(element).map(candidate => candidate.url)
    ).size;
  }

  function getSpotifyRecentsEntityCandidates(row) {
    if (!row) return [];
    const links = matchesSpotifyEntityLink(row)
      ? [row]
      : querySelectorAllDeep(SPOTIFY_RECENTS_ENTITY_LINK_SELECTOR, row);

    return links.map(link => {
      const href = link.getAttribute && (link.getAttribute('href') || link.href || '');
      const url = getSpotifyAbsoluteUrl(href);
      let title = cleanInlineText(link);
      if (!title && link.getAttribute) {
        const aria = link.getAttribute('aria-label') || link.getAttribute('title') || '';
        if (!/^(play|pause|more options|collapsed|expanded)\b/i.test(aria)) title = cleanInlineText(aria);
      }
      if (!title && link.querySelector) {
        const image = link.querySelector('img[alt], img[title]');
        title = image ? cleanInlineText(image.getAttribute('alt') || image.getAttribute('title') || '') : '';
      }
      return { url, title };
    }).filter(candidate => candidate.url && getSpotifyEntityType(candidate.url));
  }

  function getSpotifyAbsoluteUrl(href) {
    if (!href) return '';
    try {
      return new URL(href, location.origin).href;
    } catch (e) {
      return href;
    }
  }

  function getSpotifyExpandableTitle(row) {
    if (!row) return '';
    const expandable = row.matches && row.matches('[aria-expanded][aria-label]')
      ? row
      : (row.querySelector && row.querySelector('[aria-expanded][aria-label]'));
    if (!expandable) return '';

    const aria = expandable.getAttribute('aria-label') || '';
    const match = aria.match(/^(?:collapsed|expanded|collapse|expand)\s+(.+)$/i);
    return match ? cleanInlineText(match[1]) : '';
  }

  function collectSpotifyRecentsSegments(row) {
    if (!row) return [];
    const renderedText = (row.innerText || '').split(/\n+/)
      .map(text => cleanInlineText(text))
      .filter(Boolean);
    return renderedText.length > 0 ? renderedText : collectDeepTextSegments(row);
  }

  function getSpotifyRecentsDate(row, headings) {
    let date = '';

    for (const heading of headings) {
      const label = cleanInlineText(heading);
      if (!isSpotifyRecentsDateLabel(label)) continue;
      if (!heading.compareDocumentPosition) continue;

      const relation = heading.compareDocumentPosition(row);
      if (relation & Node.DOCUMENT_POSITION_FOLLOWING) {
        date = label;
      } else if (relation & Node.DOCUMENT_POSITION_PRECEDING) {
        break;
      }
    }
    return date;
  }

  function extractSpotifyRecentsData(rows) {
    const headers = ['Date', 'Title', 'Subtitle', 'Type', 'Details', 'URL'];
    const data = [headers];
    const links = [headers.map(() => null)];
    const headings = querySelectorAllDeep('h1, h2, h3, h4');
    for (const row of normalizeSpotifyRecentsRows(rows)) {
      const date = getSpotifyRecentsDate(row, headings);
      if (!date) continue;

      const candidates = getSpotifyRecentsEntityCandidates(row);
      const primary = pickSpotifyPrimaryEntity(candidates);
      const expandableTitle = getSpotifyExpandableTitle(row);
      const segments = collectSpotifyRecentsSegments(row);
      const title = primary && primary.title || expandableTitle || segments[0] || '';
      const url = primary && primary.url || '';
      const extractedRow = buildSpotifyRecentsRow({
        date,
        title,
        url,
        type: primary && primary.type || (expandableTitle ? 'Collection' : ''),
        segments
      });
      if (!extractedRow[1]) continue;

      const subtitleCandidate = candidates.find(candidate =>
        extractedRow[2] && candidate.title === extractedRow[2] && candidate.url !== url
      );
      data.push(extractedRow);
      links.push([
        null,
        url || null,
        subtitleCandidate ? subtitleCandidate.url : null,
        null,
        null,
        url || null
      ]);
    }

    return { data, links };
  }

  // ─── YouTube Playlist Helpers ───────────────────────────

  const YOUTUBE_PLAYLIST_ROW_SELECTOR = [
    'ytd-playlist-video-renderer',
    'ytd-playlist-panel-video-renderer',
    'ytd-video-renderer',
    'yt-lockup-view-model',
    'ytm-playlist-video-renderer',
    'ytm-compact-video-renderer'
  ].join(',');

  async function detectYouTubePlaylistVideos() {
    if (!isYouTubePlaylistPage()) return [];

    const rows = dedupeYouTubePlaylistRows(
      topLevelElements(querySelectorAllDeep(YOUTUBE_PLAYLIST_ROW_SELECTOR))
        .filter(row => isVisible(row))
        .filter(row => isYouTubePlaylistVideoRow(row))
    );

    if (rows.length < 1) return [];

    const extracted = await extractFeed('youtube-playlist', rows);
    if (!extracted || extracted.data.length < 2) return [];

    const container = findYouTubePlaylistContainer(rows);

    return [{
      element: container,
      type: 'youtube-playlist',
      initial: extracted,
      meta: {
        rows: extracted.data.length,
        cols: extracted.data[0].length,
        hasHeader: true,
        label: 'YouTube Playlist'
      },
      _cardGridMeta: {
        container: container,
        rowSelector: YOUTUBE_PLAYLIST_ROW_SELECTOR,
        extractor: 'youtube-playlist'
      }
    }];
  }

  function isYouTubePlaylistPage() {
    return isYouTubePlaylistPath(location.hostname, location.pathname, location.search);
  }

  function isYouTubePlaylistVideoRow(row) {
    if (!row || row.closest && row.closest('[' + DATA_ATTR + ']')) return false;
    if (isInYouTubeNonContentArea(row)) return false;

    const link = getYouTubePlaylistVideoLink(row);
    if (!link) return false;

    const title = getYouTubePlaylistTitle(row, link);
    return title.length > 0;
  }

  function isInYouTubeNonContentArea(row) {
    if (!row.closest) return false;
    return !!row.closest([
      'ytd-masthead',
      'ytd-guide-renderer',
      'ytd-mini-guide-renderer',
      'ytd-popup-container',
      'ytd-menu-popup-renderer',
      'tp-yt-paper-dialog',
      'yt-chip-cloud-renderer',
      'ytd-feed-filter-chip-bar-renderer',
      'tp-yt-paper-tabs',
      '[role="tablist"]'
    ].join(','));
  }

  function dedupeYouTubePlaylistRows(rows) {
    if (duplicatePolicy !== 'current') return rows;
    const seen = new Set();
    const unique = [];

    for (const row of rows) {
      const link = getYouTubePlaylistVideoLink(row);
      const title = getYouTubePlaylistTitle(row, link);
      const key = link ? getYouTubeAbsoluteUrl(link.getAttribute('href') || link.href || '') : title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(row);
    }

    return unique;
  }

  function extractYouTubePlaylistVideoData(rows) {
    const headers = ['Title', 'Channel', 'Views', 'Age', 'Duration', 'URL'];
    const data = [headers];
    const links = [headers.map(() => null)];

    for (const row of rows) {
      const videoLink = getYouTubePlaylistVideoLink(row);
      const url = videoLink ? getYouTubeAbsoluteUrl(videoLink.getAttribute('href') || videoLink.href || '') : '';
      const title = getYouTubePlaylistTitle(row, videoLink);
      if (!title) continue;

      const channel = getYouTubePlaylistChannelInfo(row);
      const metadata = getYouTubePlaylistMetadata(row);
      const duration = getYouTubePlaylistDuration(row);

      data.push([
        title,
        channel.name,
        metadata.views,
        metadata.age,
        duration,
        url
      ]);
      links.push([
        url || null,
        channel.url || null,
        null,
        null,
        null,
        url || null
      ]);
    }

    return { data, links };
  }

  function getYouTubePlaylistVideoLink(row) {
    const preferredSelectors = [
      'a#video-title[href]',
      'a[title][href*="/watch"]',
      'a[title][href*="/shorts/"]',
      'a[aria-label][href*="/watch"]',
      'a[aria-label][href*="/shorts/"]',
      'h3 a[href]',
      'a.yt-lockup-metadata-view-model__title[href]'
    ];

    for (const selector of preferredSelectors) {
      const link = querySelectorAllDeep(selector, row).find(el => isYouTubeVideoLink(el));
      if (link) return link;
    }

    return querySelectorAllDeep('a[href]', row).find(el => isYouTubeVideoLink(el)) || null;
  }

  function isYouTubeVideoLink(link) {
    if (!link || !link.getAttribute) return false;
    const href = link.getAttribute('href') || link.href || '';
    return /(^|\/)watch\?/.test(href) || href.includes('/shorts/');
  }

  function getYouTubePlaylistTitle(row, videoLink) {
    const titleSelectors = [
      '#video-title',
      'a#video-title',
      'h3 a[href]',
      'a.yt-lockup-metadata-view-model__title[href]',
      '[class*="title"] a[href*="/watch"]',
      '[class*="title"] a[href*="/shorts/"]'
    ];

    for (const selector of titleSelectors) {
      const el = querySelectorAllDeep(selector, row).find(node => {
        if (node.tagName === 'A' && !isYouTubeVideoLink(node)) return false;
        return cleanYouTubeTitleText(getYouTubeTextCandidate(node)).length > 0;
      });
      if (el) return cleanYouTubeTitleText(getYouTubeTextCandidate(el));
    }

    return cleanYouTubeTitleText(videoLink ? getYouTubeTextCandidate(videoLink) : '');
  }

  function getYouTubeTextCandidate(el) {
    if (!el) return '';
    if (el.getAttribute) {
      const title = el.getAttribute('title') || '';
      const text = cleanInlineText(el);
      const aria = el.getAttribute('aria-label') || '';
      return title || text || aria;
    }
    return cleanInlineText(el);
  }

  function cleanYouTubeTitleText(text) {
    return (text || '')
      .replace(/\s+-\s+YouTube$/i, '')
      .replace(/\bVerified\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getYouTubePlaylistChannelInfo(row) {
    const channelSelectors = [
      'ytd-channel-name a[href]',
      '#channel-name a[href]',
      'a[href^="/@"]',
      'a[href*="youtube.com/@"]',
      'a[href^="/channel/"]',
      'a[href*="youtube.com/channel/"]',
      'a[href^="/c/"]',
      'a[href^="/user/"]'
    ];

    for (const selector of channelSelectors) {
      const link = querySelectorAllDeep(selector, row).find(el => {
        const href = el.getAttribute('href') || el.href || '';
        return !isYouTubeVideoLink(el) && isYouTubeChannelHref(href) && cleanInlineText(el);
      });
      if (link) {
        return {
          name: cleanYouTubeChannelText(cleanInlineText(link)),
          url: getYouTubeAbsoluteUrl(link.getAttribute('href') || link.href || '')
        };
      }
    }

    const title = getYouTubePlaylistTitle(row, getYouTubePlaylistVideoLink(row));
    const lines = getYouTubeRowLines(row).filter(line => line !== title);
    const fallback = lines.find(line =>
      !isYouTubeDurationText(line) &&
      !/\bviews?\b/i.test(line) &&
      !isYouTubeAgeText(line)
    );

    return {
      name: cleanYouTubeChannelText(fallback || ''),
      url: null
    };
  }

  function isYouTubeChannelHref(href) {
    return /\/(@|channel\/|c\/|user\/)/.test(href || '');
  }

  function cleanYouTubeChannelText(text) {
    return (text || '')
      .replace(/\bVerified\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getYouTubePlaylistMetadata(row) {
    const candidates = [
      ...getYouTubeMetadataParts(row),
      ...getYouTubeRowLines(row)
    ];

    let views = '';
    let age = '';

    for (const candidate of candidates) {
      const parts = candidate.split(/\s*[·•]\s*/).map(part => part.trim()).filter(Boolean);
      for (const part of parts) {
        if (!views && /\bviews?\b/i.test(part)) views = part;
        if (!age && isYouTubeAgeText(part)) age = part;
      }
      if (views && age) break;
    }

    return { views, age };
  }

  function getYouTubeMetadataParts(row) {
    const selectors = [
      '#metadata-line span',
      '.inline-metadata-item',
      '.yt-content-metadata-view-model__metadata-row span',
      '.yt-lockup-metadata-view-model__metadata span',
      '[class*="metadata"] span'
    ];
    const parts = [];
    const seen = new Set();

    for (const selector of selectors) {
      for (const el of querySelectorAllDeep(selector, row)) {
        const text = cleanInlineText(el);
        if (!text || seen.has(text) || isYouTubeDurationText(text)) continue;
        seen.add(text);
        parts.push(text);
      }
    }

    return parts;
  }

  function getYouTubePlaylistDuration(row) {
    const durationSelectors = [
      'ytd-thumbnail-overlay-time-status-renderer',
      '.ytd-thumbnail-overlay-time-status-renderer',
      '.badge-shape-wiz__text',
      '.yt-badge-shape__text',
      '[class*="time-status"]',
      '[class*="thumbnail-overlay-time"]'
    ];

    for (const selector of durationSelectors) {
      for (const el of querySelectorAllDeep(selector, row)) {
        const duration = extractYouTubeDuration(cleanInlineText(el));
        if (duration) return duration;
      }
    }

    for (const line of getYouTubeRowLines(row)) {
      const duration = extractYouTubeDuration(line);
      if (duration) return duration;
    }

    return '';
  }

  function getYouTubeRowLines(row) {
    const text = (row.innerText || row.textContent || '').replace(/\r/g, '\n');
    return text.split('\n')
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  function extractYouTubeDuration(text) {
    const match = (text || '').match(/\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b/);
    return match ? match[0] : '';
  }

  function isYouTubeDurationText(text) {
    return !!extractYouTubeDuration(text);
  }

  function isYouTubeAgeText(text) {
    return /\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b/i.test(text || '') ||
      /\b(?:streamed|premiered)\b/i.test(text || '');
  }

  function findYouTubePlaylistContainer(rows) {
    const first = rows[0];
    if (!first) return document.body;

    const preferred = first.closest && first.closest([
      'ytd-playlist-video-list-renderer',
      'yt-list-view-model',
      'ytd-section-list-renderer',
      'ytd-item-section-renderer',
      'ytd-rich-grid-renderer',
      '#contents'
    ].join(','));

    if (preferred && rows.every(row => preferred.contains(row))) return preferred;

    const common = findCommonContainer(document.body, rows);
    if (common && common !== document.body) return common;

    return first.parentElement || first;
  }

  function getYouTubeAbsoluteUrl(value) {
    if (!value) return '';
    try {
      return new URL(value, location.href).href;
    } catch (e) {
      return value;
    }
  }

  // ─── Card Grid Helpers ──────────────────────────────────

  /**
   * Check if an element has any meaningful direct text content
   * (not just whitespace or empty).
   */
  function hasSignificantText(el) {
    const text = (el.innerText || el.textContent || '').trim();
    return text.length > 0;
  }

  /**
   * Analyze card structure to find CSS selectors for text-bearing elements.
   * Samples first N cards to discover stable patterns.
   * Returns array of { selector, type: 'stable'|'variable', label }.
   */
  function buildFieldMap(cards) {
    const SAMPLE_SIZE = Math.min(5, cards.length);
    const sample = cards.slice(0, SAMPLE_SIZE);

    // For each sampled card, extract field descriptors
    const allDescriptors = sample.map(card => extractFieldDescriptors(card));

    // Count how often each selector appears across sampled cards
    const selectorFreq = {};   // selector -> count of cards it appears in
    const selectorCounts = {}; // selector -> array of match counts per card

    for (const descriptors of allDescriptors) {
      const seenInThisCard = new Set();
      for (const desc of descriptors) {
        if (!seenInThisCard.has(desc.selector)) {
          seenInThisCard.add(desc.selector);
          selectorFreq[desc.selector] = (selectorFreq[desc.selector] || 0) + 1;
          if (!selectorCounts[desc.selector]) selectorCounts[desc.selector] = [];
          selectorCounts[desc.selector].push(desc.matchCount);
        }
      }
    }

    // Promote selectors appearing in 60%+ of sampled cards
    const threshold = SAMPLE_SIZE * 0.6;
    const fieldMap = [];

    for (const [selector, freq] of Object.entries(selectorFreq)) {
      if (freq < threshold) continue;

      const counts = selectorCounts[selector];
      const avgCount = counts.reduce((a, b) => a + b, 0) / counts.length;

      fieldMap.push({
        selector: selector,
        type: avgCount <= 1.2 ? 'stable' : 'variable',
        label: selectorToLabel(selector)
      });
    }

    // Sort: stable fields first, then by selector specificity (class > tag path)
    fieldMap.sort((a, b) => {
      if (a.type === 'stable' && b.type !== 'stable') return -1;
      if (a.type !== 'stable' && b.type === 'stable') return 1;
      // Prefer class-based selectors
      const aHasClass = a.selector.includes('.');
      const bHasClass = b.selector.includes('.');
      if (aHasClass && !bHasClass) return -1;
      if (!aHasClass && bHasClass) return 1;
      return 0;
    });

    return fieldMap;
  }

  /**
   * Walk one card's DOM to find text-bearing elements and build selectors.
   * Returns array of { selector, matchCount }.
   */
  function extractFieldDescriptors(card) {
    const descriptors = [];
    const seenSelectors = new Set();
    const MAX_DEPTH = 6;

    function walk(el, depth) {
      if (depth > MAX_DEPTH) return;
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return;

      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'svg') return;

      // Skip hidden elements
      try {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return;
      } catch (e) {}

      // Check if this element has direct text content (not just from children)
      const hasDirectText = Array.from(el.childNodes).some(
        n => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0
      );

      // Also check for img alt text
      const isImg = tag === 'img' && (el.alt || el.title);

      if (hasDirectText || isImg) {
        const selector = buildSelector(el, card);
        if (selector && !seenSelectors.has(selector)) {
          seenSelectors.add(selector);
          // Count how many elements this selector matches within the card
          try {
            const matchCount = card.querySelectorAll(selector).length;
            descriptors.push({ selector, matchCount });
          } catch (e) {
            // Invalid selector — skip
          }
        }
      }

      // Recurse into children (light DOM only)
      for (const child of el.children) {
        walk(child, depth + 1);
      }

      // Also recurse into shadow root if present (one level)
      const sr = getShadowRoot(el);
      if (sr) {
        // Walk slotted content projected into shadow root
        const slots = sr.querySelectorAll('slot');
        if (slots.length > 0) {
          for (const slot of slots) {
            const assigned = slot.assignedElements({ flatten: true });
            for (const assignedEl of assigned) {
              walk(assignedEl, depth + 1);
            }
          }
        }
      }
    }

    // Start walking from card's children (not card itself)
    for (const child of card.children) {
      walk(child, 0);
    }

    return descriptors;
  }

  /**
   * Build a CSS selector for a text-bearing element relative to an ancestor card.
   * Prefers class-based selectors; falls back to tag paths.
   */
  function buildSelector(el, ancestor) {
    // Strategy 1: Use a distinctive class name
    const classes = Array.from(el.classList);
    const distinctive = classes.filter(c => isDistinctiveClass(c));
    if (distinctive.length > 0) {
      // Use the most specific class (longest, often BEM-style)
      distinctive.sort((a, b) => b.length - a.length);
      return '.' + distinctive[0];
    }

    // Strategy 2: Custom element tag + child selector
    // e.g., cc-app-tag p
    let current = el;
    const parts = [];
    while (current && current !== ancestor) {
      const tag = current.tagName.toLowerCase();
      if (tag.includes('-')) {
        // Found a custom element ancestor — build selector from here
        parts.unshift(tag);
        parts.push(el.tagName.toLowerCase());
        return parts.join(' ');
      }
      current = current.parentElement;
    }

    // Strategy 3: Simple tag path from ancestor
    // Build a path like "div > span" but only if it's reasonably unique
    const tagPath = [];
    current = el;
    let depth = 0;
    while (current && current !== ancestor && depth < 4) {
      tagPath.unshift(current.tagName.toLowerCase());
      current = current.parentElement;
      depth++;
    }
    if (tagPath.length >= 2) {
      return tagPath.join(' > ');
    }

    // Strategy 4: Just the tag name (least specific)
    return el.tagName.toLowerCase();
  }

  /**
   * Filter out utility/framework CSS classes (Tailwind, Bootstrap, Ionic, etc.)
   * Returns true if the class name likely represents a meaningful component/field.
   */
  function isDistinctiveClass(cls) {
    if (!cls || cls.length < 3) return false;

    // Reject common utility patterns
    const utilityPatterns = [
      /^(sm|md|lg|xl|2xl):/,       // Tailwind responsive
      /^(hover|focus|active|group):/,// Tailwind states
      /^(p|m|w|h|min|max)-/,       // Tailwind spacing/sizing
      /^(flex|grid|block|inline|hidden|relative|absolute|fixed|sticky)/,
      /^(text|font|bg|border|rounded|shadow|opacity|transition|transform|z)-/,
      /^(col|row)-/,
      /^(gap|space|overflow|cursor|pointer|select|align|justify|items|self)/,
      /^(d-|col-|row-|btn-|form-|nav-|bg-|text-|border-|rounded-|shadow-)/, // Bootstrap
      /^(ion-|sc-|hydrated|md|ios)/, // Ionic/Stencil internal
      /^(ng-|cdk-|mat-)/,          // Angular Material
      /^(v-|vue-)/,                // Vue
      /^(css-|emotion-|styled-)/,  // CSS-in-JS
      /^(chakra-|ant-|el-|van-)/,  // Component libraries
      /^_/,                        // Private/generated
      /^[a-z]{1,2}$/,             // Single/double letter classes
    ];

    for (const pattern of utilityPatterns) {
      if (pattern.test(cls)) return false;
    }

    // Reject pure numeric or hash-based classes (CSS modules)
    if (/^[a-zA-Z0-9_]{1,6}$/.test(cls) && /\d/.test(cls)) return false;

    return true;
  }

  /**
   * Extract 2D data array from cards using discovered field selectors.
   * First row is headers derived from selector labels.
   * Returns { data, links } where links is the parallel href matrix.
   */
  function extractCardData(cards, fieldMap) {
    const headers = fieldMap.map(f => f.label);
    const data = [headers];
    const links = [headers.map(() => null)];

    for (const card of cards) {
      const row = [];
      const rowLinks = [];
      for (const field of fieldMap) {
        try {
          if (field.type === 'stable') {
            const el = card.querySelector(field.selector);
            if (el) {
              if (el.tagName === 'IMG') {
                row.push((el.alt || el.title || '').trim());
                rowLinks.push(null);
              } else {
                row.push((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim());
                rowLinks.push(getElementLink(el));
              }
            } else {
              row.push('');
              rowLinks.push(null);
            }
          } else {
            // Variable field — multiple matches, join with separator
            const els = card.querySelectorAll(field.selector);
            const values = [];
            for (const el of els) {
              const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
              if (text) values.push(text);
            }
            row.push(values.join('; '));
            rowLinks.push(null);
          }
        } catch (e) {
          row.push('');
          rowLinks.push(null);
        }
      }
      if (row.some(cell => cell.trim() !== '')) {
        data.push(row);
        links.push(rowLinks);
      }
    }

    return { data, links };
  }

  /**
   * Convert a CSS selector into a human-readable column header.
   * ".person-name__full-name" → "Full Name"
   * "cc-app-tag p" → "App Tag"
   */
  function selectorToLabel(selector) {
    let label = selector;

    // Strip leading dot for class selectors
    if (label.startsWith('.')) {
      label = label.slice(1);
    }

    // For compound selectors like "cc-app-tag p", use the custom element part
    if (label.includes(' ')) {
      const parts = label.split(/\s+/);
      // Find the most descriptive part (prefer custom element tags or classes)
      const custom = parts.find(p => p.includes('-'));
      if (custom) {
        label = custom.replace(/^\./, '');
      } else {
        label = parts[parts.length - 1];
      }
    }

    // Remove tag prefixes for custom elements: "cc-people-card" → "people-card"
    label = label.replace(/^[a-z]+-/, '');

    // Handle BEM: "person-name__full-name" → "full-name"
    if (label.includes('__')) {
      label = label.split('__').pop();
    }

    // Handle BEM modifiers: "button--active" → "button"
    if (label.includes('--')) {
      label = label.split('--')[0];
    }

    // Convert kebab-case to Title Case
    label = label
      .replace(/-/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim();

    // Fallback if empty
    if (!label) label = 'Field';

    return label;
  }

  /**
   * Find the best container element for overlay highlighting.
   * Walks up from the direct parent of cards to find a meaningful container.
   */
  function findBestContainerElement(container, cards) {
    // If the container is a custom element, use it directly
    if (container.tagName.toLowerCase().includes('-')) {
      return container;
    }

    // Walk up at most 2 levels to find a custom element or semantic container
    let current = container;
    for (let i = 0; i < 2; i++) {
      const parent = current.parentElement;
      if (!parent || parent === document.body) break;
      const parentTag = parent.tagName.toLowerCase();
      if (parentTag.includes('-')) return parent;
      if (parentTag === 'section' || parentTag === 'main' || parentTag === 'article') return parent;
      current = parent;
    }

    return container;
  }

  // ─── Data Extraction ─────────────────────────────────────

  function singleImageLabel(cell, anchor) {
    const images = cell.querySelectorAll('img');
    if (images.length !== 1 || (anchor && !anchor.contains(images[0]))) return '';
    return images[0].alt || images[0].title || '';
  }

  // Reading innerText on every td can force a style/layout flush. Plain text
  // and a single text wrapper or link need neither layout nor selector walks.
  function readHtmlCell(cell, row, links, index) {
    if (!cell.childElementCount) {
      row[index] = (cell.textContent || '').replace(/\s+/g, ' ').trim();
      links[index] = null;
      return;
    }
    const child = cell.firstElementChild;
    if (child && child === cell.firstChild && child === cell.lastChild &&
        (child.tagName === 'A' || (child.tagName === 'SPAN' && !child.childElementCount))) {
      row[index] = (cell.textContent || '').replace(/\s+/g, ' ').trim();
      if (!row[index] && child.tagName === 'A') row[index] = singleImageLabel(cell);
      links[index] = child.tagName === 'A' && row[index] && child.hasAttribute('href') ? child.href || null : null;
      return;
    }
    // Rich content (including nested tables) needs rendered separators.
    let text = (cell.innerText ?? cell.textContent ?? '').trim();
    // innerText is empty for visibility:hidden cells, which may still be included.
    if (!text && getComputedStyle(cell).visibility === 'hidden') text = (cell.textContent || '').trim();
    row[index] = text ? text.replace(/\s+/g, ' ') : singleImageLabel(cell);
    links[index] = getElementLink(cell, text);
  }

  // Carry one active value per column, even for very large rowspans.
  // Without an output row this is also the metadata-only width calculation.
  async function htmlRow(cells, pending, ri, pause, row, links, check) {
    let ci = 0;
    let index = 0, steps = 0;
    const count = cells.length;
    while (index < count || ci < pending.length) {
      if (++steps % 64 === 0) {
        const wait = pause();
        if (wait) { await wait; check?.(); }
      }
      const span = pending[ci];
      if (span && span.end > ri) {
        if (row) { row[ci] = span.text; links[ci] = span.href; }
        ci++;
      } else if (index < count) {
        const cell = cells[index++];
        if (row) readHtmlCell(cell,row,links,ci);
        const end = ri + (cell.rowSpan || 1);
        const columns = cell.colSpan || 1;
        for (let j = 0; j < columns; j++, ci++) {
          if (row && j) { row[ci] = ''; links[ci] = null; }
          if (end > ri + 1) pending[ci] = {end, text:row?.[ci], href:links?.[ci]};
        }
      } else {
        if (row) { row[ci] = ''; links[ci] = null; }
        ci++;
      }
    }
    return ci;
  }

  function recordId(node) {
    return node?.getAttribute('data-record-id') || node?.getAttribute('data-row-key') ||
      node?.getAttribute('data-id') || null;
  }

  async function extractStatic(entry, limit = Infinity, check, prefix) {
    const {element, type, meta} = entry;
    const html = type === 'html-table', aria = type === 'aria-table';
    const rows = html ? element.rows : aria ? ariaRows(element) : element.children;
    const pause = timeSlice(html ? 12 : 14);
    const pending = [];
    const data = prefix?.data.slice(0,limit) || [];
    const links = prefix?.links.slice(0,limit) || [];
    const ids = prefix?.ids.slice(0,limit) || [];
    const elements = prefix?.elements.slice(0,limit) || [];
    // Publish only complete rows to an intervening bounded preview. Page
    // captures use a separate read and must never share this buffer.
    if (check && html && !entry.spans && limit === Infinity) {
      entry.prefix = {data,links,ids,elements,base:document.baseURI};
    }
    let width = meta.cols;
    const length = rows.length;
    for (let i = data.length; i < length && data.length < limit; i++) {
      if (!(i % 4)) {
        const wait = pause();
        if (wait) { await wait; check?.(); }
      }
      const el = rows[i];
      if (!html && !aria && (signature(el) !== entry.signature || !isVisible(el))) continue;
      const cells = html ? el.cells : aria ? querySelectorAllDeep(ARIA_CELLS, el) : el.children;
      if (aria && !cells.length) continue;
      const count = cells.length;
      const row = [], urls = [];
      if (html && entry.spans) await htmlRow(cells, pending, i, pause, row, urls, check);
      else if (html) {
        for (let j = 0; j < count; j++) {
          if (j && !(j % 64)) {
            const wait = pause();
            if (wait) { await wait; check?.(); }
          }
          readHtmlCell(cells[j], row, urls, j);
        }
      } else {
        for (let j = 0; j < count; j++) {
          const cell = cells[j];
          // Preserve rendered text (including CSS text transforms) on plain
          // cells. Only descendants can require anchor and image queries.
          if (!cell.childElementCount && !getShadowRoot(cell)) {
            row.push((cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim());
            urls.push(cell.tagName === 'A' ? getElementLink(cell) : null);
          } else {
            row.push(getCellText(cell));
            urls.push(getElementLink(cell));
          }
        }
      }
      width = Math.max(width, row.length);
      data.push(row);
      links.push(urls);
      ids.push(recordId(el));
      elements.push(el);
    }
    for (let i = 0; i < data.length; i++) {
      if (!(i % 256)) { const wait = pause(); if (wait) await wait; }
      while (data[i].length < width) { data[i].push(''); links[i].push(null); }
    }
    return {data, links, ids, elements};
  }

  function invalidateSnapshot(entry) {
    entry.revision++;
    entry.dirty = true;
    entry.snapshot = null;
    entry.extraction = null;
    entry.prefix = null;
  }

  function checkRevision(entry, revision) {
    if (entry.observer?.takeRecords().length) invalidateSnapshot(entry);
    if (entry.revision !== revision) throw new Error('The table changed. Refresh detection and try again.');
  }

  async function readEntry(entry, limit = Infinity) {
    if (entry.acc) {
      if (entry.drain) await entry.drain;
      const acc = entry.acc;
      if (!entry._cardGridMeta) return acc;
      // Keep the header first, even when backfill produces negative ordinals.
      const order = acc.data.map((_,i) => i).sort((a,b) =>
        (acc.positions[a] ?? -Infinity) - (acc.positions[b] ?? -Infinity));
      return {data:order.map(i=>acc.data[i]),links:order.map(i=>acc.links[i])};
    }
    if (!entry.element.isConnected) throw new Error('The table was replaced. Refresh detection.');
    if (entry.observer?.takeRecords().length) invalidateSnapshot(entry);
    if (entry.snapshot && entry.base === document.baseURI) return entry.snapshot;
    // A bounded preview should never have to wait for the entire table.
    if (limit < (entry.size ?? entry.meta.rows)) return readStatic(entry,limit);
    if (entry.extraction) return entry.extraction;
    const work = readStatic(entry,Infinity);
    entry.extraction = work;
    try { return await work; }
    finally {
      if (entry.extraction === work) {
        entry.extraction = null;
        entry.prefix = null;
      }
    }
  }

  async function readStatic(entry, limit) {
    const revision = entry.revision;
    const pass = generation, base = document.baseURI;
    function check() {
      if (pass !== generation || entry.acc || base !== document.baseURI || !entry.element.isConnected) throw stale();
      checkRevision(entry,revision);
    }
    if (entry.dirty) {
      const fresh = entry.type === 'html-table' ? await htmlCandidate(entry.element, timeSlice())
        : entry.type === 'aria-table' ? await ariaCandidate(entry.element, timeSlice()) : null;
      check();
      if (entry.type === 'div-table') {
        // Read all matching rows once to determine the changed dimensions.
        limit = Infinity;
      } else if (!fresh || fresh._cardGridMeta || fresh.meta.cols !== entry.meta.cols ||
                 fresh.meta.hasHeader !== entry.meta.hasHeader || fresh.meta.label !== entry.meta.label) {
        throw new Error('Table structure changed. Refresh detection.');
      } else {
        entry.meta = fresh.meta;
        entry.size = fresh.size;
        entry.spans = fresh.spans;
      }
      entry.dirty = false;
    }
    // Only ordinary HTML rows can resume without carrying rowspan state.
    const reusable = entry.type === 'html-table' && !entry.spans;
    const prefix = reusable && entry.prefix?.base === base ? entry.prefix : null;
    const fresh = await extractStatic(entry, limit, check, prefix);
    check();
    if (!fresh.data.length || fresh.data[0].length !== entry.meta.cols) {
      throw new Error('Table structure changed. Refresh detection.');
    }
    if (entry.meta.hasHeader) {
      const heading = JSON.stringify(fresh.data[0]);
      if (entry.heading && heading !== entry.heading) throw stale();
      entry.heading = heading;
    }
    if (limit >= (entry.size ?? entry.meta.rows) || limit === Infinity) {
      if (cachedEntry && cachedEntry !== entry) cachedEntry.snapshot = null;
      cachedEntry = entry;
      if (entry.size == null) entry.meta.rows = fresh.data.length;
      else { entry.size = fresh.data.length; countRows(entry); }
      entry.base = document.baseURI;
      entry.snapshot = fresh;
      entry.prefix = null;
    } else if (reusable && !entry.snapshot && fresh.data.length > (prefix?.data.length || 0)) {
      entry.prefix = {...fresh,base};
    }
    return fresh;
  }

  function warmHtmlTable(tables) {
    let largest;
    for (const entry of tables) {
      if (entry.type !== 'html-table' || entry.acc) continue;
      if (!largest || entry.meta.rows * entry.meta.cols > largest.meta.rows * largest.meta.cols) largest = entry;
    }
    if (!largest) return;
    const start = () => {
      if (tables !== detectedTables || !isActive || largest.acc || operation || cachedEntry ||
          (selectedTable && selectedTable !== largest) || detectedUrl !== routeKey()) return;
      // A changed source is revalidated by the next explicit read.
      readEntry(largest).catch(() => {});
    };
    if (globalThis.requestIdleCallback) requestIdleCallback(start, {timeout:100});
    else setTimeout(start,0);
  }

  function getCellText(cell) {
    if (cell.closest && cell.closest('[' + DATA_ATTR + ']')) return '';

    // If cell has a shadow root, use deep text extraction
    if (getShadowRoot(cell)) {
      return getDeepText(cell);
    }

    // If cell contains only an anchor, get its text
    const links = cell.querySelectorAll('a');
    const linkText = links.length === 1 ? links[0].textContent.trim() : '';
    if (linkText && linkText === cell.textContent.trim()) {
      return linkText.replace(/\s+/g, ' ');
    }

    // If cell contains only an image, get its alt text
    if (!cell.textContent.trim()) {
      const label = singleImageLabel(cell);
      if (label) return label;
    }

    const text = cell.innerText || cell.textContent || '';
    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * If a cell (or field element) is "essentially a link" — itself an anchor
   * with href, or wraps a single anchor whose text matches the cell text —
   * return that href. Otherwise null.
   */
  function getElementLink(el, text) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (el.tagName === 'A' && el.getAttribute('href')) return el.href || null;
    let anchors;
    try {
      anchors = el.querySelectorAll('a[href]');
    } catch (e) {
      return null;
    }
    if (anchors.length !== 1) return null;
    const linkText = (anchors[0].textContent || '').trim();
    const elText = typeof text === 'string' ? text : (el.textContent || '').trim();
    if (!linkText && !elText && singleImageLabel(el, anchors[0])) return anchors[0].href || null;
    if (!linkText || !elText) return null;
    if (linkText === elText || elText.startsWith(linkText) || elText.endsWith(linkText)) {
      return anchors[0].href || null;
    }
    return null;
  }


  // ─── Overlay / UI ────────────────────────────────────────

  function ensureOverlay() {
    if (overlayEl && document.body.contains(overlayEl)) return;
    overlayEl = document.createElement('div');
    overlayEl.id = 'tablecopy-highlight';
    overlayEl.setAttribute(DATA_ATTR, 'true');
    document.body.appendChild(overlayEl);
  }

  const OVERLAY_LABEL_SPACE = 30;

  function showOverlay(element, label) {
    ensureOverlay();
    const rect = element.getBoundingClientRect();
    overlayEl.style.display = 'block';
    overlayEl.style.left = (rect.left + window.scrollX) + 'px';
    overlayEl.style.top = (rect.top + window.scrollY) + 'px';
    overlayEl.style.width = rect.width + 'px';
    overlayEl.style.height = rect.height + 'px';
    overlayEl.setAttribute('data-label', label || '');
    overlayEl.classList.remove('selected');
    // The label normally sits 30px above the table. When that would be off
    // the top of the viewport, move it inside the table at the visible top.
    if (rect.top >= OVERLAY_LABEL_SPACE) {
      overlayEl.classList.remove('label-inside');
      overlayEl.style.removeProperty('--tablecopy-label-top');
    } else {
      const offset = Math.max(4, Math.min(4 - rect.top, rect.height - OVERLAY_LABEL_SPACE));
      overlayEl.classList.add('label-inside');
      overlayEl.style.setProperty('--tablecopy-label-top', offset + 'px');
    }
  }

  function showSelectedOverlay(element, label) {
    showOverlay(element, label);
    overlayEl.classList.add('selected');
  }

  function hideOverlay() {
    outlinedTable = null;
    if (overlayEl) overlayEl.style.display = 'none';
  }

  function showToast(message) {
    const existing = document.querySelector('.tablecopy-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = 'tablecopy-toast';
    toast.setAttribute(DATA_ATTR, 'true');
    toast.textContent = message;
    document.body.appendChild(toast);

    requestAnimationFrame(() => {
      toast.classList.add('show');
    });

    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    }, 2000);
  }

  // ─── Event Handlers ──────────────────────────────────────

  // rAF/time-throttled wrapper: mousemove fires far more often than we need
  // to re-scan the detected-tables array. Coalesce to at most one run per
  // animation frame (~16 ms), using the most recent cursor position.
  let mouseMoveScheduled = false;
  let lastMouseEvent = null;
  // Crosshair on the element under the pointer only. A page-wide cursor rule
  // makes Chrome restyle every element when select mode turns on, which froze
  // a 5,000-row page for about 120 ms. Setting it on one element at a time is
  // what the old :hover rule did, without the full restyle.
  let cursorEl = null;
  let cursorPrev = null;

  function restoreCursor() {
    if (!cursorEl) return;
    const [value, priority, hadStyle] = cursorPrev;
    if (value) cursorEl.style.setProperty('cursor', value, priority);
    else {
      cursorEl.style.removeProperty('cursor');
      if (!hadStyle && !cursorEl.getAttribute('style')) cursorEl.removeAttribute('style');
    }
    cursorEl = null;
    cursorPrev = null;
  }

  function handleMouseOver(e) {
    const el = e.target;
    if (el === cursorEl) return;
    restoreCursor();
    if (!isPicking || !el?.style || el === document.documentElement) return;
    if (el.closest && el.closest('[' + DATA_ATTR + ']')) return;
    cursorPrev = [el.style.getPropertyValue('cursor'), el.style.getPropertyPriority('cursor'), el.hasAttribute('style')];
    el.style.setProperty('cursor', 'crosshair', 'important');
    cursorEl = el;
  }

  function handleMouseMoveThrottled(e) {
    lastMouseEvent = e;
    if (mouseMoveScheduled) return;
    mouseMoveScheduled = true;
    requestAnimationFrame(() => {
      mouseMoveScheduled = false;
      if (lastMouseEvent) handleMouseMove(lastMouseEvent);
    });
  }

  function handleMouseMove(e) {
    if (!isPicking) return;
    if (detectedUrl !== routeKey()) { cancelPicking(); return; }

    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (!target || (target.closest && target.closest('[' + DATA_ATTR + ']'))) {
      if (!selectedTable) hideOverlay();
      return;
    }

    // Find which detected table contains the cursor.
    // Must account for shadow DOM: the target might be inside a shadow root
    // of a custom element that's a child of the detected container.
    const match = findTableAt(target);

    if (match) {
      if (match.element !== hoveredElement) {
        hoveredElement = match.element;
        countRows(match);
        const label = match.meta.rows + ' rows \u00d7 ' + match.meta.cols + ' cols';
        if (selectedTable && selectedTable.element === match.element) {
          showSelectedOverlay(match.element, '\u2713 ' + label);
        } else {
          showOverlay(match.element, label);
        }
      }
    } else {
      hoveredElement = null;
      if (selectedTable) {
        const label = selectedTable.meta.rows + ' rows \u00d7 ' + selectedTable.meta.cols + ' cols';
        showSelectedOverlay(selectedTable.element, '\u2713 ' + label);
      } else {
        hideOverlay();
      }
    }
  }

  function handleKeydown(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    cancelPicking();
  }

  function cancelPicking() {
    const copy = pendingCopy;
    stopPicking();
    hideOverlay();
    if (copy?.release) deactivate();
  }

  function handleClick(e) {
    if (!isPicking) return;
    if (operation || detectedUrl !== routeKey()) return;
    const target = e.target;
    if (target.closest && target.closest('[' + DATA_ATTR + ']')) return;

    const match = findTableAt(target);

    if (match) {
      e.preventDefault();
      e.stopPropagation();
      const copy = pendingCopy;
      stopPicking();
      if (copy) {
        copyEntry(match, copy.request).catch(error => showToast(error.message))
          .finally(() => { if (copy.release) return deactivate(); });
        return;
      }
      selectedTable = match;
      selectedTableIndex = detectedTables.indexOf(match);
      countRows(match);
      const label = '\u2713 ' + match.meta.rows + ' rows \u00d7 ' + match.meta.cols + ' cols';
      showSelectedOverlay(match.element, label);
      showToast('Table selected \u2014 ' + match.meta.rows + ' rows \u00d7 ' + match.meta.cols + ' cols. Open Table Copy to copy it.');
      notify(match, 'tableSelected', {meta:match.meta});
    }
  }

  function notify(entry, action, fields) {
    const index = detectedTables.indexOf(entry);
    if (index < 0) return;
    chrome.runtime.sendMessage({action, tableIndex:index, tableId:entry.tableId, generation, ...fields})
      .catch(() => {}); // An open popup is optional.
  }

  function routeKey() {
    const url = new URL(location.href);
    // Only a fragment pointing to a real document anchor is safe to ignore.
    if (url.hash && !/^#(?:!|\/)/.test(url.hash)) {
      let id = url.hash.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      if (document.getElementById(id) || document.getElementsByName?.(id).length) url.hash = '';
    }
    return url.href;
  }

  function clearSelection() {
    selectedTable = null;
    selectedTableIndex = null;
    hoveredElement = null;
    hideOverlay();
  }

  function schema(entry) {
    return JSON.stringify([entry.type,entry.meta.label,entry.meta.cols,entry.meta.hasHeader,entry.signature,
      entry._cardGridMeta?.fieldMap?.map(field=>field.selector)]);
  }

  // Commit a complete pass atomically. A failed refresh leaves the old
  // identities, selection and observers usable. Never merge across routes.
  async function refreshTables(clearEntry) {
    const route = routeKey();
    const result = await detectAllTables();
    const previous = detectedUrl === route ? detectedTables.filter(t => t.acc && t !== clearEntry) : [];
    const tables = result.tables;
    for (const entry of tables) {
      const root = entry._cardGridMeta?.container || entry.element;
      if (!identities.has(root)) identities.set(root, documentId + ':' + ++sequence);
      entry.tableId = identities.get(root);
      entry.revision = 0;
      const old = previous.find(t => t.tableId === entry.tableId && schema(t) === schema(entry));
      if (old) {
        previous.splice(previous.indexOf(old),1);
        entry.acc = old.acc;
        entry.capture = old.capture;
        entry.lastPage = old.lastPage;
        entry.windowPage = old.windowPage;
        entry.warning = old.warning;
        entry.leftOut = old.leftOut;
        entry.meta.rows = old.acc.data.length;
      }
      if (entry._cardGridMeta) {
        entry.scrollTarget = findScrollableAncestor(entry._cardGridMeta.container);
        entry.acc ||= createCapture(entry.meta.hasHeader, duplicatePolicy);
        if (entry.initial) {
          mergeCards(entry, entry.initial);
          delete entry.initial;
        } else {
          await initialCards(entry);
        }
      }
    }
    // If a host temporarily dropped the grid, keep a clearly marked, frozen
    // capture. Never attach its rows to another table merely by list index.
    for (const old of previous) {
      if (tables.some(t => t.tableId === old.tableId)) {
        old.tableId = documentId + ':' + ++sequence;
      }
      old.frozen = true;
      old.warning = 'Source unavailable. Only previously captured rows are available.';
      tables.push(old);
    }
    if (route !== routeKey()) throw new Error('The page changed during detection. Refresh detection.');
    cachedEntry = null;
    clearSelection();
    detectedTables = tables;
    detectedUrl = route;
    warning = result.warning;
    generation++;
    setupScrollAccumulation();
    warmHtmlTable(tables);
  }

  function redetect() {
    if (!detection) detection = refreshTables().finally(() => { detection = null; });
    return detection;
  }

  async function activate() {
    if (isActive) return;
    await redetect();
    if (isActive) return;
    isActive = true;
  }

  // The page keeps its own clicks except while a table is being picked.
  function startPicking(copy = null) {
    pendingCopy = copy;
    if (isPicking) return;
    isPicking = true;
    outlinedTable = null;
    document.body.classList.add('tablecopy-active');
    document.addEventListener('mouseover', handleMouseOver, true);
    document.addEventListener('mousemove', handleMouseMoveThrottled, true);
    document.addEventListener('click', handleClick, true);
    document.addEventListener('keydown', handleKeydown, true);
    reportPicking();
  }

  function stopPicking() {
    pendingCopy = null;
    if (!isPicking) return;
    isPicking = false;
    document.body.classList.remove('tablecopy-active');
    document.removeEventListener('mouseover', handleMouseOver, true);
    restoreCursor();
    document.removeEventListener('mousemove', handleMouseMoveThrottled, true);
    document.removeEventListener('click', handleClick, true);
    document.removeEventListener('keydown', handleKeydown, true);
    reportPicking();
  }

  function reportPicking() {
    chrome.runtime.sendMessage({action:'pickingChanged', picking:isPicking}).catch(() => {});
  }

  async function deactivate() {
    stopPicking();
    if (operation) {
      operation.controller.abort();
      await operation.done;
    }
    if (detection) await detection.catch(() => {});
    isActive = false;
    clearSelection();
    generation++;
    scrollCleanup?.();
    scrollCleanup = null;
    cachedEntry = null;
    // Turning off stops listeners. Explicit Clear is the destructive action.
    detectedTables = detectedTables.filter(t => t.acc);
  }

  // ─── Helper Utilities ────────────────────────────────────

  function isVisible(el) {
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function getElementAncestryDescriptors(el) {
    const ancestors = [];
    let current = el;

    while (current && current.nodeType === Node.ELEMENT_NODE) {
      ancestors.push({
        tagName: current.tagName || '',
        role: current.getAttribute ? (current.getAttribute('role') || '') : ''
      });

      if (current.parentElement) {
        current = current.parentElement;
        continue;
      }

      if (current.parentNode && current.parentNode.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
        current = current.parentNode.host;
        continue;
      }

      break;
    }

    return ancestors;
  }

  function shouldSkipGenericTableContainer(el) {
    if (shouldSkipYouTubeGenericTableContainer(el)) return true;
    if (!isXTwitterHostname(location.hostname)) return false;
    if (shouldSkipXGenericRegion(location.hostname, getElementAncestryDescriptors(el))) return true;
    if (!el || el === document.body || el === document.documentElement) return false;

    try {
      return Array.from(el.querySelectorAll('article')).some(article => isXPostArticle(article));
    } catch (e) {
      return false;
    }
  }

  function shouldSkipYouTubeGenericTableContainer(el) {
    if (!isYouTubePlaylistPage()) return false;
    if (!el || el === document.body || el === document.documentElement || !el.closest) return false;

    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'yt-chip-cloud-chip-renderer' || tag === 'yt-tab-shape') return true;

    if (el.closest([
      'yt-chip-cloud-renderer',
      'ytd-feed-filter-chip-bar-renderer',
      'tp-yt-paper-tabs',
      '[role="tablist"]'
    ].join(','))) {
      return true;
    }

    const text = cleanInlineText(el);
    if (!/\b(All|Videos|Shorts)\b/.test(text)) return false;

    const videoLinks = querySelectorAllDeep('a[href*="/watch"], a[href*="/shorts/"]', el)
      .filter(link => isYouTubeVideoLink(link));
    if (videoLinks.length > 0) return false;

    const controlCount = querySelectorAllDeep(
      'button, [role="button"], [role="tab"], yt-chip-cloud-chip-renderer, yt-tab-shape',
      el
    ).length;
    return controlCount >= 2;
  }

  function hasTableHeader(table) {
    if (table.querySelector('thead')) return true;
    const firstRow = table.querySelector('tr');
    if (firstRow && firstRow.querySelectorAll('th').length > 0) return true;
    return false;
  }

  function getTableLabel(element) {
    if (!element) return '';

    // Try caption
    try {
      const caption = element.querySelector('caption');
      if (caption) return caption.textContent.trim().slice(0, 60);
    } catch (e) {}

    // Try aria-label
    const ariaLabel = element.getAttribute && element.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel.trim().slice(0, 60);

    // Try aria-labelledby
    const labelledBy = element.getAttribute && element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const labelEl = document.getElementById(labelledBy);
      if (labelEl) return labelEl.textContent.trim().slice(0, 60);
    }

    // Try nearby heading
    let prev = element.previousElementSibling;
    for (let i = 0; i < 3 && prev; i++) {
      if (/^H[1-6]$/.test(prev.tagName)) {
        return prev.textContent.trim().slice(0, 60);
      }
      prev = prev.previousElementSibling;
    }

    // Try tag name for custom elements
    const tag = element.tagName ? element.tagName.toLowerCase() : '';
    if (tag.includes('-')) {
      // Convert cc-people-grid → "People Grid"
      const name = tag.replace(/^[a-z]+-/, '').replace(/-/g, ' ');
      return name.charAt(0).toUpperCase() + name.slice(1);
    }

    if (element.id) return '#' + element.id;
    return '';
  }

  // ─── Scroll Accumulation ─────────────────────────────────

  /**
   * Walk up DOM to find nearest scrollable ancestor.
   * Handles shadow host boundaries. Falls back to window.
   */
  function findScrollableAncestor(el) {
    let current = el.parentElement;
    while (current && current !== document.body && current !== document.documentElement) {
      try {
        const style = window.getComputedStyle(current);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            current.scrollHeight > current.clientHeight) {
          return current;
        }
      } catch (e) {}
      // Cross shadow host boundary
      if (current.parentNode && current.parentNode.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
        current = current.parentNode.host;
        continue;
      }
      current = current.parentElement;
    }
    return window;
  }

  /**
   * Re-query current visible children from a known container.
   * If rowSelector is provided (aria-table fallback path), use it to find
   * rows anywhere within the container — including shadow roots — instead
   * of filtering direct children by tag/class.
   */
  function getCurrentCards(container, tag, rowSelector) {
    if (rowSelector) {
      return querySelectorAllDeep(rowSelector, container)
        .filter(c => isVisible(c) && hasSignificantText(c));
    }
    const children = Array.from(container.children);
    return children.filter(child => {
      if (!isVisible(child)) return false;
      const childTag = child.tagName.toLowerCase();
      if (tag.includes('.')) {
        // tag was "div.some-class.other-class" format
        const [tagPart, ...classParts] = tag.split('.');
        const classes = Array.from(child.classList).sort().join('.');
        return childTag === tagPart && classes === classParts.join('.');
      } else {
        return childTag === tag;
      }
    }).filter(c => hasSignificantText(c));
  }

  const FULL_WARNING = 'Capture paused at the memory limit. Export these rows before clearing the capture.';
  const MISSING_WARNING = 'Some rows may be missing; scroll more slowly to capture them';

  // Disjoint windows have no common row to anchor to. Estimate the first
  // ordinal from the scroll position and rendered row pitch, not the ID text.
  function windowStart(entry, cards) {
    const target = entry.scrollTarget;
    const offset = target === window ? window.scrollY : target.scrollTop;
    if (!cards.length || !Number.isFinite(offset)) return;
    const first = cards[0].getBoundingClientRect();
    const last = cards.at(-1).getBoundingClientRect();
    const pitch = (last.top - first.top) / (cards.length - 1) || first.height;
    if (!(pitch > 0)) return;
    const top = target === window ? 0 : target.getBoundingClientRect().top;
    const start = Math.round((offset + first.top - top) / pitch);
    if (entry.lastStart === start) return;
    entry.lastStart = start;
    return start;
  }

  function mergeCards(entry, fresh, cards, occurrences, start) {
    if (!fresh?.data.length) return 0;
    const {extractor} = entry._cardGridMeta;
    if (!fresh.positions && cards && cards.length === fresh.data.length - 1) {
      fresh.positions = [null,...cards.map(card => {
        const value = card.getAttribute('aria-rowindex') ?? card.getAttribute('data-index');
        return value == null ? null : Number(value);
      })];
    }
    const recordColumn = !entry.meta.hasHeader ? -1 : extractor === 'x-posts' ? 4 : extractor === 'linkedin-connections' ? 3 :
      extractor === 'youtube-playlist' ? 5 : fresh.data[0].findIndex(h => /^(record )?id$/i.test(h));
    fresh.ids = fresh.data.map((row, i) => {
      if (!i && entry.meta.hasHeader) return null;
      const card = cards?.length === fresh.data.length - 1 && cards[i-1];
      return fresh.ids?.[i] || (card && recordId(card)) || (recordColumn >= 0 && row[recordColumn]) ||
        (card && (card.getAttribute('aria-rowindex') ?? card.getAttribute('data-index'))) || null;
    });
    fresh.windowStart = start;
    const added = mergeWindow(entry.acc, fresh, entry.windowPage || '', occurrences);
    entry.meta.rows = entry.acc.data.length;
    const acc = entry.acc;
    const missed = acc.covered ? acc.last - acc.first + 1 - acc.covered.size :
      acc.nextOrdinal - acc.minOrdinal - (acc.data.length - Number(acc.hasHeader));
    entry.missingRows = acc.covered ? missed : undefined;
    if (missed > 0) entry.warning = MISSING_WARNING;
    else if (entry.warning === MISSING_WARNING) entry.warning = '';
    if (entry.acc.full) entry.warning = FULL_WARNING;
    return added;
  }

  function currentCards(entry) {
    const meta = entry._cardGridMeta;
    if (meta.extractor === 'indexed-aria') return ariaRows(meta.container);
    const cards = getCurrentCards(meta.container, meta.tag, meta.rowSelector);
    return getExtractorRows(meta.extractor,
      meta.signature ? cards.filter(c => signature(c) === meta.signature) : cards);
  }

  function scanCards(entry, cards, occurrences, start) {
    const fresh = cardBatch(entry,cards);
    return mergeCards(entry, fresh, cards, occurrences, start);
  }

  function cardBatch(entry,cards) {
    const meta = entry._cardGridMeta;
    const aria = meta.extractor === 'indexed-aria';
    if (!aria && meta.extractor !== 'indexed-div') return extractDataForRows(meta.extractor,cards,meta.fieldMap);
    const data = [], links = [], ids = [], positions = [];
    if (entry.meta.hasHeader && entry.acc?.data.length) {
      data.push(entry.acc.data[0]); links.push(entry.acc.links[0]); ids.push(null); positions.push(null);
    }
    for (const card of cards) {
      const cells = aria ? querySelectorAllDeep(ARIA_CELLS,card) : Array.from(card.children);
      if (!cells.length) continue;
      const header = cells.some(c => c.getAttribute('role') === 'columnheader');
      if (header && data.length) continue;
      const value = card.getAttribute(aria ? 'aria-rowindex' : 'data-index');
      if (aria && !header && !includeHiddenRows && isRowHidden(card,meta.container)) {
        (entry.leftOut ||= new Set()).add(JSON.stringify(cells.map(getCellText)));
        continue;
      }
      data.push(cells.map(getCellText));
      links.push(cells.map(getElementLink));
      ids.push(recordId(card) || value);
      positions.push(header || value == null ? null : Number(value));
    }
    return {data,links,ids,positions};
  }

  function generatedHeader(entry) {
    return !!entry._cardGridMeta && !entry._cardGridMeta.extractor?.startsWith('indexed-');
  }

  async function initialCards(entry) {
    const cards = currentCards(entry);
    const start = windowStart(entry,cards);
    const occurrences = new Map();
    const pause = timeSlice();
    for (let i = 0; i < cards.length && !entry.acc.full; i += 64) {
      scanCards(entry, cards.slice(i,i+64), occurrences, start == null ? undefined : start+i);
      const wait = pause(); if (wait) await wait;
    }
  }

  function setupScrollAccumulation() {
    scrollCleanup?.();
    const cleanups = [];
    for (const entry of detectedTables) {
      if (entry.frozen) continue;
      const meta = entry._cardGridMeta;
      if (!meta) {
        const observer = new MutationObserver(() => {
          if (!entry.acc) invalidateSnapshot(entry);
          else if (operation?.entry !== entry && !entry.acc.full) {
            entry.warning = 'The source changed. The captured rows are still available.';
            notify(entry,'accumulatedRows',{totalRows:entry.meta.rows,warning:entry.warning});
          }
        });
        observer.observe(entry.element, viewOptions);
        for (const root of entry.shadowRoots || []) observer.observe(root,viewOptions);
        entry.observer = observer;
        cleanups.push(() => observer.disconnect());
        continue;
      }

      const {container} = meta;
      const target = entry.scrollTarget = findScrollableAncestor(container);
      let frame = 0, stopped = false, pending = false, changed = false;
      const eligible = () => !stopped && !entry.acc.full && operation?.entry !== entry && routeKey() === detectedUrl;
      const consume = (cards, occurrences, start) => {
        if (!cards.length) return;
        const previous = entry.warning;
        const count = scanCards(entry, cards, occurrences, start);
        changed ||= !!count || entry.acc.full || previous !== entry.warning;
      };
      function collect(records) {
        if (!eligible()) return;
        try {
          // Snapshot every delivered DOM window. A second update can recycle
          // the nodes before the next paint. Batch only the UI notification.
          if (records && !meta.rowSelector && records.length > 1) {
            for (const record of records) {
              if (record.target !== container) continue;
              const removed = Array.from(record.removedNodes || []).filter(el =>
                el.localName === meta.tag && (!meta.signature || signature(el) === meta.signature));
              if (removed.length) consume(removed);
            }
          }
          const cards = currentCards(entry);
          const start = windowStart(entry,cards);
          if (cards.length <= 128) consume(cards, undefined, start);
          else {
            // For append-only feeds process the changed cards, not the entire
            // history. Fully recycled windows are consumed in small batches.
            const touched = new Set();
            if (records && entry.acc.policy !== 'all') {
              for (const record of records) {
                for (let node = record.target; node && node !== container; node = node.parentNode) touched.add(node);
                for (const node of record.addedNodes || []) touched.add(node);
              }
            }
            const dirty = touched.size ? cards.filter(card => {
              for (let node = card; node && node !== container; node = node.parentNode) {
                if (touched.has(node)) return true;
              }
              return false;
            }) : cards;
            const batch = dirty.length ? dirty : cards;
            const drain = async () => {
              const occurrences = new Map();
              for (let j = 0; j < batch.length && eligible(); j += 64) {
                consume(batch.slice(j,j+64), occurrences, batch.length === cards.length && start != null ? start+j : undefined);
                schedule();
                if (j + 64 < batch.length) await yieldTask();
              }
            };
            // A read issued immediately after a large render waits for
            // already observed batches instead of returning a short export.
            const queue = entry.drain ? entry.drain.then(drain) : drain();
            const done = queue.catch(failed).finally(() => {
              if (entry.drain === done) entry.drain = null;
            });
            entry.drain = done;
          }
          pending = false;
        } catch (error) { failed(error); }
      }
      function failed(error) {
        entry.warning = 'Capture interrupted. ' + error.message;
        changed = true;
        schedule();
      }
      function schedule() {
        if (frame || stopped) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (stopped) return;
          if (pending && eligible()) collect();
          if (changed) {
            changed = false;
            if (selectedTable === entry || outlinedTable === entry) showSelectedOverlay(entry.element, entry.meta.rows + ' rows × ' + entry.meta.cols + ' cols');
            notify(entry,'accumulatedRows',{totalRows:entry.meta.rows,warning:entry.warning,
              rowGap:entry.warning === MISSING_WARNING});
          }
          notify(entry,'scanningRows',{scanning:false});
        });
      }
      const observer = new MutationObserver(records => { collect(records); schedule(); });
      observer.observe(container, viewOptions);
      for (const root of entry.shadowRoots || []) observer.observe(root,viewOptions);
      const scroll = () => {
        if (!eligible()) return;
        if (!frame) notify(entry,'scanningRows',{scanning:true});
        pending = true;
        schedule();
      };
      target.addEventListener('scroll',scroll,{passive:true});
      cleanups.push(() => {
        stopped = true;
        if (frame) cancelAnimationFrame(frame);
        observer.disconnect();
        target.removeEventListener('scroll',scroll);
      });
    }
    scrollCleanup = () => {
      cleanups.forEach(fn => fn());
      scrollCleanup = null;
    };
  }

  function getExtractorRows(extractor, rows) {
    if (extractor === 'gleango-attendees') {
      return normalizeGleangoAttendeeRows(rows);
    }
    if (extractor === 'linkedin-connections') {
      return normalizeLinkedInConnectionRows(rows);
    }
    if (extractor === 'spotify-recents') {
      return normalizeSpotifyRecentsRows(rows);
    }
    if (extractor === 'x-posts') {
      return topLevelElements(rows).filter(row => isXPostArticle(row));
    }
    if (extractor === 'youtube-playlist') {
      return dedupeYouTubePlaylistRows(
        topLevelElements(rows).filter(row => isYouTubePlaylistVideoRow(row))
      );
    }
    return rows;
  }

  // Virtual feeds must snapshot the currently rendered records before
  // recycling. Share the same row IDs and dedup policy with later scans.
  async function extractFeed(extractor, rows) {
    const pause = timeSlice();
    const data = [], links = [], ids = [];
    for (let i = 0; i < rows.length; i += 32) {
      const cards = rows.slice(i,i+32);
      const batch = extractDataForRows(extractor,cards);
      for (let j = data.length ? 1 : 0; j < batch.data.length; j++) {
        data.push(batch.data[j]);
        links.push(batch.links[j]);
        ids.push(j && batch.data.length === cards.length+1 ? recordId(cards[j-1]) : null);
      }
      const wait = pause(); if (wait) await wait;
    }
    return {data,links,ids};
  }

  function extractDataForRows(extractor, rows, fieldMap) {
    if (extractor === 'gleango-attendees') return extractGleangoAttendeesData(rows);
    if (extractor === 'linkedin-connections') return extractLinkedInConnectionsData(rows);
    if (extractor === 'spotify-recents') return extractSpotifyRecentsData(rows);
    if (extractor === 'x-posts') return extractXPostData(rows);
    if (extractor === 'youtube-playlist') return extractYouTubePlaylistVideoData(rows);
    return extractCardData(rows, fieldMap);
  }

  // ─── Pagination Capture ──────────────────────────────────

  const PAGINATION_NEXT_TEXT = /^(next|next\s*page|next\s*[›»→▶▸]|load\s*more|show\s*more|more\s*results|view\s*more)/i;
  const PAGINATION_ARIA = /next(\s+page)?$|^next$|pagination next|go to next/i;

  function findPaginationNext(entry, includeDisabled = false) {
    let scope = entry.element.parentElement;
    for (let depth = 0; depth < 4 && scope; depth++) {
      const candidates = scope.querySelectorAll('a[href], button, [role="button"]');
      for (const el of candidates) {
        if (!(includeDisabled ? isVisible(el) : isVisibleAndEnabled(el))) continue;
        if (el.closest && el.closest('[' + DATA_ATTR + ']')) continue;
        const rel = (el.getAttribute('rel') || '').toLowerCase();
        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (rel === 'next') return el;
        if (aria && PAGINATION_ARIA.test(aria)) return el;
        if (text && text.length <= 24 && PAGINATION_NEXT_TEXT.test(text)) return el;
      }
      scope = scope.parentElement;
    }
    return null;
  }

  function isVisibleAndEnabled(el) {
    if (!isVisible(el)) return false;
    if (el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function pageNumber(entry) {
    const marker = entry.element.parentElement?.querySelector('[aria-current="page"],[data-current-page]');
    const url = new URL(location.href);
    const value = marker?.getAttribute?.('data-current-page') || marker?.textContent?.trim() ||
      url.searchParams.get('page') || url.searchParams.get('p') || url.pathname.match(/\/page\/(\d+)\/?$/i)?.[1] ||
      url.hash.match(/^#(?:page[=/:-]?|p=)(\d+)$/i)?.[1];
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  function verifyOperation(job) {
    if (job.controller.signal.aborted || operation !== job) throw Error('Capture stopped.');
    if (paginationRoute(routeKey()) !== job.route) throw Error('Navigation changed the route. Capture stopped.');
  }

  // Watch a stable parent before clicking. The button, spinner or URL changing
  // alone is not evidence of a successful fetch. Require settled table content.
  function waitForAdvance(job, next, prior) {
    const {entry, controller:{signal}} = job;
    const parent = entry.element.parentElement;
    const selector = entry.type === 'html-table' ? 'table' :
      entry.type === 'aria-table' ? '[role="table"],[role="grid"],[role="treegrid"]' : entry.element.localName;
    const peers = Array.from(parent.querySelectorAll(selector));
    const slot = peers.indexOf(entry.element);
    const original = entry.element;
    const originalLabel = getTableLabel(original);
    const originalRow = original.rows?.[Number(entry.meta.hasHeader)] || original.querySelector('[role="row"]');
    const oldContainer = entry._cardGridMeta?.container;
    return new Promise((resolve,reject) => {
      let closed = false, quiet, timer, running = false, revision = 0;
      let failure = 'No new rows appeared after Next. The page may not have loaded.';
      const finish = (error, result) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        clearTimeout(quiet);
        observer.disconnect();
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = () => finish(Error('Capture stopped.'));
      const probe = async () => {
        if (closed || running) return;
        const seen = revision;
        running = true;
        try {
          verifyOperation(job);
          let element = original;
          if (!element.isConnected) {
            const replacements = Array.from(parent.querySelectorAll(selector));
            const candidates = replacements.filter(el => original.id && el.id === original.id);
            element = candidates.length === 1 ? candidates[0] :
              (!original.id && replacements.length === peers.length && slot >= 0 ? replacements[slot] : null);
            if (!element || !element.isConnected || element.id !== original.id || getTableLabel(element) !== originalLabel) {
              failure = 'The table was replaced and could not be identified.';
              return;
            }
          }
          if (element.getAttribute('aria-busy') === 'true' || parent.getAttribute('aria-busy') === 'true') return;
          const candidate = {...entry,element};
          if (entry._cardGridMeta && !oldContainer.isConnected) {
            if (oldContainer !== original) { failure = 'The list container was replaced.'; return; }
            candidate._cardGridMeta = {...entry._cardGridMeta,container:element};
          }
          if (entry.type === 'html-table') {
            candidate.spans = !!element.querySelector('td[colspan],th[colspan],td[rowspan],th[rowspan]');
            if (hasTableHeader(element) !== entry.meta.hasHeader) return;
          }
          const fresh = await readPage(candidate);
          verifyOperation(job);
          if (closed || seen !== revision) return;
          const offset = Number(entry.acc.hasHeader);
          if (fresh.data.length <= offset || fresh.data[0].length !== entry.meta.cols) return;
          if (offset && JSON.stringify(fresh.data[0]) !== JSON.stringify(prior.data[0])) {
            failure = 'The column headings changed. Check the source before continuing.';
            return;
          }
          const number = pageNumber(candidate);
          if (number && job.sourceNumber && number <= job.sourceNumber) {
            failure = 'The page number did not advance.';
            return;
          }
          const replacedRows = element !== original || (originalRow && !originalRow.isConnected);
          const confirmedNumber = number && job.sourceNumber && number > job.sourceNumber;
          if (samePage(prior, fresh) && !(confirmedNumber && replacedRows)) {
            failure = 'Next repeated the same table. Check the source before continuing.';
            return;
          }
          if (closed) return;
          entry.element = element;
          entry.spans = candidate.spans;
          entry._cardGridMeta = candidate._cardGridMeta;
          identities.set(entry._cardGridMeta?.container || element,entry.tableId);
          finish(null,{fresh,number});
        } catch (error) { finish(error); }
        finally {
          running = false;
          if (!closed && revision !== seen) schedule();
        }
      };
      function schedule() {
        clearTimeout(quiet);
        quiet = setTimeout(probe, 120);
      }
      const observer = new MutationObserver(records => {
        // Ignore unrelated clocks, advertisements and the extension overlay.
        if (original.isConnected && !records.some(r => r.target === parent || original.contains(r.target) ||
              r.target.contains?.(original) || r.target === next || r.target.closest?.('[aria-current]'))) return;
        revision++;
        schedule();
      });
      observer.observe(parent,viewOptions);
      signal.addEventListener('abort',cancel,{once:true});
      timer = setTimeout(() => {
        // A site can temporarily remove Next while it loads. Only diagnose
        // disappearance once the normal wait for new rows has expired.
        if (original.isConnected && !findPaginationNext(entry,true)) {
          const last = job.sourceNumber ? 'page ' + job.sourceNumber :
            job.pages.length + (job.pages.length === 1 ? ' page captured' : ' pages captured');
          failure = 'The Next button disappeared after ' + last;
        }
        finish(Error(failure));
      }, 5000);
      try {
        verifyOperation(job);
        next.click();
        schedule();
      } catch (error) { finish(error); }
    });
  }

  function samePage(a,b) {
    if (a.data.length !== b.data.length) return false;
    for (let i = 0; i < a.data.length; i++) {
      if (a.ids?.[i] !== b.ids?.[i] || JSON.stringify(a.data[i]) !== JSON.stringify(b.data[i]) ||
          JSON.stringify(a.links?.[i]) !== JSON.stringify(b.links?.[i])) return false;
    }
    return true;
  }

  async function readPage(entry) {
    const meta = entry._cardGridMeta;
    if (!meta) {
      const matrix = await extractStatic(entry);
      if (includeHiddenRows) return matrix;
      const hidden = leftOutRows(matrix.elements, entry.element, entry.meta.hasHeader);
      matrix.data.forEach((row,i) => { if (hidden[i]) entry.leftOut?.add(JSON.stringify(row)); });
      const keep = (_,i) => !hidden[i];
      return {data:matrix.data.filter(keep),links:matrix.links.filter(keep),ids:matrix.ids.filter(keep)};
    }
    return cardBatch(entry,currentCards(entry));
  }

  function progress(job, reason = 'running', error = '') {
    const {entry, pages} = job;
    const gaps = pageGaps(pages);
    if (reason === 'failed' && pages.at(-1)?.page != null) gaps.push(pages.at(-1).page+1);
    const success = reason === 'end' && !gaps.length;
    const finished = reason !== 'running';
    if (reason === 'end' && gaps.length) { reason = 'gaps'; error = 'Some page numbers were skipped.'; }
    const summary = {success,partial:finished && !success,finished,reason,error,pages:pages.slice(),gaps,
      iterations:Math.max(0,pages.length-1),rows:entry.meta.rows,totalRows:entry.meta.rows,
      dataRows:Math.max(0,entry.meta.rows - Number(entry.acc?.hasHeader ?? entry.meta.hasHeader))};
    entry.capture = summary;
    notify(entry,'paginationProgress',summary);
    return summary;
  }

  function capturePaginatedRows(entry, request) {
    if (operation) throw Error('A capture is already running.');
    if (!entry.element.isConnected || detectedUrl !== routeKey()) throw stale();
    if (entry.frozen || entry.type === 'div-table') throw Error('Pagination is unavailable for this table.');
    const job = {entry,controller:new AbortController(),route:paginationRoute(routeKey()),pages:[]};
    operation = job;
    entry.leftOut ||= new Set();
    job.done = capturePages(job,request).catch(error =>
      progress(job, job.controller.signal.aborted ? 'stopped' : 'failed', error.message)
    ).finally(() => {
      operation = null;
      if (entry.acc) setupScrollAccumulation();
    });
    return job.done;
  }

  async function capturePages(job,request) {
    const {entry,pages} = job;
    const limit = Math.max(1,Math.min(200,Math.trunc(request.maxIterations) || 50));
    // Interpret real markup consistently on every page. A synthesized
    // card header is metadata and is always removed from subsequent windows.
    const mode = request.options?.headerMode;
    const hasHeader = entry.acc?.hasHeader ?? (mode === 'none' ? false : mode === 'first' || entry.meta.hasHeader);
    const header = Number(hasHeader);
    const policy = request.options?.duplicatePolicy || duplicatePolicy;
    let prior = await readPage(entry);
    verifyOperation(job);
    if (prior.data.length <= header) throw Error('The starting page has no data rows.');
    job.sourceNumber = pageNumber(entry);
    const history = entry.capture?.pages || [];
    const start = job.sourceNumber;
    if (!entry.acc) {
      entry.acc = createCapture(hasHeader,policy);
      mergeWindow(entry.acc,prior,'batch:0');
      entry.snapshot = null;
    }
    entry.meta.rows = entry.acc.data.length;
    if (history.length) {
      pages.push(...history);
      if (!entry.lastPage || !samePage(entry.lastPage, prior) || start !== history.at(-1).page) {
        throw Error('The source changed since capture. Export your rows and clear capture before restarting.');
      }
    } else {
      pages.push({page:start,rows:prior.data.length-header,added:entry.meta.rows-header});
    }
    entry.lastPage = entry.acc.full ? null : prior;
    const alreadyCaptured = pages.length;
    progress(job);
    while (true) {
      verifyOperation(job);
      if (entry.acc.full) {
        entry.warning = FULL_WARNING;
        return progress(job,'limit',FULL_WARNING);
      }
      const next = findPaginationNext(entry);
      if (!next && pages.length === alreadyCaptured) {
        return progress(job,'unavailable','Next is no longer available. No more pages were verified.');
      }
      if (!next) return progress(job, 'end');
      if (pages.length - alreadyCaptured >= limit) return progress(job, 'cap', 'Reached the Next click limit.');
      const {fresh,number} = await waitForAdvance(job,next,prior);
      verifyOperation(job);
      const loadMore = /\bmore\b/i.test(next.textContent || next.getAttribute('aria-label') || '');
      // Load More often appends to the old DOM. In keep-all mode don't append
      // the existing prefix a second time, even when rows repeat legitimately.
      let batch = fresh;
      if (loadMore && fresh.data.length > prior.data.length && samePage(prior,{
        data:fresh.data.slice(0,prior.data.length), links:fresh.links?.slice(0,prior.data.length),
        ids:fresh.ids?.slice(0,prior.data.length)
      })) {
        const tail = matrix => matrix && matrix.slice(0,header).concat(matrix.slice(prior.data.length));
        batch = {data:tail(fresh.data),links:tail(fresh.links),ids:tail(fresh.ids)};
      }
      // Keep-all needs a distinct batch key even without source page numbers.
      entry.windowPage = 'batch:' + pages.length;
      const added = mergeWindow(entry.acc,batch,entry.windowPage);
      entry.meta.rows = entry.acc.data.length;
      pages.push({page:number,rows:batch.data.length-header,added});
      prior = fresh;
      entry.lastPage = entry.acc.full ? null : prior;
      job.sourceNumber = number;
      detectedUrl = routeKey();
      progress(job);
      notify(entry,'accumulatedRows',{totalRows:entry.meta.rows});
    }
  }

  // ─── Message Handling ────────────────────────────────────

  function stale() {
    return Object.assign(Error('The table or page changed. Refresh detection and select it again.'), {code:'STALE_TABLE'});
  }

  function targetFor(request) {
    const index = request.index ?? selectedTableIndex;
    const entry = detectedTables[index];
    if (!isActive || !entry || (request.tableId != null && request.tableId !== entry.tableId) ||
        (request.generation != null && request.generation !== generation)) throw stale();
    return entry;
  }

  function assertCurrent(entry, pass) {
    if (pass !== generation || !detectedTables.includes(entry) || (!entry.acc && !entry.element.isConnected) ||
        (routeKey() !== detectedUrl && !(operation?.entry === entry && paginationRoute(routeKey()) === operation.route))) {
      throw stale();
    }
  }

  function describe(entry, index) {
    countRows(entry);
    return {index,tableId:entry.tableId,generation,type:entry.type,...entry.meta,
      isAccumulating:!!entry._cardGridMeta, capturing:operation?.entry === entry,
      capture:entry.capture, warning:entry.warning, missingRows:entry.missingRows, rowGap:entry.warning === MISSING_WARNING};
  }

  async function preview(entry,request) {
    const options = request.options || {};
    const limit = Math.min(20, Math.max(1, Math.trunc(request.limit) || 5));
    // Hidden rows can fill the first few, so read everything when there are any.
    const all = options.duplicatePolicy === 'exact' || options.rowRange || countRows(entry) > 0;
    const matrix = await readEntry(entry, all ? Infinity : limit+2);
    const table = {...withoutHiddenRows(entry,matrix),generatedHeader:generatedHeader(entry)};
    const result = await previewTableAsync(table, options, limit);
    if (!all) result.totalRows += Math.max(0,entry.meta.rows-table.data.length);
    const sourceHeaders = table.hasHeader ? table.data[0] : [];
    const headers = (await previewTableAsync(table, {...options,duplicatePolicy:'current',includeHeader:true,
      rowRange:false},1));
    return {...result,headers:headers.hasHeader ? headers.data[0] : [],sourceHeaders,meta:entry.meta};
  }

  async function formatted(entry,request) {
    const pass = generation;
    const matrix = await readEntry(entry);
    if (request.columns?.some(c=>!Number.isInteger(c) || c < 0 || c >= entry.meta.cols)) throw stale();
    const revision = entry.revision;
    const table = withoutHiddenRows(entry,matrix);
    const text = await formatTable({...table,generatedHeader:generatedHeader(entry)},
      request.columns,request.format || 'tsv',request.options || {});
    if (!entry.acc) checkRevision(entry,revision);
    assertCurrent(entry,pass);
    // Captured tables were filtered page by page. A row hidden on one page but
    // captured on another was not left out.
    let hiddenRows = table.hiddenRows;
    if (entry.acc && !includeHiddenRows && entry.leftOut?.size) {
      const captured = new Set(matrix.data.map(row => JSON.stringify(row)));
      hiddenRows = [...entry.leftOut].filter(key => !captured.has(key)).length;
    }
    return {text,hiddenRows};
  }

  async function copyHere(request) {
    const target = lastContextElement;
    lastContextElement = null;
    if (!isActive || !detectedTables.length || detectedUrl !== routeKey()) await redetect();
    if (!target?.node.isConnected || Date.now()-target.time > 30000 || target.route !== routeKey()) {
      return copyUnknown(request);
    }
    const find = () => findTableAt(target.node, detectedTables.filter(t => !t.frozen));
    let entry = find();
    if (!entry) { await redetect(); entry = find(); }
    if (!entry || !target.node.isConnected) throw Error('No table found here. Right-click a table cell.');
    return copyEntry(entry,request);
  }

  // The first right-click on a page happens before this script is there to see it.
  async function copyUnknown(request) {
    const tables = detectedTables.filter(t => !t.frozen);
    if (!tables.length) throw Error('No table found on this page.');
    // macOS puts the selection under a right-click, so it shows which cell was meant.
    const node = /Mac/.test(navigator.platform) && getSelection()?.anchorNode;
    const cell = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    const entry = (cell && findTableAt(cell, tables)) || (tables.length === 1 && tables[0]);
    if (entry) return copyEntry(entry,request);
    const release = !isActive;
    isActive = true;
    startPicking({request, release});
    showToast('Click the table you want to copy.');
    return {picking:true};
  }

  async function copyEntry(entry,request) {
    const {text,hiddenRows} = await formatted(entry,request);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      el.setAttribute(DATA_ATTR, 'true');
      document.body.appendChild(el);
      try {
        el.select();
        if (!document.execCommand('copy')) throw Error('Clipboard blocked.');
      } catch {
        throw Error('Clipboard blocked. Open Table Copy and try again.');
      } finally { el.remove(); }
    }
    if (entry.element.isConnected) {
      showSelectedOverlay(entry.element, 'Copied');
      setTimeout(hideOverlay, 2000);
    }
    showToast('Copied as ' + (request.format || 'tsv').toUpperCase() + (hiddenRows ?
      '. ' + hiddenRows + ' hidden row' + (hiddenRows === 1 ? '' : 's') + ' left out' : ''));
    return {};
  }

  function changePolicy(policy) {
    duplicatePolicy = policy || 'current';
    for (const entry of detectedTables) {
      if (entry.acc && operation?.entry !== entry) setCapturePolicy(entry.acc,duplicatePolicy);
    }
  }

  async function handleRequest(request) {
    const action = request.action;
    if (request.options?.duplicatePolicy && request.options.duplicatePolicy !== duplicatePolicy) {
      changePolicy(request.options.duplicatePolicy);
    }
    if (request.options?.includeHiddenRows !== undefined) includeHiddenRows = request.options.includeHiddenRows;
    if (action === 'deactivate') { await deactivate(); return {}; }
    if (action === 'getStatus') {
      const valid = detectedUrl === routeKey();
      return {version:2,active:isActive,picking:isPicking,tableCount:valid ? detectedTables.length : 0,
        hasSelection:valid && !!selectedTable,selectedMeta:valid ? selectedTable?.meta : null};
    }
    if (action === 'copyTableHere') {
      try { return await copyHere(request); }
      finally {
        if (!isActive) {
          scrollCleanup?.();
          cachedEntry = null;
          detectedTables = detectedTables.filter(entry => entry.acc);
        }
      }
    }
    if (action === 'clearSelection') { clearSelection(); return {}; }
    if (action === 'activate') {
      // The page may have changed since its tables were found.
      if (isActive && request.pick && !operation) await redetect();
      else await activate();
      if (request.pick) startPicking();
      return {tableCount:detectedTables.length};
    }
    if (detectedUrl !== null && detectedUrl !== routeKey() && !operation) await redetect();
    if (action === 'getDetectedTables') {
      const refreshSkipped = !!operation && request.refresh === true;
      if (!isActive) await activate();
      else if (request.refresh && !refreshSkipped) await redetect();
      else if (detection) await detection;
      return {tables:detectedTables.map(describe),generation,selectedIndex:selectedTableIndex,refreshSkipped,warning};
    }
    if (detection) await detection;
    const entry = targetFor(request);
    const pass = generation;
    const ids = {tableId:entry.tableId,generation};
    switch (action) {
      case 'selectTable':
      case 'outlineTable': {
        assertCurrent(entry,pass);
        // Reopening the popup looks for tables again unless someone picked one, so an outline alone isn't a pick.
        outlinedTable = action === 'outlineTable' ? entry : null;
        if (!outlinedTable) {
          selectedTable = entry;
          selectedTableIndex = request.index;
        }
        countRows(entry);
        if (entry.element.isConnected && !entry.frozen) {
          if (request.scroll === true) entry.element.scrollIntoView({behavior:'smooth',block:'center'});
          showSelectedOverlay(entry.element,'✓ ' + entry.meta.rows + ' rows × ' + entry.meta.cols + ' cols');
        } else hideOverlay();
        return ids;
      }
      case 'getTableData': {
        const matrix = await readEntry(entry);
        assertCurrent(entry,pass);
        countRows(entry);
        return {...ids,data:withoutHiddenRows(entry,matrix).data,meta:entry.meta};
      }
      case 'getPreview': {
        const result = await preview(entry,request);
        assertCurrent(entry,pass);
        return {...ids,...result};
      }
      case 'getFormattedData':
        return {...ids,...await formatted(entry,request),format:request.format};
      case 'checkPagination': {
        const next = !entry.frozen && findPaginationNext(entry);
        return {...ids,available:!!next,supported:entry.type !== 'div-table',
          label:next ? (next.textContent || next.getAttribute('aria-label') || '').replace(/\s+/g,' ').trim().slice(0,40) : null};
      }
      case 'capturePagination':
        return {...ids,...await capturePaginatedRows(entry,request)};
      case 'stopCapture':
        if (operation?.entry === entry) {
          operation.controller.abort();
          return {...ids,...await operation.done};
        }
        return {...ids,...entry.capture};
      case 'clearCapture':
        if (operation) throw Error('Stop capture first.');
        if (detection) throw Error('Wait for detection to finish before clearing.');
        detection = refreshTables(entry).finally(() => { detection = null; });
        await detection;
        return ids;
      default: throw Error('Unknown action.');
    }
  }

  chrome.runtime.onMessage.addListener((request,sender,reply) => {
    const {requestId} = request;
    handleRequest(request).then(
      result => reply({success:true,requestId,...result}),
      error => {
        if (request.action === 'copyTableHere') {
          try { showToast(error.message); } catch {}
        }
        reply({success:false,requestId,code:error.code || 'ACTION_FAILED',error:error.message,
          data:null,tableId:request.tableId,generation:request.generation});
      }
    );
    return true;
  });
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.duplicatePolicy) changePolicy(changes.duplicatePolicy.newValue);
    if (area === 'local' && changes.includeHiddenRows) includeHiddenRows = !!changes.includeHiddenRows.newValue;
  });
  document.addEventListener('contextmenu',rememberContext,true);
  // The outline is there for the open popup, so it goes when the popup does.
  chrome.runtime.onConnect.addListener(port => port.onDisconnect.addListener(() => {
    if (!isPicking) hideOverlay();
  }));
  window.__tableCopyInjected = 2;
})();
