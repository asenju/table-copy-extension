const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  formatTSV,
  formatCSV,
  formatJSON,
  formatMarkdown,
  formatData,
  projectColumns
} = require('../lib/format.js');

const sample = {
  data: [
    ['Name', 'Age', 'City'],
    ['Alice', '30', 'Berlin'],
    ['Bob, Jr.', '25', 'New "York"'],
    ['Carol', '40', 'Line1\nLine2']
  ],
  links: [
    [null, null, null],
    ['https://example.com/alice', null, null],
    [null, null, null],
    ['https://example.com/carol', null, null]
  ]
};

test('formatTSV joins rows with newlines and cells with tabs', () => {
  const out = formatTSV([
    ['Name', 'Age', 'City'],
    ['Alice', '30', 'Berlin']
  ]);
  const rows = out.split('\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0], 'Name\tAge\tCity');
  assert.equal(rows[1], 'Alice\t30\tBerlin');
});

test('formatCSV quotes fields containing commas, quotes, or newlines', () => {
  const out = formatCSV(sample.data);
  const rows = out.split('\n');
  assert.equal(rows[0], 'Name,Age,City');
  // Cell with a comma must be quoted; inner quotes doubled.
  assert.equal(rows[2], '"Bob, Jr.",25,"New ""York"""');
  // Cell with a newline must be quoted; the literal newline stays inside the
  // quotes so split('\n') yields more parts than rows. Look directly at the
  // raw substring instead.
  assert.ok(out.includes('"Line1\nLine2"'));
});

test('formatJSON converts rows to objects keyed by header', () => {
  const out = formatJSON(sample.data);
  const parsed = JSON.parse(out);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { Name: 'Alice', Age: '30', City: 'Berlin' });
});

test('formatJSON adds _url fields when links are present', () => {
  const out = formatJSON(sample.data, sample.links);
  const parsed = JSON.parse(out);
  assert.equal(parsed[0].Name_url, 'https://example.com/alice');
  assert.equal(parsed[1].Name_url, undefined);
});

test('formatJSON falls back to col_N for blank headers', () => {
  const out = formatJSON([['', 'B'], ['x', 'y']]);
  const parsed = JSON.parse(out);
  assert.equal(parsed[0].col_0, 'x');
  assert.equal(parsed[0].B, 'y');
});

test('formatMarkdown renders header, divider, and rows', () => {
  const out = formatMarkdown([['A', 'B'], ['1', '2']]);
  const lines = out.split('\n');
  assert.equal(lines[0], '| A | B |');
  assert.equal(lines[1], '| --- | --- |');
  assert.equal(lines[2], '| 1 | 2 |');
});

test('formatMarkdown escapes pipes inside cells and emits links', () => {
  const data = [['Name'], ['a|b'], ['Alice']];
  const links = [[null], [null], ['https://example.com/alice']];
  const out = formatMarkdown(data, links);
  assert.ok(out.includes('| a\\|b |'));
  assert.ok(out.includes('| [Alice](https://example.com/alice) |'));
});

test('formatMarkdown escapes both parentheses inside URLs', () => {
  const data = [['Page'], ['Wiki']];
  const links = [[null], ['https://example.org/wiki/Foo_(bar)']];
  const out = formatMarkdown(data, links);
  assert.equal(out.split('\n')[2], '| [Wiki](https://example.org/wiki/Foo_\\(bar\\)) |');
});

test('formatMarkdown keeps brackets and URL delimiters inside a linked cell', () => {
  const rows = [['Page', 'ID'], ['Volume [2]', '9']];
  const links = [[], ['https://example.org/two words?q=b|c&n=%20']];
  assert.equal(formatMarkdown(rows, links).split('\n')[2],
    '| [Volume \\[2\\]](https://example.org/two%20words?q=b%7Cc&n=%20) | 9 |');
});

test('formatMarkdown keeps CRLF and legacy CR line breaks inside the same row', () => {
  const out = formatMarkdown([['Address'], ['First\r\nSecond\rThird\nFourth']]);
  assert.equal(out, '| Address |\n| --- |\n| First Second Third Fourth |');
});

test('projectColumns returns full data when columns is null', () => {
  const out = projectColumns(sample, null);
  assert.equal(out.data, sample.data);
  assert.equal(out.links, sample.links);
});

test('projectColumns restricts to selected columns for data and links', () => {
  const out = projectColumns(sample, [0, 2]);
  assert.deepEqual(out.data[0], ['Name', 'City']);
  assert.deepEqual(out.data[1], ['Alice', 'Berlin']);
  assert.deepEqual(out.links[1], ['https://example.com/alice', null]);
});

test('projectColumns with empty array yields empty rows', () => {
  const out = projectColumns(sample, []);
  assert.equal(out.data.length, sample.data.length);
  assert.deepEqual(out.data[0], []);
});

test('formatData routes to the requested format', () => {
  assert.equal(formatData([['a','b']], null, 'tsv'), 'a\tb');
  assert.equal(formatData([['a','b']], null, 'csv'), 'a,b');
  assert.equal(formatData([['a','b']], null, 'unknown'), 'a\tb'); // fallback
});

test('formatJSON keeps every column when headers repeat', () => {
  const data = [
    ['Name', 'Name', '', 'Name', 'col_2'],
    ['Alice', 'Smith', 'x', 'A.', 'y']
  ];
  const links = [
    [null, null, null, null, null],
    [null, 'https://example.com/smith', null, null, null]
  ];
  const parsed = JSON.parse(formatJSON(data, links));
  assert.deepEqual(parsed[0], {
    Name: 'Alice',
    'Name (2)': 'Smith',
    'Name (2)_url': 'https://example.com/smith',
    col_2: 'x',
    'Name (3)': 'A.',
    'col_2 (2)': 'y'
  });
});
