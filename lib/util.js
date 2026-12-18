// Pure 2-D array utilities used by the detectors and accumulators.
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mod;
  } else {
    root.__TableCopyUtil = mod;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  function normalizeData(data) {
    if (data.length === 0) return data;
    const maxCols = Math.max(...data.map(row => row.length));
    return data.map(row => {
      const out = row.slice();
      while (out.length < maxCols) out.push('');
      return out;
    });
  }

  function padMatrix(matrix, fill, width) {
    return matrix.map(row => {
      const out = row.slice();
      while (out.length < width) out.push(fill);
      return out;
    });
  }

  function mode(arr) {
    const freq = {};
    let maxCount = 0;
    let maxVal = 0;
    for (const val of arr) {
      freq[val] = (freq[val] || 0) + 1;
      if (freq[val] > maxCount) {
        maxCount = freq[val];
        maxVal = val;
      }
    }
    return maxVal;
  }

  // Pick the first 2-3 columns with consistent non-empty values, suitable
  // as a composite dedup key. Falls back to [0] if nothing qualifies.
  function pickKeyColumns(data) {
    if (data.length < 2) return [0];
    const numCols = data[0].length;
    const candidates = [];
    const sampleEnd = Math.min(data.length, 10);

    for (let c = 0; c < numCols && candidates.length < 3; c++) {
      let nonEmpty = 0;
      for (let r = 1; r < sampleEnd; r++) {
        if (data[r][c] && data[r][c].trim()) nonEmpty++;
      }
      if (nonEmpty >= Math.floor((sampleEnd - 1) / 2)) {
        candidates.push(c);
      }
    }
    return candidates.length > 0 ? candidates : [0];
  }

  function makeRowKey(row, keyColumns) {
    return keyColumns.map(c => (row[c] || '').toString().trim().toLowerCase()).join('||');
  }

  // Captures are document-local. Never silently evict records that have not
  // been exported. Limits cover both payloads and retained identity strings.
  function createCapture(hasHeader, policy = 'current', limits = {}) {
    return { data: [], links: [], ids: [], positions: [], index: new Map(), hasHeader, policy,
      maxRows: limits.rows ?? 50000, maxBytes: limits.bytes ?? 16 * 1024 * 1024,
      bytes: 0, full: false };
  }

  function captureKey(policy, payload, id, page, occurrences) {
    const key = id != null && id !== '' && policy !== 'exact' ? 'id:' + id : payload;
    if (policy !== 'all') return key;
    // A second scan isn't a new occurrence. Preserve identical siblings and
    // independent occurrences on separate pages.
    const n = occurrences.get(key) || 0;
    occurrences.set(key, n + 1);
    return JSON.stringify([page,key,n]);
  }

  function setCapturePolicy(acc, policy) {
    if (!policy || policy === acc.policy) return;
    const occurrences = new Map();
    acc.policy = policy;
    acc.index.clear();
    acc.bytes = 0;
    for (let i = 0; i < acc.data.length; i++) {
      const payload = JSON.stringify([acc.data[i],acc.links[i]]);
      const key = captureKey(policy,payload,acc.ids[i],'',occurrences);
      const cost = 2 * (payload.length + key.length);
      acc.bytes += cost;
      // Never discard collected rows when the user switches policies.
      if (i || !acc.hasHeader) acc.index.set(key,{index:i,cost});
    }
    if (acc.bytes > acc.maxBytes) acc.full = true;
  }

  // The accumulator's indices stay stable for deduplication. Give each new
  // run a separate sort position using its neighbours in the rendered window.
  function placeRows(acc, indices, windowStart) {
    const {positions} = acc;
    for (let i = 0; i < indices.length;) {
      if (positions[indices[i]] != null) { i++; continue; }
      const start = i;
      while (i < indices.length && positions[indices[i]] == null) i++;
      let before = positions[indices[start-1]], after = positions[indices[i]];
      const count = i - start;
      // A return trip can overlap just one side of an interior gap. Bound
      // the new run by the nearest saved row outside this window, too.
      if (before == null && after > acc.minOrdinal) {
        before = after - count - 1;
        for (const pos of positions) if (pos < after && pos > before) before = pos;
      } else if (after == null && before < acc.nextOrdinal - 1) {
        after = before + count + 1;
        for (const pos of positions) if (pos > before && pos < after) after = pos;
      }
      const step = before != null && after != null ? (after-before)/(count+1) : 1;
      const first = before != null ? before + step : after != null ? after - count :
        windowStart ?? acc.nextOrdinal ?? 0;
      for (let j = start; j < i; j++) {
        const index = indices[j];
        const ordinal = first + (j-start)*step;
        positions[index] = ordinal;
        acc.minOrdinal = Math.min(acc.minOrdinal ?? ordinal, ordinal);
        acc.nextOrdinal = Math.max(acc.nextOrdinal ?? ordinal+1, ordinal+1);
      }
    }
  }

  function mergeWindow(acc, fresh, page = '', occurrences = new Map()) {
    if (acc.full) return 0;
    let added = 0;
    const indices = new Set();
    const preserveInitial = page && !acc.data.length && acc.policy === 'current';
    for (let i = 0; i < fresh.data.length; i++) {
      const header = i === 0 && acc.hasHeader;
      if (header && acc.data.length) continue;
      const row = fresh.data[i];
      const links = fresh.links?.[i] || Array(row.length).fill(null);
      const payload = JSON.stringify([row, links]);
      const id = fresh.ids?.[i];
      const key = captureKey(acc.policy, payload, id, page, occurrences);
      const old = header || preserveInitial ? undefined : acc.index.get(key);
      const cost = 2 * (payload.length + key.length);
      const delta = cost - (old?.cost || 0);
      if ((old == null && acc.data.length - Number(acc.hasHeader) >= acc.maxRows) || acc.bytes + delta > acc.maxBytes) {
        acc.full = true;
        break;
      }
      acc.bytes += delta;
      const index = old?.index ?? acc.data.length;
      acc.data[index] = row;
      acc.links[index] = links;
      acc.ids[index] = id;
      const pos = fresh.positions?.[i];
      if (Number.isSafeInteger(pos) && pos >= 0) {
        acc.positions[index] = pos;
        acc.first = Math.min(acc.first ?? pos, pos);
        acc.last = Math.max(acc.last ?? pos, pos);
        acc.covered ||= new Set();
        acc.covered.add(pos);
      }
      if (!header) {
        // Repeated records on a separate page are not scroll neighbours.
        if (!page || fresh.positions || !old) indices.add(index);
        acc.index.set(key, {index, cost});
        if (old == null) added++;
      }
    }
    if (added) placeRows(acc, [...indices], fresh.windowStart);
    return added;
  }

  function paginationRoute(href) {
    const url = new URL(href);
    for (const name of [...url.searchParams.keys()]) {
      if (/^(?:page|p|offset|cursor|start|pageToken|after|before)$/i.test(name)) url.searchParams.delete(name);
    }
    url.pathname = url.pathname.replace(/\/page\/\d+\/?$/i, '');
    if (/^#(?:page[=/:-]?|p=)\d+$/i.test(url.hash)) url.hash = '';
    return url.href;
  }

  function pageGaps(pages) {
    const gaps = [];
    for (let i = 1; i < pages.length; i++) {
      if (pages[i-1].page == null || pages[i].page == null) continue;
      // Compact exceptionally large jumps instead of materializing millions of integers.
      if (pages[i].page - pages[i-1].page > 1001) {
        gaps.push((pages[i-1].page+1) + '–' + (pages[i].page-1));
        continue;
      }
      for (let j = pages[i - 1].page + 1; j < pages[i].page; j++) {
        gaps.push(j);
      }
    }
    return gaps;
  }

  function isXTwitterHostname(hostname) {
    const normalized = (hostname || '').toLowerCase();
    return normalized === 'x.com' ||
      normalized.endsWith('.x.com') ||
      normalized === 'twitter.com' ||
      normalized.endsWith('.twitter.com');
  }

  function parseXUserNameText(text) {
    const clean = (text || '').replace(/\s+/g, ' ').trim();
    const match = clean.match(/@[A-Za-z0-9_]{1,20}/);
    if (!match) return { author: clean, handle: '' };

    const author = clean
      .slice(0, match.index)
      .replace(/\bVerified\b/gi, '')
      .replace(/[\u00b7\u2022]+$/g, '')
      .trim();

    return { author, handle: match[0] };
  }

  function shouldSkipXGenericRegion(hostname, ancestors) {
    if (!isXTwitterHostname(hostname)) return false;

    return (ancestors || []).some(ancestor => {
      const tag = (ancestor && ancestor.tagName ? ancestor.tagName : '').toUpperCase();
      const role = (ancestor && ancestor.role ? ancestor.role : '').toLowerCase();
      return tag === 'ASIDE' ||
        tag === 'FOOTER' ||
        role === 'complementary' ||
        role === 'contentinfo';
    });
  }

  function isYouTubeHostname(hostname) {
    const normalized = (hostname || '').toLowerCase();
    return normalized === 'youtube.com' ||
      normalized.endsWith('.youtube.com');
  }

  function isYouTubePlaylistPath(hostname, pathname, search) {
    if (!isYouTubeHostname(hostname)) return false;
    if ((pathname || '') !== '/playlist') return false;

    try {
      const params = new URLSearchParams((search || '').replace(/^\?/, ''));
      return !!params.get('list');
    } catch (e) {
      return /(?:^|[?&])list=/.test(search || '');
    }
  }

  function isSpotifyRecentsPath(hostname, pathname) {
    const normalizedHost = (hostname || '').toLowerCase();
    const normalizedPath = (pathname || '').replace(/\/+$/, '') || '/';
    return normalizedHost === 'open.spotify.com' && normalizedPath === '/recents';
  }

  function isSpotifyRecentsDateLabel(text) {
    const clean = (text || '').replace(/\s+/g, ' ').trim();
    if (clean === 'Today' || clean === 'Yesterday') return true;
    return /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(,\s+\d{4})?$/.test(clean);
  }

  function getSpotifyEntityType(href) {
    const clean = (href || '').split(/[?#]/, 1)[0].replace(/\/+$/, '');
    const match = clean.match(/\/(episode|track|album|playlist|artist|show|collection)(?:\/|$)/i);
    if (!match) return '';

    const types = {
      episode: 'Episode',
      track: 'Track',
      album: 'Album',
      playlist: 'Playlist',
      artist: 'Artist',
      show: 'Show',
      collection: 'Collection'
    };
    return types[match[1].toLowerCase()] || '';
  }

  function pickSpotifyPrimaryEntity(candidates) {
    const groups = new Map();
    const priorities = {
      Episode: 60,
      Track: 60,
      Album: 50,
      Playlist: 50,
      Collection: 50,
      Artist: 10,
      Show: 10
    };

    for (const candidate of candidates || []) {
      const url = (candidate && candidate.url || '').trim();
      const type = getSpotifyEntityType(url);
      if (!url || !type) continue;

      if (!groups.has(url)) groups.set(url, { url, type, titles: [], count: 0 });
      const group = groups.get(url);
      group.count++;
      const title = (candidate.title || '').replace(/\s+/g, ' ').trim();
      if (title) group.titles.push(title);
    }

    const ranked = Array.from(groups.values()).sort((a, b) => {
      const aScore = (priorities[a.type] || 0) + Math.min(a.count, 3);
      const bScore = (priorities[b.type] || 0) + Math.min(b.count, 3);
      return bScore - aScore;
    });
    if (ranked.length === 0) return null;

    const selected = ranked[0];
    const title = selected.titles.sort((a, b) => b.length - a.length)[0] || '';
    return { url: selected.url, title, type: selected.type };
  }

  function isSpotifyControlText(text) {
    return /^(collapsed|expanded)\b/i.test(text) ||
      /^(more options for|play|pause|save|remove from)\b/i.test(text) ||
      text === 'E';
  }

  function isSpotifyDetailText(text) {
    return /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(day)?$/i.test(text) ||
      /\b(finished|left|added|played|ago)\b/i.test(text) ||
      /\b\d+\s*(?:hr|min|sec|hour|minute|second)s?\b/i.test(text);
  }

  function normalizeSpotifyType(text) {
    const types = {
      episode: 'Episode',
      song: 'Track',
      track: 'Track',
      album: 'Album',
      playlist: 'Playlist',
      artist: 'Artist',
      podcast: 'Show',
      show: 'Show',
      collection: 'Collection'
    };
    return types[(text || '').toLowerCase()] || '';
  }

  function buildSpotifyRecentsRow(item) {
    const date = (item && item.date || '').replace(/\s+/g, ' ').trim();
    const title = (item && item.title || '')
      .replace(/^(collapsed|expanded)\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const url = (item && item.url || '').trim();
    const fallbackType = normalizeSpotifyType(item && item.type) || getSpotifyEntityType(url);
    const parts = [];
    const seen = new Set();

    for (const segment of (item && item.segments || [])) {
      const clean = (segment || '').replace(/\s+/g, ' ').trim();
      if (!clean || isSpotifyControlText(clean)) continue;

      for (const part of clean.split(/\s*[\u00b7\u2022]\s*/)) {
        const value = part.trim();
        const key = value.toLowerCase();
        if (!value || key === title.toLowerCase() || isSpotifyControlText(value) || seen.has(key)) continue;
        seen.add(key);
        parts.push(value);
      }
    }

    const typeIndex = parts.findIndex(part => normalizeSpotifyType(part));
    const type = typeIndex >= 0 ? normalizeSpotifyType(parts[typeIndex]) : fallbackType;
    const beforeType = typeIndex >= 0 ? parts.slice(0, typeIndex) : parts.slice();
    const afterType = typeIndex >= 0 ? parts.slice(typeIndex + 1) : [];
    const subtitleParts = beforeType.filter(part => !isSpotifyDetailText(part));
    const subtitle = type === 'Collection' ? '' : (subtitleParts.shift() || '');
    const details = [
      ...beforeType.filter(part => part !== subtitle),
      ...afterType
    ].join(' \u2022 ');

    return [date, title, subtitle, type, details, url];
  }

  function isLinkedInConnectionsPath(hostname, pathname) {
    const normalizedHost = (hostname || '').toLowerCase().replace(/^www\./, '');
    const normalizedPath = (pathname || '').split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
    return normalizedHost === 'linkedin.com' &&
      normalizedPath === '/mynetwork/invite-connect/connections';
  }

  function buildLinkedInConnectionRow(item) {
    const name = (item && item.name || '').replace(/\s+/g, ' ').trim();
    const profileUrl = (item && item.profileUrl || '').trim();
    const segments = (item && item.segments || [])
      .map(segment => (segment || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const connectedIndex = segments.findIndex(segment => /^Connected on\s+/i.test(segment));
    const connectedOn = connectedIndex >= 0
      ? segments[connectedIndex].replace(/^Connected on\s+/i, '').trim()
      : '';
    const nameIndex = segments.findIndex(segment => segment.toLowerCase() === name.toLowerCase());
    const headlineStart = nameIndex >= 0 ? nameIndex + 1 : 0;
    const headlineEnd = connectedIndex >= 0 ? connectedIndex : segments.length;
    const headline = segments.slice(headlineStart, headlineEnd)
      .filter(segment => segment.toLowerCase() !== name.toLowerCase())
      .filter(segment => !/^(Message|More actions|More|Connect|Follow|Pending)$/i.test(segment))
      .join(' ');

    return [name, headline, connectedOn, profileUrl];
  }

  function isGleangoAttendeesPath(hostname, pathname) {
    const normalizedHost = (hostname || '').toLowerCase();
    const normalizedPath = (pathname || '').split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
    return normalizedHost === 'events.gleango.com' &&
      /^\/hub\/events\/[^/]+\/attendees$/.test(normalizedPath);
  }

  function buildGleangoAttendeeRow(item) {
    const name = (item && item.name || '').replace(/\s+/g, ' ').trim();
    const segments = (item && item.segments || [])
      .map(segment => (segment || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const nameIndex = segments.findIndex(segment =>
      segment.toLowerCase() === name.toLowerCase()
    );
    const details = segments.slice(nameIndex >= 0 ? nameIndex + 1 : 0)
      .find(segment =>
        segment.toLowerCase() !== name.toLowerCase() &&
        !/^(Connect|Message|More actions|More)$/i.test(segment)
      ) || '';

    return [name, details];
  }

  return {
    createCapture, setCapturePolicy, mergeWindow, paginationRoute, pageGaps,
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
    buildSpotifyRecentsRow,
    isLinkedInConnectionsPath,
    buildLinkedInConnectionRow,
    isGleangoAttendeesPath,
    buildGleangoAttendeeRow
  };
});
