const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatJSON, formatTable, previewTable, previewTableAsync, projectColumns } = require('../lib/format.js');

const table = {
  data: [['Name', 'ID'], ['Alex', '1'], ['Beth', '2'], ['Chen', '3']],
  links: [[], ['/a', null], ['/b', null], ['/c', null]],
  hasHeader: true
};
const output = (fmt, opts, source = table, columns = null) => formatTable(source, columns, fmt, opts);

test('JSON reserves explicit data keys, including URL suffixes and __proto__', () => {
  const text = formatJSON([['Name', 'Name_url', 'Name_url (2)', '__proto__'], ['A', 'B', 'C', 'D']],
    [[], ['/a', null, '/c']]);
  assert.deepEqual(JSON.parse(text)[0], {
    Name: 'A', 'Name_url (3)': '/a', Name_url: 'B', 'Name_url (2)': 'C',
    'Name_url (2)_url': '/c', ['__proto__']: 'D'
  });
});

test('headerless JSON and Markdown keep row zero, its links and single-row tables', async () => {
  const single = { data: [['Alex', '1']], links: [['/a', null]], hasHeader: false };
  assert.deepEqual(JSON.parse(await output('json', {}, single)), [{ col_0: 'Alex', col_0_url: '/a', col_1: '1' }]);
  assert.equal(await output('markdown', {}, single), '| col_0 | col_1 |\n| --- | --- |\n| [Alex](/a) | 1 |');
  assert.equal(await output('tsv', {}, single), 'Alex\t1');
  const grid = { data: Array.from({ length: 2000 }, (_, id) => ['x', String(id)]), hasHeader: false };
  assert.equal(JSON.parse(await output('json', {}, grid)).length, 2000);
  assert.equal((await output('markdown', {}, grid)).split('\n').length, 2002);
});

test('identity projection reuses matrices, and text exports skip link reads', async () => {
  const all = projectColumns(table, [0, 1]);
  assert.equal(all.data, table.data);
  assert.equal(all.links, table.links);
  const noLinks = { ...table, get links() { throw new Error('Unexpected link scan'); } };
  assert.equal(await output('tsv', {}, noLinks, [0, 1]), 'Name\tID\nAlex\t1\nBeth\t2\nChen\t3');
  assert.equal(await output('csv', {}, noLinks, [1]), 'ID\n1\n2\n3');
  assert.deepEqual(JSON.parse(await output('json', { includeLinks: false }, noLinks, [1, 0]))[0], { ID: '1', Name: 'Alex' });
  assert.doesNotMatch(await output('markdown', { includeLinks: false }, noLinks), /\/a/);
});

test('header overrides distinguish actual first rows from synthetic titles', async () => {
  assert.equal(await output('csv', { includeHeader: false }), 'Alex,1\nBeth,2\nChen,3');
  assert.equal(await output('csv', { headerMode: 'none' }), 'Name,ID\nAlex,1\nBeth,2\nChen,3');
  assert.equal(await output('csv', { headerMode: 'none' }, { ...table, generatedHeader: true }), 'Alex,1\nBeth,2\nChen,3');
  assert.equal(await output('csv', { headerMode: 'generated' }), 'col_0,col_1\nAlex,1\nBeth,2\nChen,3');
  assert.equal(await output('csv', { headerMode: 'generated' }, { ...table, hasHeader: false }),
    'col_0,col_1\nName,ID\nAlex,1\nBeth,2\nChen,3');
  assert.deepEqual(JSON.parse(await output('json', { headerMode: 'first' }, { ...table, generatedHeader: true }))[0],
    { Alex: 'Beth', Alex_url: '/b', 1: '2' });
  assert.equal(JSON.parse(await output('json', { includeHeader: false }))[0].col_0, 'Alex');
  assert.match(await output('markdown', { includeHeader: false }), /^\|  \|  \|\n\| --- \| --- \|\n\| \[Alex\]/);
});

