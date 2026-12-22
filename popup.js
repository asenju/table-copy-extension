document.addEventListener('DOMContentLoaded', async () => {
  const { defaults, normalize, changedSettings, filename, signature, presetFor, savePreset, plainError } = TableCopySettings;
  const $ = id => document.getElementById(id);
  const toggleBtn = $('toggle-btn');
  const pickBtn = $('pick-btn');
  const turnOffBtn = $('turn-off-btn');
  const tableList = $('table-list');
  const search = $('table-search');
  const statusLine = $('status-line');
  const columnsList = $('columns-list');
  const captureBtn = $('capture-pages-btn');
  const stopBtn = $('stop-btn');
  const formatButtons = [...document.querySelectorAll('#export-section button[data-format]')];
  const formats = ['tsv', 'csv', 'json', 'markdown'];
  const columnPicks = new Map();
  const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => escapes[c]);
  const truncate = (value, len) => value.length > len ? value.slice(0, len - 1) + '…' : value;
  const show = (id, visible) => { $(id).style.display = visible ? 'block' : 'none'; };
  const errorLine = $('error-line');
  const report = error => { errorLine.textContent = plainError(error.message || String(error)); };
  let tabId, site, origin;
  let active = false;
  let settings = defaults;
  let tables = [];
  let selected = null;
  let preview = null;
  let epoch = 0;
  let requestNumber = 0;
  let expanded = false;
  let busy = false;
  let warning = '';
  let resetCaptureTimer;
  let toastTimer;

  function showToast(message) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);
  }

  function deadline(promise, delay, capture = false) {
    let timer;
    const timeout = new Promise((_, reject) => {
      const restart = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(Error(capture
          ? 'Capture timed out. Refresh to check which pages were saved.'
          : 'The page timed out. Refresh detection and try again.')), delay);
      };
      if (capture) resetCaptureTimer = restart;
      restart();
    });
    return Promise.race([promise, timeout]).finally(() => {
      clearTimeout(timer);
      if (capture) resetCaptureTimer = null;
    });
  }

  async function connect() {
    let status;
    try {
      status = await deadline(chrome.tabs.sendMessage(tabId, { action: 'getStatus' }), 5000);
    } catch (error) {
      // Only a missing receiver warrants injection. A slow receiver may still be working.
      if (!/receiving end does not exist|could not establish connection/i.test(error.message)) throw error;
    }
    if (status?.version === 2) return status;
    if (status) throw Error('Reload this page to update Table Copy.');
    await deadline(chrome.scripting.executeScript({
      target: { tabId }, files: ['lib/format.js', 'lib/util.js', 'content.js']
    }), 10000);
    const ready = await request('getStatus');
    if (ready.version !== 2) throw Error('Reload this page to update Table Copy.');
    return ready;
  }

  async function request(action, table = null, fields = {}) {
    const requestId = ++requestNumber;
    const message = { action, requestId, ...fields };
    if (table) Object.assign(message, { index: table.index, tableId: table.tableId, generation: table.generation });
    const capture = action === 'capturePagination';
    let result;
    try {
      result = await deadline(chrome.tabs.sendMessage(tabId, message, { frameId: 0 }),
        action === 'getFormattedData' ? 30000 : 15000, capture);
    } catch (error) {
      throw Error(/timed out/i.test(error.message) ? error.message : 'Cannot reach this tab. Reload the page, then open Table Copy again.');
    }
    if (!result || result.requestId !== requestId) throw Error('The page changed. Refresh detection.');
    if (result.success !== true && !(result.partial && ['capturePagination', 'stopCapture'].includes(action))) {
      throw Error(result.error || 'The page did not confirm this action. Refresh detection.');
    }
    if (table && (table.tableId !== result.tableId || table.generation !== result.generation)) {
      throw Error('The selected table changed. Refresh detection.');
    }
    return result;
  }

  function updateSettings(patch) {
    settings = normalize({ ...settings, ...patch });
    if (!settings.widePreview) expanded = false;
    document.body.classList.toggle('expanded', expanded);
    $('expand-btn').hidden = !settings.widePreview;
    $('expand-btn').textContent = expanded ? 'Collapse' : 'Expand';
    $('include-header').checked = settings.includeHeader;
    $('range-fields').hidden = !settings.rowRange;
    $('row-start').value = settings.rowStart;
    $('row-end').value = settings.rowEnd || '';
    for (const button of formatButtons) {
      button.classList.toggle('btn-success', button.dataset.format === settings.preferredFormat);
    }
    $('download-btn').textContent = 'Download as ' + settings.preferredFormat.toUpperCase();
  }

  async function saveSetting(patch) {
    try {
      await chrome.storage.local.set(patch);
      applyChanges(patch);
    } catch (error) {
      updateSettings({});
      report('Could not save settings. ' + error.message);
    }
  }

  function applyChanges(patch) {
    const keys = Object.keys(patch).filter(key => patch[key] !== settings[key]);
    if (!keys.length) return;
    updateSettings(patch);
    if (keys.includes('searchTables') && active) renderTableList();
    if (!selected) return;
    if (keys.includes('rememberColumns')) columnPicks.clear();
    if (keys.includes('captureProgress')) renderCapture();
    if (keys.some(k => ['rememberColumns', 'includeHeader', 'headerMode', 'widePreview',
      'duplicatePolicy', 'rowRange', 'rowStart', 'rowEnd', 'includeHiddenRows'].includes(k))) {
      loadPreview(selected);
    }
  }

  $('settings-btn').addEventListener('click', () => chrome.runtime.openOptionsPage().catch(report));
  $('include-header').addEventListener('change', () => saveSetting({ includeHeader: $('include-header').checked }));
  for (const id of ['row-start', 'row-end']) {
    $(id).addEventListener('change', () => {
      const rowStart = $('row-start').valueAsNumber;
      const rowEnd = $('row-end').value === '' ? 0 : $('row-end').valueAsNumber;
      if (!Number.isSafeInteger(rowStart) || rowStart < 1 || !Number.isSafeInteger(rowEnd) || (rowEnd && rowEnd < rowStart)) {
        updateSettings({});
        report('Enter a valid row range. The last row must be at least the first.');
        return;
      }
      return saveSetting({ rowStart, rowEnd });
    });
  }
  $('expand-btn').addEventListener('click', () => {
    expanded = !expanded;
    updateSettings({});
    if (selected) loadPreview(selected);
  });
  $('columns-toggle').addEventListener('click', () => {
    const opening = columnsList.style.display === 'none';
    show('columns-list', opening);
    $('columns-toggle').setAttribute('aria-expanded', String(opening));
  });
  search.addEventListener('input', renderTableList);

  function resetSelection() {
    epoch++;
    selected = null;
    preview = null;
    for (const id of ['preview-section', 'columns-section', 'export-section', 'pagination-section']) show(id, false);
    $('preview-container').innerHTML = '';
    $('warning-line').textContent = warning;
  }

  function updateControls() {
    toggleBtn.disabled = busy;
    pickBtn.disabled = busy;
    turnOffBtn.disabled = busy;
    toggleBtn.textContent = busy ? 'Scanning…' : active ? 'Refresh detection' : 'Detect tables';
    toggleBtn.classList.toggle('btn-primary', !busy && !active);
    show('pick-btn', active && tables.length > 1);
    show('turn-off-btn', active && tables.some(t => t.isAccumulating));
  }

  async function detectTables(refresh) {
    if (busy) return;
    busy = true;
    updateControls();
    errorLine.textContent = '';
    try {
      if (!active) {
        await request('activate', null, { options: settings });
        active = true;
      }
      const result = await request('getDetectedTables', null, { refresh, options: settings });
      if (result.refreshSkipped && tables.length) return showToast('Wait for capture to finish before refreshing.');
      if (!Array.isArray(result.tables) || result.tables.some(t => t.tableId == null || t.generation == null)) {
        throw Error('Could not identify the tables. Refresh detection.');
      }
      const previousId = selected?.tableId;
      warning = result.warning || '';
      resetSelection();
      tables = result.tables;
      columnPicks.clear();
      statusLine.textContent = tables.length + ' table' + (tables.length === 1 ? '' : 's') + ' detected';
      renderTableList();
      const current = tables.find(t => t.capturing) || tables[result.selectedIndex] ||
        tables.find(t => previousId != null && t.tableId === previousId) || (tables.length === 1 && tables[0]);
      if (current) {
        await request('outlineTable', current);
        await loadPreview(current);
      }
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      updateControls();
    }
  }

  toggleBtn.addEventListener('click', () => detectTables(active));
  pickBtn.addEventListener('click', async () => {
    try {
      await request('activate', null, { pick: true, options: settings });
      window.close();
    } catch (error) {
      report(error);
    }
  });
  turnOffBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    turnOffBtn.disabled = toggleBtn.disabled = true;
    try {
      await request('deactivate');
      active = false;
      tables = [];
      columnPicks.clear();
      warning = '';
      resetSelection();
      search.value = '';
      show('table-list-section', false);
      statusLine.textContent = 'Click below to detect tables on this page';
      errorLine.textContent = '';
      showToast('Turned off');
      await chrome.action.setBadgeText({ text: '', tabId });
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      updateControls();
    }
  });

  $('clear-selection-btn').addEventListener('click', async () => {
    const start = ++epoch;
    try {
      await request('clearSelection');
      if (start !== epoch) return;
      resetSelection();
      renderTableList();
    } catch (error) {
      if (start === epoch) report(error);
    }
  });

  function renderTableList() {
    const source = selected || tables.find(t => t.rowGap);
    const notice = $('warning-line');
    notice.textContent = [warning, source?.warning].filter(Boolean).join(' ');
    notice.classList.toggle('row-gap', !!source?.rowGap && !warning);
    show('table-list-section', true);
    show('empty-state', !tables.length);
    show('table-list', !!tables.length);
    search.hidden = !settings.searchTables || tables.length <= 5;
    const query = search.hidden ? '' : search.value.trim().toLowerCase().replace(/\s+/g, '').replace(/×/g, 'x');
    const focus = document.activeElement;
    const focusedIndex = focus?.classList.contains('table-item') ? focus.dataset.index : null;
    const items = [];
    for (const t of tables) {
      const label = t.label || 'Table ' + (t.index + 1);
      const type = t.type.replace(/-/g, ' ');
      const terms = [label, type, t.type, t.rows + 'x' + t.cols, t.rows + ' rows', t.cols + ' cols'];
      if (query && !terms.some(term => term.toLowerCase().replace(/\s+/g, '').includes(query))) continue;
      const selectedClass = t === selected ? ' selected' : '';
      const badge = t.isAccumulating ? ' <span class="accum-badge">scroll to capture</span>' : '';
      items.push('<div class="table-item' + selectedClass + '" data-index="' + t.index + '"' +
        ' role="button" tabindex="0" aria-pressed="' + (t === selected) + '">' +
        '<div><div class="table-item-label">' + escapeHtml(label) + '</div>' +
        '<div class="table-item-meta">' + t.rows + ' rows &times; ' + t.cols + ' cols' + badge +
        (t.scanning ? ' <span class="scan-dot" title="Scanning new rows"></span>' : '') + '</div></div>' +
        '<span class="table-item-type">' + escapeHtml(type) + '</span></div>');
    }
    $('no-matches').hidden = !query || !!items.length;
    tableList.innerHTML = items.join('');
    tableList.querySelectorAll('.table-item').forEach(item => {
      const choose = () => {
        const table = tables[Number(item.dataset.index)];
        if (!busy && table) loadPreview(table, true);
      };
      item.addEventListener('click', choose);
      item.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (event.key === 'Enter' && settings.shortcuts && preview &&
            tables[Number(item.dataset.index)] === selected) {
          if (!event.repeat) exportTable(settings.preferredFormat);
          return;
        }
        choose();
      });
    });
    if (focusedIndex !== null) tableList.querySelector('.table-item[data-index="' + focusedIndex + '"]')?.focus();
  }

  async function loadPreview(table, sync = false) {
    const start = ++epoch;
    selected = table;
    preview = null;
    errorLine.textContent = '';
    $('preview-container').innerHTML = '';
    show('preview-section', false);
    show('columns-section', false);
    show('export-section', false);
    renderTableList();
    renderCapture();
    try {
      if (sync) await request('selectTable', table, { scroll: settings.scrollOnSelect });
      if (start !== epoch) return;
      const result = await request('getPreview', table, { options: settings, limit: expanded ? 20 : 5 });
      if (start !== epoch) return;
      if (!Array.isArray(result.data) || !result.meta) throw Error('Preview unavailable. Refresh detection.');
      if (settings.rememberColumns && origin && !columnPicks.has(table.tableId)) {
        try {
          const key = await signature(origin, table, result.sourceHeaders || []);
          const stored = await chrome.storage.local.get('columnPresets');
          if (start !== epoch) return;
          const picks = presetFor(stored.columnPresets, key, table.cols);
          table.presetKey = key;
          if (picks) columnPicks.set(table.tableId, new Set(picks));
        } catch (error) {
          if (start === epoch) report('Could not load column picks. ' + error.message);
        }
      }
      if (start !== epoch) return;
      preview = result;
      // The page may have filtered its rows since detection.
      if (result.meta.rows != null && result.meta.rows !== table.rows) {
        table.rows = result.meta.rows;
        renderTableList();
      }
      renderColumns();
      renderPreview();
      show('export-section', true);
      const pagination = await request('checkPagination', table);
      if (start !== epoch) return;
      table.hasNext = pagination.available && pagination.supported;
      if (pagination.label) captureBtn.title = 'Click “' + pagination.label + '” to collect more rows';
      renderCapture();
    } catch (error) {
      if (start === epoch) report(error);
    }
  }

  function activeColumns() {
    if (!preview) return [];
    const picks = columnPicks.get(selected.tableId);
    const out = [];
    for (let i = 0; i < preview.meta.cols; i++) if (!picks || picks.has(i)) out.push(i);
    return out;
  }

  function renderPreview() {
    if (!preview) return;
    show('preview-section', true);
    const columns = activeColumns();
    $('columns-summary').textContent = columns.length === preview.meta.cols ? 'All' : columns.length + ' of ' + preview.meta.cols;
    $('preview-meta').textContent = preview.totalRows + ' × ' + columns.length;
    const count = Math.max(0, preview.totalRows - Number(!!preview.hasHeader));
    $('range-count').textContent = settings.rowRange ? count + (count === 1 ? ' data row' : ' data rows') : '';
    const shown = expanded ? columns : columns.slice(0, 12);
    let html = '<table class="preview-table">';
    preview.data.forEach((row, i) => {
      html += '<tr>';
      const tag = i === 0 && preview.hasHeader ? 'th' : 'td';
      for (const col of shown) {
        const full = String(row[col] ?? '');
        html += '<' + tag + ' title="' + escapeHtml(full) + '">' +
          escapeHtml(truncate(full, 80)) + '</' + tag + '>';
      }
      if (shown.length < columns.length) html += '<' + tag + '>…</' + tag + '>';
      html += '</tr>';
    });
    html += '</table>';
    const more = preview.totalRows - preview.data.length;
    if (more > 0) html += '<div class="preview-truncated">… ' + more + ' more rows</div>';
    $('preview-container').innerHTML = html;
  }

  function setPicks(picks, rebuild) {
    const table = selected;
    if (picks) columnPicks.set(table.tableId, picks);
    else columnPicks.delete(table.tableId);
    if (rebuild) renderColumns();
    renderPreview();
    if (settings.rememberColumns && table.presetKey) {
      savePreset(chrome.storage.local, navigator.locks, table.presetKey, picks ? [...picks] : null)
        .catch(error => report('Could not save column picks. ' + error.message));
    }
  }

  function renderColumns() {
    show('columns-section', true);
    const picks = columnPicks.get(selected.tableId);
    const labels = preview.headers || (preview.hasHeader ? preview.data[0] : null) || [];
    const items = [];
    for (let i = 0; i < preview.meta.cols; i++) {
      const label = String(labels[i] || '').trim() || 'Column ' + (i + 1);
      items.push('<label><input type="checkbox" data-col="' + i + '" ' + (!picks || picks.has(i) ? 'checked' : '') +
        '>' + escapeHtml(truncate(label, 40)) + '</label>');
    }
    items.push('<div class="columns-actions"><button type="button" id="cols-all">All</button>' +
      '<button type="button" id="cols-none">None</button></div>');
    columnsList.innerHTML = items.join('');
    columnsList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.addEventListener('change', () => {
        const set = new Set(activeColumns());
        if (cb.checked) set.add(Number(cb.dataset.col));
        else set.delete(Number(cb.dataset.col));
        setPicks(set, false);
      });
    });
    $('cols-all').addEventListener('click', () => setPicks(null, true));
    $('cols-none').addEventListener('click', () => setPicks(new Set(), true));
  }

  function renderCapture() {
    if (!selected) return;
    const { capture, capturing, isAccumulating, hasNext } = selected;
    show('pagination-section', !!(capture || capturing || isAccumulating || hasNext));
    captureBtn.hidden = !capturing && !hasNext;
    captureBtn.disabled = !!capturing;
    captureBtn.textContent = capturing ? 'Capturing…' : 'Capture all pages';
    stopBtn.hidden = !capturing || !settings.captureProgress;
    $('clear-capture-btn').hidden = !!capturing || !(isAccumulating || capture);
    const summary = $('capture-summary');
    summary.textContent = '';
    $('page-counts').hidden = true;
    if (!capture || (capturing && !settings.captureProgress)) return;
    const { pages = [], gaps = [], totalRows, reason, error, partial } = capture;
    const status = partial ? 'Partial capture. ' : '';
    const dataRows = capture.dataRows ?? Math.max(0, totalRows - Number(!!selected.hasHeader));
    const numbered = pages.every(p => p.page != null);
    const counts = pages.length + (pages.length === 1 ? ' page' : ' pages') + (numbered ? ', ' : ' captured, ') +
      dataRows + (dataRows === 1 ? ' row.' : ' rows.');
    const missing = gaps.length ? ' Missing pages: ' + gaps.join(', ') + '.' : '';
    const reasons = { cancelled: 'Stopped.', stopped: 'Stopped.', cap: 'Reached the click limit.',
      timeout: 'Next did not load.', limit: 'Reached the capture limit.', repeated: 'The page repeated.' };
    const detail = capturing || reason === 'end' ? '' : error || reasons[reason] || reason || '';
    summary.textContent = (status + counts + missing + ' ' + detail).trim();
    summary.classList.toggle('partial', !!partial);
    $('page-counts').hidden = !pages.length || !numbered;
    $('capture-details').textContent = !numbered ? '' : pages.map(p =>
      'Page ' + p.page + ' · ' + p.rows + (p.rows === 1 ? ' row' : ' rows') + ' · ' + p.added + ' added').join('\n');
  }

  function updateCapture(table, result, finished) {
    table.capture = result;
    table.capturing = !finished;
    if (Number.isFinite(result.totalRows)) table.rows = result.totalRows;
    if (finished) table.hasNext = false;
    renderTableList();
    if (selected !== table) return;
    renderCapture();
    if (finished) loadPreview(table);
  }

  captureBtn.addEventListener('click', async () => {
    const table = selected;
    if (!table || table.capturing) return;
    table.capturing = true;
    table.capture = null;
    errorLine.textContent = '';
    renderCapture();
    try {
      const result = await request('capturePagination', table, { options: settings, maxIterations: settings.paginationMax });
      if (tables.includes(table) && table.capturing) updateCapture(table, result, true);
    } catch (error) {
      if (!tables.includes(table)) return;
      table.capturing = false;
      if (selected === table) {
        renderCapture();
        report(error);
      }
    }
  });

  stopBtn.addEventListener('click', async () => {
    const table = selected;
    if (!table?.capturing) return;
    stopBtn.disabled = true;
    try {
      const result = await request('stopCapture', table);
      if (tables.includes(table) && table.capturing && result.pages) updateCapture(table, result, true);
    } catch (error) {
      if (selected === table) report(error);
    } finally {
      stopBtn.disabled = false;
    }
  });

  $('clear-capture-btn').addEventListener('click', async () => {
    const table = selected;
    if (!table || !confirm('Clear captured rows? Export first if you want to keep them.')) return;
    try {
      await request('clearCapture', table);
      // The content script already rescanned after discarding this capture.
      await detectTables(false);
    } catch (error) {
      if (selected === table) report(error);
    }
  });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.tab?.id !== tabId || (sender.frameId != null && sender.frameId !== 0)) return;
    const table = tables[message.tableIndex];
    if (!table || message.tableId !== table.tableId || message.generation !== table.generation) return;
    switch (message.action) {
      case 'tableSelected':
        loadPreview(table);
        break;
      case 'paginationProgress':
        resetCaptureTimer?.();
        updateCapture(table, message, message.finished);
        break;
      case 'scanningRows':
        table.scanning = message.scanning;
        renderTableList();
        break;
      case 'accumulatedRows': {
        const delta = message.totalRows - table.rows;
        table.rows = message.totalRows;
        if ('warning' in message) table.warning = message.warning;
        if ('rowGap' in message) table.rowGap = message.rowGap;
        renderTableList();
        if (table !== selected) return;
        if (preview) {
          if (settings.rowRange || settings.duplicatePolicy === 'exact' || preview.data.length < (expanded ? 20 : 5)) {
            loadPreview(table);
          } else {
            preview.totalRows += delta;
            renderPreview();
          }
        }
        break;
      }
    }
  });

  function confirmCopy(button) {
    if (button) {
      button.dataset.restoreLabel ??= button.textContent;
      button.textContent = '✓ Copied';
      clearTimeout(button._copyTimer);
      button._copyTimer = setTimeout(() => {
        button.textContent = button.dataset.restoreLabel;
        delete button.dataset.restoreLabel;
      }, 1200);
    }
    const row = tableList.querySelector('.table-item.selected');
    if (!row) return;
    row.classList.remove('copy-pulse');
    void row.offsetWidth;
    row.classList.add('copy-pulse');
    row.addEventListener('animationend', () => row.classList.remove('copy-pulse'), { once: true });
  }

  function download(text, format, table, note) {
    const mime = format === 'json' ? 'application/json' : format === 'csv' ? 'text/csv' : 'text/plain';
    const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }));
    const link = document.createElement('a');
    try {
      link.href = url;
      link.download = filename(table.label, site, format, settings);
      document.body.appendChild(link);
      link.click();
      showToast('Download started' + note);
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }

  async function exportTable(format, save = false) {
    const table = selected;
    if (!preview || !table || busy) return;
    const columns = activeColumns();
    if (!columns.length) return report('Pick at least one column.');
    const start = epoch;
    errorLine.textContent = '';
    try {
      const result = await request('getFormattedData', table, { format, columns, options: settings });
      if (epoch !== start) return;
      if (!result.success || typeof result.text !== 'string') throw Error('Export failed. Refresh detection.');
      const hidden = result.hiddenRows;
      const note = hidden ? '. ' + hidden + ' hidden row' + (hidden === 1 ? '' : 's') + ' left out' : '';
      if (save) return download(result.text, format, table, note);
      await navigator.clipboard.writeText(result.text);
      if (epoch !== start) return;
      showToast('Copied as ' + format.toUpperCase() + note);
      confirmCopy(formatButtons.find(btn => btn.dataset.format === format));
      if (settings.preferredFormat !== format) await saveSetting({ preferredFormat: format });
    } catch (error) {
      if (epoch === start) report(error.name === 'NotAllowedError' ? 'Clipboard access blocked.' : error);
    }
  }

  for (const btn of formatButtons) btn.addEventListener('click', () => exportTable(btn.dataset.format));
  $('download-btn').addEventListener('click', () => exportTable(settings.preferredFormat, true));
  document.addEventListener('keydown', event => {
    if (!settings.shortcuts || event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.shiftKey || event.ctrlKey || event.metaKey ||
      event.target.closest?.('input,select,textarea,[contenteditable]')) return;
    if (/^[1-4]$/.test(event.key)) {
      event.preventDefault();
      const preferredFormat = formats[Number(event.key) - 1];
      saveSetting({ preferredFormat });
    } else if (event.key === 'Enter' && preview && !event.target.closest?.('button,summary,a,[role="button"]')) {
      event.preventDefault();
      exportTable(settings.preferredFormat);
    }
  });

  try {
    const stored = await chrome.storage.local.get(Object.keys(defaults));
    updateSettings(stored);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local') applyChanges(changedSettings(changes));
    });
  } catch (error) {
    updateSettings({});
    report('Could not read settings. Reopen Table Copy before exporting. ' + error.message);
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) throw Error('No active tab.');
    tabId = tab.id;
    const url = tab.url && new URL(tab.url);
    site = url?.hostname || '';
    origin = site && url.origin;
    const status = await connect();
    if (status.success === false) throw Error(status.error || 'Cannot read page status.');
    active = status.active;
    chrome.tabs.connect(tabId, { frameId: 0 });
    // A table picked on the page stays picked. Otherwise look again, since the page may have changed.
    await detectTables(active && !status.hasSelection);
    if (!selected && !search.hidden) search.focus();
  } catch (error) {
    statusLine.textContent = 'Can’t read this page';
    report(error);
    show('controls', false);
  }
});
