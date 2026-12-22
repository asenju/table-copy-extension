importScripts('lib/settings.js');

// All long-lived state belongs to the document or chrome.storage. A worker
// awakened by a shortcut or menu click always checks the current receiver.
const EXPORT_KEYS = [
  'includeHeader', 'headerMode', 'duplicatePolicy', 'rowRange', 'rowStart', 'rowEnd',
  'includeHiddenRows',
  'excelCsv', 'csvDelimiter', 'includeLinks', 'safeText'
];

async function readOptions(keys) {
  const settings = TableCopySettings.normalize(await chrome.storage.local.get(keys));
  return Object.fromEntries(keys.map(key => [key, settings[key]]));
}

async function send(tabId, action, payload = {}) {
  const requestId = crypto.randomUUID();
  let timer;
  try {
    const reply = await Promise.race([
      chrome.tabs.sendMessage(tabId, { action, requestId, ...payload }, { frameId: 0 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('The page timed out. Open Table Copy to check its status.')),
          action === 'getStatus' ? 3000 : 20000);
      })
    ]);
    if (action === 'getStatus' && reply?.version !== 2) {
      throw Error('Reload the page to use the updated extension.');
    }
    if (!reply || reply.requestId !== requestId) throw Error('The page changed. Open Table Copy again.');
    if (!reply.success) throw Error(reply.error || 'Table Copy could not complete the action.');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureInjected(tabId) {
  try {
    return await send(tabId, 'getStatus');
  } catch (error) {
    // A timeout can mean the receiver is busy. Never reinject or replay a write in that case.
    if (!/Receiving end does not exist/i.test(error.message)) throw error;
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['lib/format.js', 'lib/util.js', 'content.js']
  });
  return send(tabId, 'getStatus');
}

function logError(error) {
  console.warn('[Table Copy]', error.message);
}

async function updateBadge(tabId, active, failure = '') {
  const text = failure ? '!' : active ? 'ON' : '';
  const writes = [
    chrome.action.setBadgeText({ tabId, text }),
    chrome.action.setTitle({ tabId, title: failure ? 'Table Copy: ' + failure : 'Table Copy' })
  ];
  if (text) writes.push(chrome.action.setBadgeBackgroundColor({ tabId, color: failure ? '#9E3B2B' : '#2563eb' }));
  await Promise.all(writes);
}

async function reportFailure(tabId, error) {
  logError(error);
  if (tabId != null) await updateBadge(tabId, false, TableCopySettings.plainError(error.message)).catch(logError);
}

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'toggle-table-select') return;
  let tabId;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    if (tabId == null) return;
    const { picking } = await ensureInjected(tabId);
    if (picking) await send(tabId, 'deactivate');
    else await send(tabId, 'activate', { pick: true, options: await readOptions(['duplicatePolicy', 'includeHiddenRows']) });
    await updateBadge(tabId, !picking);
  } catch (error) {
    await reportFailure(tabId, error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action !== 'pickingChanged' || sender.tab?.id == null) return;
  const { requestId } = message;
  updateBadge(sender.tab.id, message.picking).then(
    () => sendResponse({ success: true, requestId }),
    error => {
      logError(error);
      sendResponse({ success: false, requestId, code: 'BADGE_FAILED', error: error.message });
    }
  );
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') updateBadge(tabId, false).catch(logError);
});

const CONTEXT_FORMATS = [
  { id: 'tsv', label: 'TSV (Sheets/Excel)' },
  { id: 'csv', label: 'CSV' },
  { id: 'json', label: 'JSON' },
  { id: 'markdown', label: 'Markdown' }
];

function checkMenuError() {
  if (chrome.runtime.lastError) logError(chrome.runtime.lastError);
}

function buildContextMenus() {
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) return checkMenuError();
    chrome.contextMenus.create({
      id: 'tablecopy-root', title: 'Copy table here', contexts: ['all']
    }, checkMenuError);
    for (const format of CONTEXT_FORMATS) {
      chrome.contextMenus.create({
        id: 'tablecopy-' + format.id, parentId: 'tablecopy-root',
        title: format.label, contexts: ['all']
      }, checkMenuError);
    }
  });
}

chrome.runtime.onInstalled.addListener(buildContextMenus);
chrome.runtime.onStartup.addListener(buildContextMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const format = CONTEXT_FORMATS.find(item => info.menuItemId === 'tablecopy-' + item.id);
  if (!format || tab?.id == null) return;
  try {
    // The top document cannot identify which cell was clicked inside a frame.
    if (info.frameId) throw Error('Open the frame in a tab, then right-click the table again.');
    await ensureInjected(tab.id);
    const options = await readOptions(EXPORT_KEYS);
    const { picking } = await send(tab.id, 'copyTableHere', { format: format.id, options });
    await updateBadge(tab.id, picking);
  } catch (error) {
    await reportFailure(tab.id, error);
  }
});
