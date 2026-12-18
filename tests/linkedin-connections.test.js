const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const util = require('../lib/util.js');
const contentSource = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

test('isLinkedInConnectionsPath identifies the connections page', () => {
  assert.equal(util.isLinkedInConnectionsPath?.(
    'www.linkedin.com',
    '/mynetwork/invite-connect/connections/'
  ), true);
  assert.equal(util.isLinkedInConnectionsPath?.(
    'www.linkedin.com',
    '/mynetwork/invite-connect/people/'
  ), false);
});

test('buildLinkedInConnectionRow joins a wrapped headline and drops actions', () => {
  assert.deepEqual(util.buildLinkedInConnectionRow?.({
    name: 'Example Contact',
    profileUrl: 'https://example.org/in/contact-01/',
    segments: [
      'Example Contact',
      'Test engineer at Example Studio working on the',
      'fixture',
      'Connected on January 1, 2000',
      'Message',
      'More actions'
    ]
  }), [
    'Example Contact',
    'Test engineer at Example Studio working on the fixture',
    'January 1, 2000',
    'https://example.org/in/contact-01/'
  ]);
});

test('content detection routes LinkedIn connections through its own extractor', () => {
  assert.match(contentSource, /function detectLinkedInConnections\s*\(/);
  assert.match(
    contentSource,
    /function detectAllTables\s*\(\)[\s\S]*?if \(isLinkedInConnectionsPage\(\)\)[\s\S]{0,120}?detectLinkedInConnections\(\)/
  );
  assert.match(contentSource, /\['Name', 'Headline', 'Connected On', 'Profile URL'\]/);
  assert.match(contentSource, /extractor:\s*'linkedin-connections'/);
  assert.match(
    contentSource,
    /if \(extractor === 'linkedin-connections'\) return extractLinkedInConnectionsData\(rows\);/
  );
});
