'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const tabId = 12;
const toggle = 'toggle-table-select';

function startWorker({ active = false, stored = {}, missing = false, badBadge = false, badMenu = false,
  rejectSettings = false, mustPick = false, badInject = '', unresponsive = '', badCommand = '', version = 2 } = {}) {
  const listeners = {};
  const event = name => ({ addListener: listener => { listeners[name] = listener; } });
  const calls = { injected: [], messages: [], titles: [], badges: [], menus: [], logged: [] };
  const chrome = {
    commands: { onCommand: event('command') },
    runtime: { onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed') },
    action: {
      setBadgeText: async details => {
        if (badBadge) throw Error('Badge rejected');
        calls.badges.push(details);
      },
      setBadgeBackgroundColor: async () => {},
      setTitle: async details => calls.titles.push(details)
    },
    contextMenus: {
      onClicked: event('click'),
      removeAll: callback => callback(),
      create: (details, callback) => {
        calls.menus.push(details);
        if (badMenu) chrome.runtime.lastError = { message: 'Menu creation rejected' };
        callback?.();
        delete chrome.runtime.lastError;
      }
    },
    tabs: {
      onUpdated: event('update'),
      query: async () => [{ id: tabId }],
      sendMessage: async (id, message) => {
        assert.equal(id, tabId);
        calls.messages.push(message);
        if (missing) throw Error('Could not establish connection. Receiving end does not exist.');
        const { action, requestId } = message;
        if (action === unresponsive) return new Promise(() => {});
        if (action === badCommand) return { success: false, requestId, error: 'Detection failed' };
        if (action === 'getStatus') return { active, picking: active, success: true, version, requestId };
        if (action === 'copyTableHere') return { success: true, requestId, picking: mustPick };
        return { success: true, requestId };
      }
    },
    scripting: { executeScript: async details => {
      if (badInject) throw Error(badInject);
      calls.injected.push(details); missing = false;
    } },
    storage: { local: { get: async keys => {
      if (rejectSettings) throw Error('Storage unavailable');
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]]));
    } } }
  };
  const context = vm.createContext({
    chrome, crypto: globalThis.crypto,
    importScripts: name => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), context),
    console: Object.fromEntries(['info', 'log', 'error', 'warn'].map(key =>
      [key, (...args) => calls.logged.push(args.join(' '))])),
    // Deliver simulated request deadlines without waiting for real timeouts.
    setTimeout: fn => setTimeout(fn, 1), clearTimeout
  });
  vm.runInContext(source, context);
  const click = () => listeners.click({ menuItemId: 'tablecopy-csv' }, { id: tabId });
  return { listeners, calls, click };
}

test('Alt+T reuses the live receiver after a worker restart and reads settings on each activation', async () => {
  const stored = { duplicatePolicy: 'all', columnPresets: ['private'] };
  for (const active of [false, true]) {
    const { listeners, calls } = startWorker({ stored, active });
    await listeners.command(toggle);
    assert.equal(calls.injected.length, 0);
    assert.deepEqual(calls.messages.map(item => item.action), ['getStatus', active ? 'deactivate' : 'activate']);
    if (!active) assert.equal(calls.messages.at(-1).pick, true);
    if (!active) assert.deepEqual({ ...calls.messages.at(-1).options },
      { duplicatePolicy: 'all', includeHiddenRows: false });
    assert.equal(calls.badges.at(-1).text, active ? '' : 'ON');
  }
});

test('cold context command checks injection, forwards only export preferences and sends copy once', async () => {
  const { calls, click } = startWorker({ missing: true,
    stored: { excelCsv: true, csvDelimiter: ';', rowRange: true, rowStart: 2, rowEnd: 7,
      includeHeader: false, includeLinks: false, safeText: true, headerMode: 'generated',
      duplicatePolicy: 'exact', columnPresets: ['private'], preferredFormat: 'tsv' } });
  await click();
  assert.equal(calls.injected.length, 1);
  assert.deepEqual([...calls.injected[0].files], ['lib/format.js', 'lib/util.js', 'content.js']);
  assert.deepEqual(calls.messages.map(item => item.action), ['getStatus', 'getStatus', 'copyTableHere']);
  const copy = calls.messages.at(-1);
  assert.equal(copy.format, 'csv');
  assert.ok(copy.requestId);
  assert.deepEqual({ ...copy.options }, {
    excelCsv: true, csvDelimiter: ';', rowRange: true, rowStart: 2, rowEnd: 7,
    includeHeader: false, includeLinks: false, safeText: true, headerMode: 'generated', duplicatePolicy: 'exact',
    includeHiddenRows: false
  });
});

