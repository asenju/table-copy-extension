const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('popup uses a stable intrinsic width instead of sizing itself from its viewport', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'popup.css'), 'utf8');
  const bodyRule = css.match(/body\s*\{([^}]*)\}/s)?.[1] || '';

  assert.match(bodyRule, /\bwidth:\s*380px\s*;/);
  assert.doesNotMatch(bodyRule, /\bwidth:\s*min\s*\(/);
});

test('options Reset stays in the normal flow after the last setting', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'options.html'), 'utf8');
  const footer = html.match(/footer\s*\{([^}]*)\}/s)[1];
  assert.doesNotMatch(footer,/position:\s*(sticky|fixed|absolute)/);
  assert.ok(html.indexOf('<footer>') > html.lastIndexOf('</label>'));
});
