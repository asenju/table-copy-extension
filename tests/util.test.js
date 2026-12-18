const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeData,
  padMatrix,
  mode,
  pickKeyColumns,
  makeRowKey,
  parseXUserNameText,
  isXTwitterHostname,
  shouldSkipXGenericRegion,
  isYouTubeHostname,
  isYouTubePlaylistPath,
  isSpotifyRecentsPath,
  isSpotifyRecentsDateLabel,
  getSpotifyEntityType,
  pickSpotifyPrimaryEntity,
  buildSpotifyRecentsRow
} = require('../lib/util.js');

test('normalizeData pads each row to the widest column count', () => {
  const out = normalizeData([['a'], ['b', 'c'], ['d', 'e', 'f']]);
  assert.deepEqual(out, [
    ['a', '', ''],
    ['b', 'c', ''],
    ['d', 'e', 'f']
  ]);
});

test('normalizeData leaves an empty array alone', () => {
  assert.deepEqual(normalizeData([]), []);
});

test('padMatrix pads with the given fill value', () => {
  const out = padMatrix([[1], [2, 3]], null, 3);
  assert.deepEqual(out, [
    [1, null, null],
    [2, 3, null]
  ]);
});

test('mode returns the most frequent value', () => {
  assert.equal(mode([1, 2, 2, 3, 3, 3, 4]), 3);
  assert.equal(mode([5]), 5);
});

test('pickKeyColumns picks the first column when nothing has enough data', () => {
  const data = [['H1', 'H2'], ['', ''], ['', '']];
  assert.deepEqual(pickKeyColumns(data), [0]);
});

test('pickKeyColumns picks up to 3 consistent non-empty columns', () => {
  const data = [
    ['Name', 'Tag', 'Notes', 'Extra'],
    ['Alice', 'admin', '', ''],
    ['Bob',   'user',  '',  ''],
    ['Carol', 'admin', '',  ''],
    ['Dave',  'user',  '',  '']
  ];
  const cols = pickKeyColumns(data);
  assert.ok(cols.includes(0));
  assert.ok(cols.includes(1));
  assert.ok(!cols.includes(2));
  assert.ok(!cols.includes(3));
});

test('makeRowKey lowercases, trims, and joins with the chosen separator', () => {
  const row = ['  Alice ', 'Admin', 'x'];
  assert.equal(makeRowKey(row, [0, 1]), 'alice||admin');
});

test('makeRowKey tolerates missing cells', () => {
  assert.equal(makeRowKey(['a'], [0, 5]), 'a||');
});

test('parseXUserNameText separates display name from X handles', () => {
  assert.deepEqual(
    parseXUserNameText('Example Author Verified @fixture_only • 2h'),
    { author: 'Example Author', handle: '@fixture_only' }
  );
});

test('shouldSkipXGenericRegion skips X sidebar and footer tables only on X hosts', () => {
  assert.equal(isXTwitterHostname('x.com'), true);
  assert.equal(isXTwitterHostname('mobile.twitter.com'), true);
  assert.equal(isXTwitterHostname('example.com'), false);
  assert.equal(
    shouldSkipXGenericRegion('x.com', [{ tagName: 'ASIDE', role: 'complementary' }]),
    true
  );
  assert.equal(
    shouldSkipXGenericRegion('x.com', [{ tagName: 'MAIN', role: 'main' }]),
    false
  );
  assert.equal(
    shouldSkipXGenericRegion('example.com', [{ tagName: 'ASIDE', role: 'complementary' }]),
    false
  );
});

test('isYouTubePlaylistPath identifies playlist pages with list ids', () => {
  assert.equal(isYouTubeHostname('www.youtube.com'), true);
  assert.equal(isYouTubeHostname('music.youtube.com'), true);
  assert.equal(isYouTubeHostname('youtu.be'), false);
  assert.equal(isYouTubePlaylistPath('www.youtube.com', '/playlist', '?list=LL'), true);
  assert.equal(isYouTubePlaylistPath('www.youtube.com', '/playlist', 'list=WL'), true);
  assert.equal(isYouTubePlaylistPath('www.youtube.com', '/watch', '?v=abc&list=LL'), false);
  assert.equal(isYouTubePlaylistPath('example.com', '/playlist', '?list=LL'), false);
});

test('isSpotifyRecentsPath only identifies Spotify recents pages', () => {
  assert.equal(isSpotifyRecentsPath('open.spotify.com', '/recents'), true);
  assert.equal(isSpotifyRecentsPath('open.spotify.com', '/recents/'), true);
  assert.equal(isSpotifyRecentsPath('spotify.com', '/recents'), false);
  assert.equal(isSpotifyRecentsPath('open.spotify.com', '/collection/tracks'), false);
});

test('isSpotifyRecentsDateLabel recognizes Spotify recents group headings', () => {
  assert.equal(isSpotifyRecentsDateLabel('Today'), true);
  assert.equal(isSpotifyRecentsDateLabel('Yesterday'), true);
  assert.equal(isSpotifyRecentsDateLabel('Tue, Jul 14'), true);
  assert.equal(isSpotifyRecentsDateLabel('Sun, Dec 14, 2025'), true);
  assert.equal(isSpotifyRecentsDateLabel('Recents'), false);
});

test('getSpotifyEntityType classifies Spotify content links', () => {
  assert.equal(getSpotifyEntityType('/episode/abc'), 'Episode');
  assert.equal(getSpotifyEntityType('https://open.spotify.com/track/abc'), 'Track');
  assert.equal(getSpotifyEntityType('/playlist/abc'), 'Playlist');
  assert.equal(getSpotifyEntityType('/collection/your-episodes'), 'Collection');
  assert.equal(getSpotifyEntityType('/search'), '');
});

test('pickSpotifyPrimaryEntity prefers the episode over its show subtitle link', () => {
  assert.deepEqual(pickSpotifyPrimaryEntity([
    { url: 'https://example.org/show/test-show', title: 'Sample Show' },
    { url: 'https://example.org/episode/test-01', title: '' },
    { url: 'https://example.org/episode/test-01', title: 'Sample episode' }
  ]), {
    url: 'https://example.org/episode/test-01',
    title: 'Sample episode',
    type: 'Episode'
  });
});

test('buildSpotifyRecentsRow extracts an episode and drops accessibility controls', () => {
  assert.deepEqual(buildSpotifyRecentsRow({
    date: 'Yesterday',
    title: 'Episode 001: A test of the playback controls',
    url: 'https://example.org/episode/test-01',
    segments: [
      'Episode 001: A test of the playback controls',
      'Sample Show',
      'Episode • 12 min left • played 2 days ago',
      'Collapsed Episode 001: A test of the playback controls',
      'More options for Episode 001: A test of the playback controls'
    ]
  }), [
    'Yesterday',
    'Episode 001: A test of the playback controls',
    'Sample Show',
    'Episode',
    '12 min left • played 2 days ago',
    'https://example.org/episode/test-01'
  ]);
});

test('buildSpotifyRecentsRow keeps collection activity as details, not a subtitle', () => {
  assert.deepEqual(buildSpotifyRecentsRow({
    date: 'Today',
    title: 'Sample collection',
    url: 'https://example.org/collection/test-library',
    segments: ['Sample collection', 'Added 2 min ago', 'Play Sample collection']
  }), [
    'Today',
    'Sample collection',
    '',
    'Collection',
    'Added 2 min ago',
    'https://example.org/collection/test-library'
  ]);
});
