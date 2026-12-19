// Pure formatters shared by the content script and Node tests.
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mod;
  } else {
    root.__TableCopyFormat = mod;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  function projection(columns, width) {
    if (!Array.isArray(columns) ||
        (columns.length === width && columns.every((c, i) => c === i))) return null;
    return columns;
  }

  function projectColumns(table, columns) {
    const pick = projection(columns, table.data[0]?.length);
    if (!pick) return { data: table.data, links: table.links || null };
    return {
      data: table.data.map(row => pick.map(c => row[c] ?? '')),
      links: table.links ? table.links.map(row => pick.map(c => row[c] ?? null)) : null
    };
  }

  function names(width) {
    return Array.from({ length: width }, (_, i) => 'col_' + i);
  }

  // Only actual source rows can be promoted to a header or restored as data.
  // Generated headers (e.g. the field names of a card grid) are metadata.
  function layout(table, options) {
    const data = table.data;
    const width = data[0]?.length || 0;
    const synthetic = table.generatedHeader ? 1 : 0;
    let offset = table.hasHeader === false ? synthetic : 1;
    let header = offset ? data[0] : null;
    switch (options.headerMode) {
      case 'none':
        offset = synthetic;
        header = null;
        break;
      case 'first':
        offset = synthetic + 1;
        header = data[synthetic];
        break;
      case 'generated':
        header = data.length ? names(width) : null;
        break;
    }
    if (options.includeHeader === false) header = null;
    const first = options.rowRange ? Number(options.rowStart || 1) : 1;
    const last = options.rowRange ? Number(options.rowEnd || 0) : 0;
    if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(last) || (last && last < first)) {
      throw new Error('Choose a valid row range.');
    }
    return { header, offset, width, first, last, exact: options.duplicatePolicy === 'exact' };
  }

  // Compare full source records before slicing or projecting. Include the links
  // even for CSV so switching formats never changes the row coordinates.
  function duplicate(seen, row, links) {
    const key = JSON.stringify([row, links]);
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  }

  function* preview(table, options, limit) {
    const { header, offset, first, last, exact } = layout(table, options);
    const data = header && limit > 0 ? [header] : [];
    let totalRows = header ? 1 : 0;
    const rows = table.data;
    if (!exact) {
      const start = offset + first - 1;
      const end = last ? Math.min(rows.length, offset + last) : rows.length;
      totalRows += Math.max(0, end - start);
      for (let i = start; i < end && data.length < limit; i++) data.push(rows[i]);
    } else {
      const seen = new Set();
      let n = 0;
      let deadline = performance.now() + 12;
      const end = rows.length;
      for (let i = offset; i < end; i++) {
        if (i % 128 === 0 && performance.now() >= deadline) {
          yield;
          deadline = performance.now() + 12;
        }
        if (duplicate(seen, rows[i], table.links?.[i])) continue;
        if (++n < first) continue;
        if (data.length < limit) data.push(rows[i]);
        totalRows++;
        if (n === last) break;
      }
    }
    return { data, hasHeader: Boolean(header), totalRows };
  }

  // Reserve every column before assigning any URL keys. Remember the next
  // suffix so even thousands of identical headings require linear work.
  function jsonKeys(header) {
    const used = new Set();
    const next = new Map();
    function reserve(base) {
      let key = base;
      let n = next.get(base) || 2;
      while (used.has(key)) key = base + ' (' + n++ + ')';
      next.set(base, n);
      used.add(key);
      return key;
    }
    const keys = header.map((h, i) => reserve(String(h || '').trim() || 'col_' + i));
    const urls = keys.map(key => reserve(key + '_url'));
    return { keys, urls, nullPrototype: used.has('__proto__') };
  }

  // Stringify bounded batches so the native JSON encoder can handle escaping
  // and numeric key order without retaining a second, object-shaped table.
  function jsonWriter(header, pick, lines) {
    const { keys, urls, nullPrototype } = jsonKeys(header);
    const batch = [];
    const size = Math.max(1, Math.min(512, Math.floor(8192 / Math.max(1, keys.length))));
    function flush() {
      if (!batch.length) return;
      lines.push(JSON.stringify(batch, null, 2).slice(2, -2));
      batch.length = 0;
    }
    function write(row, links) {
      const record = nullPrototype ? Object.create(null) : {};
      for (let i = 0; i < keys.length; i++) {
        const c = pick ? pick[i] : i;
        record[keys[i]] = row[c] ?? '';
        if (links && links[c]) record[urls[i]] = links[c];
      }
      batch.push(record);
      if (batch.length >= size) flush();
    }
    return { write, flush };
  }

  function textWriter(format, pick, options, lines) {
    const csv = format === 'csv';
    const markdown = format === 'markdown';
    const semicolon = csv && options.excelCsv && options.csvDelimiter === ';';
    const delimiter = markdown ? ' | ' : csv ? (semicolon ? ';' : ',') : '\t';
    const quote = semicolon ? /[;"\n\r]/ : /[,"\n\r]/;
    const cells = [];
    return function write(row, links) {
      if (!markdown && !csv && !pick && !options.safeText) {
        lines.push(row.join('\t'));
        return;
      }
      const width = pick ? pick.length : row.length;
      if (cells.length !== width) cells.length = width;
      for (let i = 0; i < width; i++) {
        const c = pick ? pick[i] : i;
        let value = String(row[c] ?? '');
        if (markdown) {
          value = value.replace(/\r\n?|\n/g, ' ').replace(/[\\|]/g, '\\$&');
          if (links && links[c]) {
            // Keep table separators out of link destinations without encoding existing escapes.
            const url = links[c].replace(/[\s|<>\\]/g, encodeURIComponent).replace(/[()]/g, '\\$&');
            value = '[' + value.replace(/[[\]]/g, '\\$&') + '](' + url + ')';
          }
        } else {
          if (options.safeText && /^\s*[=+@-]/.test(value)) value = "'" + value;
          if (csv && quote.test(value)) value = '"' + value.replace(/"/g, '""') + '"';
        }
        cells[i] = value;
      }
      const line = cells.join(delimiter);
      lines.push(markdown ? '| ' + line + ' |' : line);
    };
  }

  // The synchronous legacy API and cooperative extension API share one pass.
  // Never slice the input matrices or project all the selected cells at once.
  function* render(table, columns, format, options) {
    const { header, offset, width, first, last, exact } = layout(table, options);
    const rows = table.data;
    const length = rows.length;
    const pick = projection(columns, width);
    const json = format === 'json';
    const markdown = format === 'markdown';
    const linkOutput = (json || markdown) && options.includeLinks !== false;
    const links = linkOutput || exact ? table.links : null;
    const lines = [];
    let write, jsonOutput;
    if (json) {
      const labels = header || names(width);
      const projected = pick ? pick.map(c => labels[c] ?? '') : labels;
      if (header && length === offset && !options.rowRange) return JSON.stringify([projected], null, 2);
      jsonOutput = jsonWriter(projected, pick, lines);
      write = jsonOutput.write;
    } else {
      write = textWriter(format, pick, options, lines);
      if (header) write(header);
      if (markdown && length) {
        // Markdown needs a structural header, even if titles are hidden.
        if (!header) write(options.includeHeader === false ? Array(width).fill('') : names(width));
        lines.push('| ' + Array(pick ? pick.length : width).fill('---').join(' | ') + ' |');
      }
    }

    const seen = exact ? new Set() : null;
    const start = exact ? offset : offset + first - 1;
    const end = !exact && last ? Math.min(length, offset + last) : length;
    let n = 0;
    let written = 0;
    let deadline = performance.now() + 12;
    for (let i = start; i < end; i++) {
      if (i % 128 === 0 && performance.now() >= deadline) {
        yield;
        deadline = performance.now() + 12;
      }
      const row = rows[i];
      const linkRow = links && links[i];
      if (exact && (duplicate(seen, row, linkRow) || ++n < first)) continue;
      write(row, linkOutput ? linkRow : null);
      written++;
      if (exact && n === last) break;
    }
    if (options.rowRange && !written) throw new Error('No data rows in the selected range.');
    if (json) {
      jsonOutput.flush();
      return lines.length ? '[\n' + lines.join(',\n') + '\n]' : '[]';
    }
    const prefix = format === 'csv' && options.excelCsv ? '\uFEFF' : '';
    return prefix + lines.join('\n');
  }

  async function runInSlices(job) {
    for (;;) {
      const step = job.next();
      if (step.done) return step.value;
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  function runSync(job) {
    let step;
    do { step = job.next(); } while (!step.done);
    return step.value;
  }

  function formatTable(table, columns, format, options = {}) {
    return runInSlices(render(table, columns, format, options));
  }

  function previewTableAsync(table, options = {}, limit = 5) {
    return runInSlices(preview(table, options, limit));
  }

  function previewTable(table, options = {}, limit = 5) {
    return runSync(preview(table, options, limit));
  }

  function formatData(data, links, format, options = {}) {
    return runSync(render({ data, links, hasHeader: options.hasHeader, generatedHeader: options.generatedHeader },
      null, format, options));
  }

  const formatTSV = (data, options) => formatData(data, null, 'tsv', options);
  const formatCSV = (data, options) => formatData(data, null, 'csv', options);
  const formatJSON = (data, links, options) => formatData(data, links, 'json', options);
  const formatMarkdown = (data, links, options) => formatData(data, links, 'markdown', options);

  return { projectColumns, formatTSV, formatCSV, formatJSON, formatMarkdown, formatData,
    formatTable, previewTable, previewTableAsync };
});
