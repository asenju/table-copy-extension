const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const TableCopySettings = require('../lib/settings');

const tick = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const wait = new Promise(done => { resolve = done; });
  return { resolve, wait };
};

async function setup(overrides = {}, count = 2, stored = {}, extra = {}) {
  const ids = {}, requests = [], documentEvents = {}, copied = [];
  let message, changed;
  const tables = Array.from({ length: count }, (_, index) => ({
    index, tableId: 't' + index, generation: 4, type: 'html-table',
    cols: 2, rows: index + 2, hasHeader: true, label: 'Table ' + index
  }));
  function node(id) {
    const listeners = {};
    return ids[id] ??= {
      id, value: '', style: {}, dataset: {}, textContent: '', innerHTML: '',
      classList: { contains() { return false; }, add() {}, remove() {}, toggle() {} },
      focus() {}, setAttribute() {}, querySelectorAll() { return []; }, querySelector() { return null; },
      addEventListener: (name, fn) => { listeners[name] = fn; },
      click: () => listeners.click?.(), input: () => listeners.input?.(), change: () => listeners.change?.()
    };
  }
  const buttons = ['tsv','csv','json','markdown'].map(format => {
    const button = node('copy-' + format);
    button.dataset.format = format;
    return button;
  });
  const document = {
    getElementById: node, body: node('body'), addEventListener: (name, fn) => { documentEvents[name] = fn; },
    querySelectorAll: sel => sel.includes('data-format') ? buttons : [], querySelector: () => null
  };
  const chrome = {
    scripting: { executeScript: extra.executeScript ?? (async () => { throw Error(extra.inject); }) },
    tabs: {
      connect() {},
      query: async () => [{ id: 10, url: 'https://example.org/path' }],
      sendMessage: async (tab, request) => {
        requests.push(request);
        const { action, index, tableId, generation, requestId } = request;
        const reply = { success: true, index, tableId, generation, requestId };
        if (overrides[action]) return overrides[action](request, reply);
        if (action === 'getStatus') return { ...reply, active: true, version: 2 };
        if (action === 'getDetectedTables') return { ...reply, generation: 4, tables, selectedIndex: null };
        if (action === 'getPreview' || action === 'getTableData') return preview(request, reply);
        if (action === 'getFormattedData') return { ...reply, text: 'Export ' + index };
        if (action === 'checkPagination') return { ...reply, available: true, supported: true };
        return reply;
      }
    },
    storage: { local: { get: async () => stored, set: async patch => Object.assign(stored, patch) },
      onChanged: { addListener(fn) { changed = fn; } } },
    runtime: { onMessage: { addListener(fn) { message = fn; } } },
    action: { setBadgeText: async () => {} }
  };
  const context = { document, chrome, TableCopySettings, URL, clearTimeout, console,
    setTimeout(fn, delay) { return setTimeout(fn, delay >= 5000 ? 50 : delay).unref(); },
    crypto, confirm: () => true, navigator: { clipboard: { writeText: async text => copied.push(text) } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../popup.js'), 'utf8'), context);
  await documentEvents.DOMContentLoaded();
  function event(index, patch = {}, tab = 10) {
    message({ action: 'tableSelected', tableIndex: index, tableId: 't' + index, generation: 4, ...patch },
      { tab: { id: tab }, frameId: 0 });
    return tick();
  }
  return { ids, requests, event, copied, stored, node,
    key: key => documentEvents.keydown({ key, target: document.body, preventDefault() {} }),
    change: patch => changed(patch, 'local') };
}

function preview(request, reply) {
  return { ...reply, data: [['Heading','ID'], ['Record ' + request.index, '1']], headers: ['Heading','ID'],
    hasHeader: true, totalRows: request.index + 2, meta: { cols: 2, hasHeader: true } };
}

test('a late first preview cannot replace the newly selected table', async () => {
  const slow = deferred();
  const { ids, event, requests } = await setup({ getPreview: async (req, reply) => {
    if (!req.index) await slow.wait;
    return preview(req, reply);
  } });
  await event(0);
  await event(1);
  slow.resolve();
  await tick();
  assert.match(ids['preview-container'].innerHTML, /Record 1/);
  const previews = requests.filter(r => r.action === 'getPreview');
  assert.equal(previews.length, 2);
  assert.equal(previews[1].limit, 5);
  assert.equal(previews[1].tableId, 't1');
  assert.equal(previews[1].generation, 4);
  assert.notEqual(previews[0].requestId, previews[1].requestId);
});

test('wrong sender, table ID and generation cannot change the selection or row count', async () => {
  const { ids, event } = await setup();
  await event(0);
  await event(1, {}, 11);
  await event(1, { generation: 3 });
  await event(1, { tableId: 't0' });
  await event(0, { action: 'accumulatedRows', totalRows: 500 }, 11);
  assert.match(ids['preview-container'].innerHTML, /Record 0/);
  assert.doesNotMatch(ids['table-list'].innerHTML, /500 rows/);
});

test('an unavailable preview hides old controls and a failed deactivate keeps the page active', async () => {
  const { ids, event } = await setup({
    getPreview: (req, reply) => req.index ? { ...reply, success: false, error: 'Table replaced' } : preview(req, reply),
    deactivate: () => Promise.reject(Error('Tab closed'))
  });
  await event(0);
  await event(1);
  assert.equal(ids['export-section'].style.display, 'none');
  assert.match(ids['error-line'].textContent, /Table replaced/);
  await ids['turn-off-btn'].click();
  await tick();
  assert.match(ids['error-line'].textContent, /tab|page/i);
  assert.equal(ids['toggle-btn'].textContent, 'Refresh detection');
});

test('a preview deadline leaves a user-facing error and no stale export', async () => {
  const { ids, event } = await setup({ getPreview: () => new Promise(() => {}) });
  await event(1);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.match(ids['error-line'].textContent, /timed out/i);
  assert.equal(ids['export-section'].style.display, 'none');
});

test('neither a stale export nor a mismatched reply can reach the clipboard', async () => {
  const slow = deferred();
  const { ids, event, copied } = await setup({ getFormattedData: async (req, reply) => {
    if (!req.index) await slow.wait;
    return { ...reply, tableId: 't0', text: 'Wrong record' };
  } });
  await event(0);
  ids['copy-tsv'].click();
  await event(1);
  slow.resolve();
  await tick();
  await ids['copy-tsv'].click();
  await tick();
  assert.deepEqual(copied, []);
  assert.match(ids['error-line'].textContent, /changed|stale|mismatch/i);
});

test('search appears above five tables, filters results and respects live settings', async () => {
  const { ids, change } = await setup({}, 6);
  assert.equal(ids['table-search'].hidden, false);
  ids['table-search'].value = 'table 5';
  ids['table-search'].input();
  assert.match(ids['table-list'].innerHTML, /Table 5/);
  assert.doesNotMatch(ids['table-list'].innerHTML, /Table 1/);
  change({ searchTables: { newValue: false } });
  assert.equal(ids['table-search'].hidden, true);
  assert.match(ids['table-list'].innerHTML, /Table 1/);
  assert.equal((await setup({}, 5)).ids['table-search'].hidden, true);
});

test('popup format keys choose a preference and Enter copies only the current selection', async () => {
  const { key, event, copied, requests, change } = await setup();
  await event(0);
  key('3');
  await tick();
  assert.equal(copied.length, 0);
  key('Enter');
  await tick();
  assert.deepEqual(copied, ['Export 0']);
  assert.equal(requests.find(r => r.action === 'getFormattedData').format, 'json');
  change({ shortcuts: { newValue: false } });
  key('Enter');
  await tick();
  assert.deepEqual(copied, ['Export 0']);
});

test('partial capture exposes page counts, gaps and the stop reason without claiming completion', async () => {
  const { ids, event } = await setup({ capturePagination: (req, reply) => ({
    ...reply, success: false, partial: true, reason: 'timeout', error: 'Next did not load.',
    pages: [{ page: 1, rows: 2, added: 2 }, { page: 3, rows: 4, added: 3 }], gaps: [2], totalRows: 6
  }) });
  await event(0);
  await ids['capture-pages-btn'].click();
  await tick();
  assert.match(ids['capture-summary'].textContent, /partial/i);
  assert.match(ids['capture-summary'].textContent, /Next did not load/);
  assert.match(ids['capture-summary'].textContent, /gap|missing/i);
  assert.match(ids['capture-details'].textContent, /3.*4 rows/);
  assert.equal(ids['export-section'].style.display, 'block');
});

test('a reply missing a success acknowledgement cannot turn off the local UI', async () => {
  const { ids, event } = await setup({ deactivate: req => ({ requestId: req.requestId }) });
  await event(0);
  await ids['turn-off-btn'].click();
  assert.equal(ids['toggle-btn'].textContent, 'Refresh detection');
  assert.match(ids['error-line'].textContent, /confirm|acknowledge|changed/i);
});

test('expand requests a larger bounded preview without fetching the entire table', async () => {
  const { ids, event, requests, change } = await setup();
  await event(0);
  await ids['expand-btn'].click();
  await tick();
  const previews = requests.filter(req => req.action === 'getPreview');
  assert.deepEqual(previews.map(req => req.limit), [5, 20]);
  assert.equal(requests.some(req => req.action === 'getTableData'), false);
  change({ widePreview: { newValue: false } });
  await tick();
  assert.equal(ids['expand-btn'].hidden, true);
  assert.equal(requests.filter(req => req.action === 'getPreview').at(-1).limit, 5);
});

test('stop keeps the partial result exportable and sends the original table identity', async () => {
  const delayed = deferred();
  const partial = { reason: 'cancelled', partial: true, pages: [{ page: 1, rows: 2, added: 2 }],
    gaps: [], totalRows: 3 };
  const { ids, requests, event, copied } = await setup({
    capturePagination: async (req, reply) => { await delayed.wait; return { ...reply, ...partial }; },
    stopCapture: (req, reply) => ({ ...reply, ...partial })
  });
  await event(1);
  ids['capture-pages-btn'].click();
  await event(1, { action: 'paginationProgress', ...partial, partial: false });
  assert.equal(ids['stop-btn'].hidden, false);
  assert.match(ids['capture-summary'].textContent, /1 page/);
  await ids['stop-btn'].click();
  delayed.resolve();
  await tick();
  assert.equal(requests.find(req => req.action === 'stopCapture').tableId, 't1');
  assert.equal(ids['stop-btn'].hidden, true);
  assert.match(ids['capture-summary'].textContent, /partial/i);
  await ids['copy-json'].click();
  assert.deepEqual(copied, ['Export 1']);
});

test('a display-only range change cannot silently reuse different rows for export', async () => {
  const { ids, event, requests } = await setup({}, 2, { rowRange: true, rowStart: 1, rowEnd: 5 });
  await event(1);
  ids['row-start'].valueAsNumber = 2;
  ids['row-end'].valueAsNumber = 3;
  await ids['row-start'].change();
  await tick();
  assert.match(ids['range-count'].textContent, /2 data rows/);
  await ids['copy-json'].click();
  const options = requests.find(req => req.action === 'getFormattedData').options;
  assert.equal(options.rowStart, 2);
  assert.equal(options.rowEnd, 3);
});

test('progress reports data rows without counting the displayed header', async () => {
  const { ids, event } = await setup();
  await event(0);
  await event(0, { action: 'paginationProgress', pages: [{ page: 1, rows: 2, added: 2 }], totalRows: 3 });
  assert.match(ids['capture-summary'].textContent, /1 page, 2 rows/);
});

test('the popup reports only a count when source page numbers are unavailable', async () => {
  const { ids, event } = await setup();
  await event(0);
  await event(0, { action:'paginationProgress', pages:[{page:1,rows:2,added:2}],totalRows:3 });
  await event(0, { action:'paginationProgress', finished:true, reason:'end',
    pages:[{page:null,rows:2,added:2},{page:null,rows:2,added:2}],totalRows:5 });
  assert.match(ids['capture-summary'].textContent,/2 pages captured/);
  assert.equal(ids['page-counts'].hidden,true);
  assert.equal(ids['capture-details'].textContent,'');
});

test('a virtual scroll gap is visible before selection and clears when the rows are recovered', async () => {
  const {ids, event} = await setup();
  const hint = 'Some rows may be missing; scroll more slowly to capture them';
  await event(0, {action:'accumulatedRows',totalRows:101,warning:hint,rowGap:true});
  assert.equal(ids['warning-line'].textContent,hint);
  await event(1);
  assert.equal(ids['warning-line'].textContent,'');
  await event(0);
  assert.equal(ids['warning-line'].textContent,hint);
  await event(0, {action:'accumulatedRows',totalRows:151,warning:'',rowGap:false});
  assert.equal(ids['warning-line'].textContent,'');
});

test('the header toggle is remembered and passed to preview and export', async () => {
  const { ids, event, stored, requests } = await setup();
  await event(0);
  ids['include-header'].checked = false;
  await ids['include-header'].change();
  await tick();
  await ids['copy-tsv'].click();
  assert.equal(stored.includeHeader, false);
  assert.equal(requests.filter(r => r.action === 'getPreview').at(-1).options.includeHeader, false);
  assert.equal(requests.find(r => r.action === 'getFormattedData').options.includeHeader, false);
});

test('after an acknowledged clear the popup reads existing metadata without triggering a second scan', async () => {
  const { ids, requests, event } = await setup();
  await event(0);
  await event(0, { action: 'paginationProgress', pages: [{ page: 1, rows: 2, added: 2 }], totalRows: 3, finished: true });
  await ids['clear-capture-btn'].click();
  assert.equal(requests.find(r => r.action === 'clearCapture').tableId, 't0');
  assert.equal(requests.filter(r => r.action === 'getDetectedTables').at(-1).refresh, false);
});

test('opening the popup looks for tables, and a single table is ready to copy', async () => {
  const idle = (req, reply) => ({ ...reply, active: false, version: 2 });
  const one = await setup({ getStatus: idle }, 1);
  assert.deepEqual(one.requests.slice(0, 3).map(r => r.action), ['getStatus', 'activate', 'getDetectedTables']);
  assert.equal(one.requests[1].pick, undefined);
  assert.match(one.ids['preview-container'].innerHTML, /Record 0/);
  assert.equal(one.ids['export-section'].style.display, 'block');
  assert.equal(one.ids['pick-btn'].style.display, 'none');

  const two = await setup({ getStatus: idle });
  assert.equal(two.requests.some(r => r.action === 'getPreview'), false);
  assert.equal(two.ids['pick-btn'].style.display, 'block');
});

test('reopening looks again unless a table was picked on the page', async () => {
  for (const hasSelection of [false, true]) {
    const { requests } = await setup({ getStatus: (req, reply) => ({ ...reply, active: true, version: 2, hasSelection }) });
    assert.equal(requests.find(r => r.action === 'getDetectedTables').refresh, !hasSelection);
  }
});

test('the popup outlines the table it opens with, without counting it as picked or scrolling to it', async () => {
  const outlined = async (overrides, count) => (await setup(overrides, count, { scrollOnSelect: true })).requests
    .filter(r => ['outlineTable', 'selectTable'].includes(r.action)).map(r => [r.action, r.tableId, r.scroll]);
  assert.deepEqual(await outlined({}, 1), [['outlineTable', 't0', undefined]]);
  assert.deepEqual(await outlined({}, 2), []);
});

test('a missing receiver loads the dependencies once on the active tab and retries before preview', async () => {
  const injections = [];
  const { requests, ids } = await setup({
    getStatus: (req, reply) => {
      if (!injections.length) throw Error('Receiving end does not exist.');
      return { ...reply, active: true, version: 2 };
    }
  }, 1, {}, { executeScript: async details => injections.push(structuredClone(details)) });
  assert.deepEqual(injections, [{
    target: { tabId: 10 }, files: ['lib/format.js', 'lib/util.js', 'content.js']
  }]);
  assert.deepEqual(requests.slice(0, 3).map(r => r.action), ['getStatus', 'getStatus', 'getDetectedTables']);
  assert.match(ids['preview-container'].innerHTML, /Record 0/);
});

test('a working, outdated or timed-out receiver does not trigger injection', async () => {
  for (const getStatus of [
    () => ({ active: true, version: 2 }),
    () => ({ active: true, version: 1 }),
    () => { throw Error('The page timed out. Refresh detection and try again.'); }
  ]) {
    let injections = 0;
    await setup({ getStatus }, 1, {}, { executeScript: async () => { injections++; } });
    assert.equal(injections, 0);
  }
});

test('a page Chrome protects gets plain words and no dead buttons', async () => {
  const missing = () => { throw Error('Could not establish connection. Receiving end does not exist.'); };
  const web = await setup({ getStatus: missing }, 2, {}, { inject: 'Cannot access a chrome:// URL' });
  assert.match(web.ids['error-line'].textContent, /Open a regular website/);
  assert.equal(web.ids.controls.style.display, 'none');
  const file = await setup({ getStatus: missing }, 2, {}, { inject: 'Cannot access contents of url "file:///a.html". Extension manifest must request permission to access this host.' });
  assert.match(file.ids['error-line'].textContent, /Allow access to file URLs/);
});
