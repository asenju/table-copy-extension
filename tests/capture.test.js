const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCapture, mergeWindow, paginationRoute, pageGaps } = require('../lib/util');

function matrix(data, ids = [], links = null) { return {data, ids, links}; }

test('headerless pages retain row zero, case, embedded separators and late fields', () => {
  const acc = createCapture(false);
  mergeWindow(acc, matrix([['a','b','c','d'], ['a||b','c']]));
  const added = mergeWindow(acc, matrix([['a','b','c','e'], ['a','b||c'], ['A','b','c','d']]));
  assert.equal(added, 3);
  assert.equal(acc.data.length, 5);
  assert.equal(mergeWindow(acc, matrix([['a','b','c','e']])), 0);
});

test('record identity updates a rendered row, exact mode includes link differences', () => {
  const acc = createCapture(true);
  mergeWindow(acc, matrix([['Name'], ['old']], [null,'one']));
  mergeWindow(acc, matrix([['Name'], ['new'], ['new']], [null,'one','two']));
  assert.deepEqual(acc.data, [['Name'], ['new'], ['new']]);
  const exact = createCapture(false, 'exact');
  assert.equal(mergeWindow(exact, matrix([['A'],['A'],['A']], [], [['a'],['b'],['a']])), 2);
});

test('keep all retains identical records on different pages without repeating a scroll window', () => {
  const acc = createCapture(false, 'all');
  const batch = matrix([['A'],['A']]);
  assert.equal(mergeWindow(acc, batch), 2);
  assert.equal(mergeWindow(acc, batch), 0);
  assert.equal(mergeWindow(acc, batch, 'page:2'), 2);
});

test('capture pauses at a row or byte limit, leaving the full previous result intact', () => {
  for (const limits of [{rows:2}, {bytes:150}]) {
    const acc = createCapture(false, 'current', limits);
    mergeWindow(acc, matrix([['a'], ['b']]));
    mergeWindow(acc, matrix([['x'.repeat(200)]]));
    assert.equal(acc.full, true);
    assert.deepEqual(acc.data, [['a'],['b']]);
    assert.equal(acc.index.size, 2);
  }
});

test('only pagination route components may change during capture', () => {
  const base = 'https://example.com/orders?filter=x&page=1';
  assert.equal(paginationRoute(base), paginationRoute(base.replace('page=1', 'page=3')));
  assert.notEqual(paginationRoute(base), paginationRoute(base + '#other'));
  assert.notEqual(paginationRoute(base), paginationRoute(base.replace('orders','people')));
  assert.notEqual(paginationRoute(base), paginationRoute(base.replace('filter=x','filter=y')));
});

test('gaps report missing source page numbers, not record counts', () => {
  assert.deepEqual(pageGaps([{page:4},{page:5},{page:8}]), [6,7]);
  assert.deepEqual(pageGaps([{page:null},{page:5},{page:6}]), []);
});

test('DOM neighbours place backfilled rows even without usable scroll geometry or sortable IDs', () => {
  const acc = createCapture(true);
  const scan = names => mergeWindow(acc, matrix([['Name'], ...names.map(n=>[n])]));
  scan(['oak','elm','pine']);
  scan(['birch','ash','fir']);
  scan(['elm','pine','yew','ivy','birch','ash']);
  scan(['rose','oak','elm']);
  const ordered = acc.data.map((_,i)=>i).slice(1).sort((a,b)=>acc.positions[a]-acc.positions[b]);
  assert.deepEqual(ordered.map(i=>acc.data[i][0]), ['rose','oak','elm','pine','yew','ivy','birch','ash','fir']);
});

test('one-sided overlap can fill a gap between two previously disjoint windows', () => {
  const acc = createCapture(false);
  const scan = names => mergeWindow(acc, matrix(names.map(n=>[n])));
  scan(['oak','pine']);
  scan(['birch','fir']);
  scan(['elm','ash','birch']);
  const order = acc.data.map((_,i)=>i).sort((a,b)=>acc.positions[a]-acc.positions[b]);
  assert.deepEqual(order.map(i=>acc.data[i][0]), ['oak','pine','elm','ash','birch','fir']);
});

test('a new page appends after older records even when it repeats them out of order', () => {
  const acc = createCapture(true);
  mergeWindow(acc,matrix([['Name'],['A'],['B']]));
  mergeWindow(acc,matrix([['Name'],['B'],['A'],['C']]),'batch:1');
  assert.ok(acc.positions[3]>acc.positions[2]);
});

test('switching to keep all retains earlier rows and the newly visible duplicates', () => {
  const acc = createCapture(false);
  mergeWindow(acc,matrix([['a'],['b']]));
  require('../lib/util').setCapturePolicy(acc,'all');
  mergeWindow(acc,matrix([['b'],['b'],['c']]));
  assert.deepEqual(acc.data, [['a'],['b'],['b'],['c']]);
});