test('a timeout leaves a visible error and does not retry a possibly successful write', async () => {
  const { calls, click } = startWorker({ unresponsive: 'copyTableHere' });
  await click();
  assert.equal(calls.messages.filter(item => item.action === 'copyTableHere').length, 1);
  assert.equal(calls.badges.at(-1)?.text, '!');
  assert.match(calls.titles.at(-1)?.title, /timed out/i);
});

test('an unresponsive or incompatible receiver never triggers a second listener or an unverified command', async () => {
  for (const options of [{ unresponsive: 'getStatus' }, { version: 1 }]) {
    const { listeners, calls } = startWorker(options);
    await listeners.command(toggle);
    assert.equal(calls.injected.length, 0);
    assert.deepEqual(calls.messages.map(item => item.action), ['getStatus']);
    assert.equal(calls.badges.at(-1)?.text, '!');
  }
});

test('activation failure and storage rejection never light the ON badge or copy with different options', async () => {
  const hotkey = startWorker({ badCommand: 'activate' });
  await hotkey.listeners.command(toggle);
  assert.equal(hotkey.calls.badges.at(-1)?.text, '!');
  assert.match(hotkey.calls.titles.at(-1)?.title, /Detection failed/);
  const menu = startWorker({ rejectSettings: true });
  await menu.click();
  assert.equal(menu.calls.messages.some(item => item.action === 'copyTableHere'), false);
  assert.equal(menu.calls.badges.at(-1)?.text, '!');
});

test('the worker replies once after the asynchronous badge update, including failed writes', async () => {
  for (const badBadge of [false, true]) {
    const { listeners } = startWorker({ badBadge });
    const replies = [];
    assert.equal(listeners.message({ action: 'pickingChanged', picking: true, requestId: 'one' },
      { tab: { id: tabId } }, reply => replies.push(reply)), true);
    await new Promise(setImmediate);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].success, !badBadge);
    assert.equal(replies[0].requestId, 'one');
    if (badBadge) assert.match(replies[0].error, /Badge rejected/);
    assert.notEqual(listeners.message({ action: 'accumulatedRows' }, {}, () => assert.fail()), true);
  }
});

test('install and startup restore all five menus and observe Chrome callback errors', async () => {
  const { listeners, calls } = startWorker({ badMenu: true });
  for (const name of ['installed', 'startup']) {
    await listeners[name]();
    assert.equal(calls.menus.length, 5);
    assert.ok(calls.logged.some(text => text.includes('Menu creation rejected')));
    calls.menus.length = 0;
  }
});

test('the ON badge follows picking, and a blocked page explains itself without naming manifest keys', async () => {
  for (const picking of [true, false]) {
    const { listeners, calls } = startWorker();
    listeners.message({ action: 'pickingChanged', picking }, { tab: { id: tabId } }, () => {});
    await new Promise(setImmediate);
    assert.equal(calls.badges.at(-1).text, picking ? 'ON' : '');
    const menu = startWorker({ mustPick: picking });
    await menu.click();
    assert.equal(menu.calls.badges.at(-1).text, picking ? 'ON' : '');
  }
  const blocked = startWorker({ missing: true, badInject: 'Cannot access contents of url "https://x.test/". Extension manifest must request permission to access this host.' });
  await blocked.listeners.command(toggle);
  assert.match(blocked.calls.titles.at(-1).title, /doesn’t let extensions read this page/);
  assert.doesNotMatch(blocked.calls.titles.at(-1).title, /manifest/);
});