test('Excel BOM, locale delimiter and literal spreadsheet text apply only by request', async () => {
  const values = { data: [['+f', 'a;b'], ['=1', '-42'], ['@user', '   =sum'], ['"q"', 'x,y']], hasHeader: true };
  assert.equal(await output('csv', { csvDelimiter: ';' }, values), '+f,a;b\n=1,-42\n@user,   =sum\n"""q""","x,y"');
  assert.equal(await output('csv', { excelCsv: true, csvDelimiter: ';', safeText: true }, values),
    "\uFEFF'+f;\"a;b\"\n'=1;'-42\n'@user;'   =sum\n\"\"\"q\"\"\";x,y");
  assert.equal(await output('csv', { excelCsv: true }, values), '\uFEFF' + await output('csv', {}, values));
  assert.match(await output('tsv', { safeText: true }, values), /^'\+f\ta;b\n'=1\t'-42/);
  assert.equal(await output('json', { safeText: true }, values), await output('json', {}, values));
});

test('deduplication compares complete rows and links before range and projection', async () => {
  const repeated = { data: [['Name','ID'], ['A','1'], ['A','1'], ['A','2'], ['A','2'], ['a','2']],
    links: [[], ['/a'], ['/a'], ['/a'], ['/b'], ['/a']], hasHeader: true };
  for (const duplicatePolicy of ['current', 'all']) {
    assert.equal(await output('csv', { duplicatePolicy }, repeated, [0]), 'Name\nA\nA\nA\nA\na');
  }
  const options = { duplicatePolicy: 'exact', rowRange: true, rowStart: 2, rowEnd: 3 };
  assert.equal(await output('csv', options, repeated, [1]), 'ID\n2\n2');
  const rows = JSON.parse(await output('json', options, repeated, [0]));
  assert.deepEqual(rows, [{ Name: 'A', Name_url: '/a' }, { Name: 'A', Name_url: '/b' }]);
  assert.equal(await output('csv', { ...options, rowEnd: 0 }, repeated, [0]), 'Name\nA\nA\na');
  await assert.rejects(output('csv', { ...options, rowStart: 5 }), /range/i);
});

test('bounded previews use effective headers, data-row coordinates and untruncated counts', () => {
  assert.deepEqual(previewTable(table, { rowRange: true, rowStart: 2 }, 2),
    { data: [table.data[0], table.data[2]], hasHeader: true, totalRows: 3 });
  assert.deepEqual(previewTable(table, { includeHeader: false }, 1),
    { data: [table.data[1]], hasHeader: false, totalRows: 3 });
  assert.deepEqual(previewTable(table, { headerMode: 'generated' }, 1),
    { data: [['col_0','col_1']], hasHeader: true, totalRows: 4 });
});

test('exact previews yield while counting matching rows beyond the visible sample', async t => {
  const table = { data: Array.from({ length: 10000 }, (_, i) => [String(i >> 1)]), hasHeader: false };
  const options = { duplicatePolicy: 'exact', rowRange: true, rowStart: 3 };
  let time = 0;
  t.mock.method(performance, 'now', () => time += 3);
  let timerRan = false;
  const timer = setTimeout(() => { timerRan = true; }, 0);
  const preview = await previewTableAsync(table, options, 2);
  clearTimeout(timer);
  assert.equal(timerRan, true);
  assert.deepEqual(preview, { data: [['2'], ['3']], hasHeader: false, totalRows: 4998 });
  assert.deepEqual(preview, previewTable(table, options, 2));
});

test('large JSON exports yield and preserve the exact pretty-printed bytes, including numeric keys', async t => {
  let time = 0;
  t.mock.method(performance, 'now', () => time += 3);
  const rows = Array.from({ length: 10000 }, (_, i) => ['x' + i, i, '市\n"']);
  const source = { data: [['Name', '42', 'Note'], ...rows], hasHeader: true };
  const expected = JSON.stringify(rows.map(([Name, id, Note]) => ({ Name, 42: id, Note })), null, 2);
  let timerRan = false;
  const timer = setTimeout(() => { timerRan = true; }, 0);
  const actual = await output('json', {}, source, [0, 1, 2]);
  clearTimeout(timer);
  assert.equal(timerRan, true);
  assert.equal(actual.length, expected.length);
  assert.equal(actual, expected);
});
