const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const contentSource = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

test('content detection routes Spotify recents through its dedicated extractor', () => {
  assert.match(contentSource, /function detectSpotifyRecents\s*\(/);
  assert.match(
    contentSource,
    /function detectAllTables\s*\(\)[\s\S]*?if \(isSpotifyRecentsPage\(\)\)[\s\S]{0,120}?detectSpotifyRecents\(\)/
  );
});

test('Spotify recents extractor emits useful columns and supports scroll rescans', () => {
  assert.match(
    contentSource,
    /\['Date', 'Title', 'Subtitle', 'Type', 'Details', 'URL'\]/
  );
  assert.match(contentSource, /extractor:\s*'spotify-recents'/);
  assert.match(
    contentSource,
    /if \(extractor === 'spotify-recents'\) return extractSpotifyRecentsData\(rows\);/
  );
});
