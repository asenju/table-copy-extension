const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const util = require('../lib/util.js');
const contentSource = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

test('isGleangoAttendeesPath identifies event attendee directories', () => {
  assert.equal(util.isGleangoAttendeesPath?.(
    'events.gleango.com',
    '/hub/events/test-event/attendees/'
  ), true);
  assert.equal(util.isGleangoAttendeesPath?.(
    'events.gleango.com',
    '/hub/events/test-event/sponsors'
  ), false);
  assert.equal(util.isGleangoAttendeesPath?.(
    'example.com',
    '/hub/events/test-event/attendees'
  ), false);
});

test('buildGleangoAttendeeRow keeps the displayed role and company together', () => {
  assert.deepEqual(util.buildGleangoAttendeeRow?.({
    name: 'Example Attendee',
    segments: ['EA', 'Example Attendee', 'Designer / Example Studio', 'Connect', 'Message']
  }), [
    'Example Attendee',
    'Designer / Example Studio'
  ]);
});

test('content detection routes Gleango attendees through its own extractor', () => {
  assert.match(contentSource, /function detectGleangoAttendees\s*\(/);
  assert.match(
    contentSource,
    /function detectAllTables\s*\(\)[\s\S]*?if \(isGleangoAttendeesPage\(\)\)[\s\S]{0,120}?detectGleangoAttendees\(\)/
  );
  assert.match(contentSource, /\['Name', 'Title \/ Company'\]/);
  assert.match(contentSource, /extractor:\s*'gleango-attendees'/);
  assert.match(
    contentSource,
    /if \(extractor === 'gleango-attendees'\) return extractGleangoAttendeesData\(rows\);/
  );
});
