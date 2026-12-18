'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('popup reuses an existing content script before injecting the bundle again', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const ping = popup.indexOf("chrome.tabs.sendMessage(tabId, { action: 'getStatus' })");
  const injection = popup.indexOf('chrome.scripting.executeScript');

  assert.notEqual(ping, -1);
  assert.notEqual(injection, -1);
  assert.ok(ping < injection);
});
