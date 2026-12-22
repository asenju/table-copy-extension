// Shared by the popup and options page. Captured rows never go into storage.
(function (root, factory) {
  const settings = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = settings;
  else root.TableCopySettings = settings;
})(globalThis, function () {
  const defaults = Object.freeze({
    scrollOnSelect: false, paginationMax: 50, preferredFormat: 'tsv',
    rememberColumns: false, searchTables: true, includeHeader: true,
    excelCsv: false, csvDelimiter: ',', shortcuts: true, captureProgress: true,
    headerMode: 'detected', duplicatePolicy: 'current', rowRange: false,
    rowStart: 1, rowEnd: 0, includeHiddenRows: false, includeLinks: true, safeText: false, widePreview: true,
    customFilename: false, filenameTemplate: '{table}-{site}-{date}'
  });
  const choices = {
    preferredFormat: ['tsv', 'csv', 'json', 'markdown'],
    headerMode: ['detected', 'first', 'none', 'generated'],
    duplicatePolicy: ['current', 'all', 'exact'],
    csvDelimiter: [',', ';']
  };

  function normalize(values = {}) {
    const result = { ...defaults };
    for (const [key, fallback] of Object.entries(defaults)) {
      const value = values[key];
      if (typeof value !== typeof fallback) continue;
      if (choices[key] && !choices[key].includes(value)) continue;
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) continue;
        const max = key === 'paginationMax' ? 200 : Number.MAX_SAFE_INTEGER;
        result[key] = Math.min(max, Math.max(key === 'rowEnd' ? 0 : 1, Math.trunc(value)));
      } else if (key === 'filenameTemplate') {
        result[key] = value.trim().slice(0, 120) || fallback;
      } else result[key] = value;
    }
    return result;
  }

  function changedSettings(changes) {
    const patch = {};
    for (const key of Object.keys(defaults)) {
      if (changes[key]) patch[key] = changes[key].newValue;
    }
    return patch;
  }

  function filename(label, site, format, options, date = new Date()) {
    const ext = format === 'markdown' ? 'md' : format;
    let name;
    if (options.customFilename) {
      const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map(n => String(n).padStart(2, '0')).join('-');
      const parts = { table: label || 'table', site, date: day };
      name = options.filenameTemplate.replace(/\{(table|site|date)\}/g, (_, part) => parts[part])
        .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/^[.\s-]+|[.\s-]+$/g, '');
      name = Array.from(name).slice(0, 120).join('');
    } else {
      name = (label || '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase();
    }
    return (name || 'table') + '.' + ext;
  }

  async function signature(origin, table, sourceHeaders) {
    const identity = [origin, table.type, table.label, table.cols, sourceHeaders];
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(identity)));
    return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  }

  function presetFor(presets, id, width) {
    const picks = Array.isArray(presets) && presets.find(entry => entry?.id === id)?.picks;
    return Array.isArray(picks) && picks.every(i => Number.isInteger(i) && i >= 0 && i < width)
      ? picks : null;
  }

  // The browser arbitrates this lock across extension windows, including different tabs.
  async function savePreset(storage, locks, id, picks) {
    if (!locks?.request) throw Error('Browser storage locking is unavailable.');
    return locks.request('table-copy-column-presets', async () => {
      const { rememberColumns, columnPresets } = await storage.get(['rememberColumns', 'columnPresets']);
      if (rememberColumns !== true) return;
      const entries = Array.isArray(columnPresets) ? columnPresets.filter(item => item?.id !== id) : [];
      if (picks !== null) entries.unshift({ id, picks });
      // Most recent first. Bound both the count and the serialized size for very wide tables.
      const kept = [];
      let bytes = 2;
      for (const entry of entries.slice(0, 64)) {
        bytes += new TextEncoder().encode(JSON.stringify(entry)).length + 1;
        if (bytes > 64 * 1024) {
          if (!kept.length) throw Error('Too many columns to remember.');
          break;
        }
        kept.push(entry);
      }
      await storage.set({ columnPresets: kept });
    });
  }

  // Chrome's own errors name URLs and manifest keys. Say what to do instead.
  function plainError(message) {
    if (!/cannot access|cannot be scripted/i.test(message)) return message;
    return /file:\/\//i.test(message)
      ? 'To copy tables from files on this computer, turn on “Allow access to file URLs” for Table Copy at chrome://extensions.'
      : 'Chrome doesn’t let extensions read this page. Open a regular website and try again.';
  }

  return { defaults, normalize, changedSettings, filename, signature, presetFor, savePreset, plainError };
});
