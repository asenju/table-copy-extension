const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const settings = () => require('../lib/settings');

test('settings apply feature defaults and preserve all three existing keys', () => {
  const { defaults, normalize } = settings();
  assert.deepEqual(normalize({}), defaults);
  assert.deepEqual(defaults, {
    scrollOnSelect: false, paginationMax: 50, preferredFormat: 'tsv',
    rememberColumns: false, searchTables: true, includeHeader: true,
    excelCsv: false, csvDelimiter: ',', shortcuts: true, captureProgress: true,
    headerMode: 'detected', duplicatePolicy: 'current', rowRange: false,
    rowStart: 1, rowEnd: 0, includeHiddenRows: false, includeLinks: true, safeText: false, widePreview: true,
    customFilename: false, filenameTemplate: '{table}-{site}-{date}'
  });
  const old = { preferredFormat: 'json', scrollOnSelect: true, paginationMax: 32 };
  assert.deepEqual(normalize(old), { ...defaults, ...old });
  assert.deepEqual(normalize({ paginationMax: 500, safeText: 'off', preferredFormat: 'bad',
    headerMode: 1, csvDelimiter: true, rowStart: -2, filenameTemplate: '  ' }), { ...defaults, paginationMax: 200 });
});

test('settings page exposes every preference, old element IDs, reset, and keyboard shortcut help', () => {
  const html = fs.readFileSync(path.join(__dirname, '../options.html'), 'utf8');
  for (const name of Object.keys(settings().defaults)) assert.match(html, new RegExp('data-key="' + name + '"'));
  for (const id of ['scroll-on-select', 'pagination-max', 'reset']) assert.ok(html.includes('id="' + id + '"'));
  assert.match(html, /Alt\+T/);
});

test('download names keep the original default and expand only safe filename parts', () => {
  const { filename, defaults } = settings();
  const date = new Date(2026, 11, 1);
  assert.equal(filename('Daily: Orders ?', 'example.net', 'markdown', defaults, date), 'daily-orders.md');
  const custom = { customFilename: true, filenameTemplate: '../{site}/{table}-{date}' };
  assert.equal(filename('My Report', 'example.org', 'csv', custom, date), 'example.org-My Report-2026-12-01.csv');
  assert.equal(filename('...', '', 'json', { ...custom, filenameTemplate: '///' }), 'table.json');
});

test('column signatures isolate sites and schemas without storing raw headings', async () => {
  const { signature } = settings();
  const table = { label: 'People', type: 'html-table', cols: 2 };
  const a = await signature('https://one.example.org', table, ['ID', 'Phone']);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, await signature('https://one.example.org', { ...table, generation: 9 }, ['ID', 'Phone']));
  assert.notEqual(a, await signature('https://two.example.org', table, ['ID', 'Phone']));
  assert.notEqual(a, await signature('https://one.example.org', table, ['ID', 'Email']));
});

test('column preset writes serialize across popups, bound growth, reject quota errors and recover', async () => {
  const { savePreset, presetFor } = settings();
  const values = { rememberColumns: true };
  const storage = {
    get: async () => ({ ...values }),
    set: async patch => Object.assign(values, patch)
  };
  let queue = Promise.resolve();
  const locks = { request: (key, fn) => {
    assert.equal(key, 'table-copy-column-presets');
    const pending = queue.then(fn);
    queue = pending.catch(() => {});
    return pending;
  } };
  const id = i => String(i).padStart(64, '0');
  const write = (i, picks) => savePreset(storage, locks, id(i), picks);
  await Promise.all([write(0, [1]), write(1, [0, 2])]);
  assert.deepEqual(presetFor(values.columnPresets, id(0), 3), [1]);
  assert.deepEqual(presetFor(values.columnPresets, id(1), 3), [0, 2]);
  assert.equal(presetFor(values.columnPresets, id(1), 2), null);
  for (let i = 2; i < 100; i++) await write(i, [0]);
  assert.ok(values.columnPresets.length <= 64);
  assert.equal(presetFor(values.columnPresets, id(0), 3), null);
  await write(99, []);
  assert.deepEqual(presetFor(values.columnPresets, id(99), 3), []);
  await write(99, null);
  assert.equal(presetFor(values.columnPresets, id(99), 3), null);
  const set = storage.set;
  storage.set = async () => { throw Error('Quota exceeded'); };
  await assert.rejects(write(1, [0]), /Quota/);
  storage.set = set;
  await write(1, [1]);
  assert.deepEqual(presetFor(values.columnPresets, id(1), 2), [1]);
});

test('settings surface quota failures, restore saved values and reset only preferences', async () => {
  const cfg = settings();
  const values = { scrollOnSelect: true, preferredFormat: 'csv', unrelated: 'safe' };
  const listeners = {};
  const nodes = Object.fromEntries([...Object.keys(cfg.defaults), 'reset', 'status'].map(key => [key, {
    type: typeof cfg.defaults[key] === 'boolean' ? 'checkbox' : 'text', dataset: { key },
    classList: { add() {}, remove() {}, toggle() {} }, addEventListener(name, handler) { listeners[key] = handler; }
  }]));
  const local = { get: async () => values, set: async () => { throw Error('Quota exceeded'); } };
  const context = { TableCopySettings: cfg, chrome: { storage: { local, onChanged: { addListener() {} } } },
    setTimeout() {}, clearTimeout() {}, document: { getElementById: id => nodes[id],
      querySelectorAll: () => Object.keys(cfg.defaults).map(k => nodes[k]) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../options.js'), 'utf8'), context);
  await new Promise(setImmediate);
  assert.equal(nodes.scrollOnSelect.checked, true);
  nodes.scrollOnSelect.checked = false;
  await listeners.scrollOnSelect();
  assert.match(nodes.status.textContent, /could not save|couldn.t save/i);
  assert.equal(nodes.scrollOnSelect.checked, true);
  local.set = async patch => Object.assign(values, patch);
  await listeners.reset();
  assert.deepEqual(values, { ...cfg.defaults, unrelated: 'safe' });
});
