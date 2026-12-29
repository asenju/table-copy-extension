'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');
const util = require('../lib/util');
const format = require('../lib/format');

// Exercise the injected listener unchanged, using a small controlled HTML table,
// mutation delivery and an accelerated five-second timeout. No browser required.
function fixture({partial = false, route = 'https://example.com/orders'} = {}) {
  const listeners = [], events = [], observed = new Set(), handlers = {};
  const page = {location: new URL(route), reads: 0, layoutReads: 0, tables: [], clicks: 0};
  const element = tag => ({
    tagName: tag.toUpperCase(), localName: tag, nodeType: 1, isConnected: true,
    children: [], childNodes: [], classList: {add(){}, remove(){}, [Symbol.iterator]: function*(){}},
    style: {setProperty(){},removeProperty(){}}, setAttribute(){}, getAttribute(){return null;},
    querySelectorAll(){return [];}, querySelector(){return null;}, closest(){return null;},
    getBoundingClientRect: () => ({width:100,height:50,top:60}), select(){}, remove(){}, contains(node){return node===this;},
    addEventListener(){}, removeEventListener(){},
    get childElementCount(){return this.children.length;},
    appendChild(child){this.children.push(child);}, removeChild(){},
  });
  const body = element('body');
  const next = element('button');
  next.textContent = 'Next';
  next.click = () => { page.clicks++; page.advance?.(next); };
  const section = element('section');
  section.parentElement = body;
  section.querySelectorAll = selector => selector.includes('button') ? (page.advance ? [next] : []) :
    selector.includes('table') ? page.tables : [];
  section.querySelector = s => s.includes('aria-current') && page.number ? {textContent:String(page.number)} : null;
  page.table = (id, values, header = true) => {
    const table = element('table');
    table.id = id;
    table.parentElement = section;
    table.getAttribute = name => name === 'id' ? id : null;
    table.rows = values.map((values, i) => {
      const row = element('tr');
      row.cells = row.children = values.map(value => {
        const cell = element(!i && header ? 'th' : 'td');
        Object.defineProperties(cell, {
          textContent: {get(){page.reads++; return value;}, set(text){value=text;}},
          innerText: {get(){page.layoutReads++; page.reads++; return value;}}
        });
        cell.colSpan = cell.rowSpan = 1;
        return cell;
      });
      row.querySelectorAll = s => s==='th' && (!header || i) ? [] : row.cells;
      row.querySelector = s => s==='th' && header && !i ? row.cells[0] : null;
      return row;
    });
    table.querySelector = s => s==='thead' && header ? {} : s==='tr' ? table.rows[0] : null;
    table.querySelectorAll = s => s==='tr' ? table.rows : [];
    return table;
  };
  page.tables = [page.table('a',[['Name','City'],['A','Boston']]), page.table('b',[['Name','City'],['B','Paris']])];
  const document = {
    head: element('head'), body, createElement: element, getElementById(){return null;},
    addEventListener(name, cb){handlers[name] = cb;}, removeEventListener(name){delete handlers[name];},
    querySelectorAll(s){
      if (page.broken) throw new Error('broken detector');
      return s==='table' ? page.tables : [];
    },
    querySelector(){return null;}, execCommand(){return false;}
  };
  class Observer {
    constructor(cb){this.cb = cb;}
    observe(target){this.target = target; observed.add(this);}
    disconnect(){observed.delete(this);}
    takeRecords(){return [];}
  }
  page.mutate = target => {
    for (const o of [...observed]) o.cb([{type:'childList', target, addedNodes:[],removedNodes:[]}]);
  };
  page.replace = (values, header = true, id = 'a') => {
    page.tables[0].isConnected = false;
    page.tables[0] = page.table(id, values, header);
    page.mutate(section);
  };
  const context = {
    console, performance, URL, AbortController, MutationObserver:Observer, crypto,
    setTimeout(fn,ms){const timer = setTimeout(fn, ms>=5000 ? 90 : ms>=1000 ? 1 : Math.min(ms,5)); return timer;},
    clearTimeout, requestAnimationFrame: cb => setTimeout(cb,1), cancelAnimationFrame:clearTimeout,
    navigator:{platform:'MacIntel',clipboard:{writeText:async()=>{throw new Error('blocked');}}}, getSelection:()=>null,
    Node:{ELEMENT_NODE:1}, document, location:page.location, getComputedStyle:()=>({opacity:1}),
    addEventListener(){}, removeEventListener(){},
    chrome:{runtime:{getURL: x=>x, onMessage:{addListener: l=>listeners.push(l)},onConnect:{addListener: l=>{page.connect = l;}},sendMessage:async e=>events.push(e)}}
  };
  context.window = context;
  vm.createContext(context);
  page.inject = () => vm.runInContext(source, context);
  if (partial) { try {page.inject();} catch {} }
  context.__TableCopyUtil = util;
  context.__TableCopyFormat = format;
  page.inject();
  page.listeners = listeners;
  page.send = (action, args = {}) => new Promise((resolve,reject) => {
    if (!listeners[0]) return reject(new Error('listener missing'));
    listeners[0]({action,...args}, {}, resolve);
  });
  page.rightClick = () => handlers.contextmenu({target:page.tables[0]});
  page.click = target => { let blocked = false; handlers.click?.({target,preventDefault(){blocked=true;},stopPropagation(){}}); return blocked; };
  page.move = target => handlers.mousemove?.({target,clientX:0,clientY:0});
  page.press = key => handlers.keydown?.({key,preventDefault(){},stopPropagation(){}});
  return Object.assign(page,{events,context,section,element});
}

test('partial injection recovers and a complete reinjection leaves one ready listener', async () => {
  const f = fixture({partial:true});
  f.inject();
  assert.equal(f.listeners.length, 1);
  assert.equal((await f.send('getStatus')).version, 2);
});

test('metadata reads no cell text and previews read only demanded rows', async () => {
  const f = fixture();
  f.tables = [f.table('a', Array.from({length:100},(_,i)=>[String(i),'a']))];
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables[0].rows, 100);
  assert.equal(f.reads, 0);
  const p = await f.send('getPreview',{index:0,limit:5});
  assert.equal(p.data.length, 5);
  assert.equal(p.totalRows, 100);
  assert.ok(f.reads<=14);
});

test('idle extraction of the largest HTML table shares bounded slices with both export requests', async () => {
  const f = fixture();
  const row = Array.from({length:2000}, (_,i) => String(i));
  f.tables[1] = f.table('wide', [row,row,row], false);
  let idle, resume;
  const slices = [];
  f.context.requestIdleCallback = fn => { idle = fn; };
  f.context.performance = {now: () => f.reads / 100};
  f.context.scheduler = {yield() {
    slices.push(f.reads);
    return slices.length === 1 ? new Promise(resolve => { resume = resolve; }) : Promise.resolve();
  }};
  const {tables} = await f.send('getDetectedTables');
  assert.equal(f.reads,0);
  idle();
  await new Promise(setImmediate);
  assert.ok(f.reads > 0 && f.reads <= 1600, 'yield even within a wide row');
  const data = f.send('getTableData',tables[1]);
  const tsv = f.send('getFormattedData',tables[1]);
  resume();
  assert.equal((await data).data[2][1999],'1999');
  assert.equal((await tsv).text,[row,row,row].map(r=>r.join('\t')).join('\n'));
  await f.send('getTableData',tables[1]);
  assert.equal(f.reads,6000);
  assert.equal(f.layoutReads,0);
  slices.push(f.reads);
  assert.ok(slices.every((n,i)=>n-(slices[i-1] || 0)<=1600));
});

test('an immediate first TSV reuses preview rows and reads plain cells and links only once', async () => {
  const f = fixture();
  const row = f.table('r',[Array.from({length:20},(_,i)=>'v'+i)],false).rows[0];
  const link = f.element('a');
  link.textContent = 'v1';
  link.href = 'https://example.com/item';
  link.hasAttribute = key=>key==='href';
  Object.assign(row.cells[1], {children:[link],firstElementChild:link,firstChild:link,lastChild:link});
  const table = f.table('a',[],false);
  table.rows = Array(5000).fill(row);
  f.tables = [table];
  const {tables} = await f.send('getDetectedTables');
  await f.send('selectTable',tables[0]);
  await f.send('getPreview',{...tables[0],limit:5});
  const result = await f.send('getFormattedData',{...tables[0],format:'tsv',columns:Array.from({length:20},(_,i)=>i)});
  assert.equal(result.text.split('\n').length,5000);
  assert.equal(f.reads,100000);
  assert.equal(f.layoutReads,0);
  const json = await f.send('getFormattedData',{index:0,format:'json',options:{rowRange:true,rowEnd:1}});
  assert.equal(JSON.parse(json.text)[0].col_1_url,link.href);
  assert.equal(f.reads,100000);
});

test('a preview during idle work uses the completed prefix without waiting for the rest', async () => {
  const f = fixture();
  f.tables=[f.table('a',Array.from({length:300},(_,i)=>[String(i),'item']),false)];
  let idle, resume;
  f.context.requestIdleCallback=fn=>{idle=fn;};
  f.context.performance={now:()=>f.reads/10};
  f.context.scheduler={yield:()=>new Promise(resolve=>{resume=resolve;})};
  await f.send('activate');
  idle();
  await new Promise(setImmediate);
  const reads=f.reads;
  assert.ok(reads>=14 && reads<600);
  const preview=await f.send('getPreview',{index:0,limit:5});
  assert.equal(preview.data[4][0],'4');
  assert.equal(f.reads,reads);
  f.context.scheduler.yield=async()=>{};
  resume();
  assert.equal((await f.send('getTableData',{index:0})).data.length,300);
  assert.equal(f.reads,600);
});

test('select mode sets the crosshair on the hovered element instead of restyling the page', () => {
  const css = fs.readFileSync(require.resolve('../content.css'),'utf8');
  // Any rule that can match every element makes Chrome restyle the whole page when select mode starts.
  assert.doesNotMatch(css,/body\.tablecopy-active\s+(\*|:hover)/);
  assert.doesNotMatch(css,/cursor:\s*crosshair/);
  const js = fs.readFileSync(require.resolve('../content.js'),'utf8');
  assert.match(js,/addEventListener\('mouseover', handleMouseOver, true\)/);
  assert.match(js,/removeEventListener\('mouseover', handleMouseOver, true\);\s*restoreCursor\(\);/);
  assert.match(js,/style\.setProperty\('cursor', 'crosshair', 'important'\)/);
});

test('merged HTML cells and multi-element links also yield within wide rows and use one cell text read', async () => {
  const f = fixture();
  const row = Array.from({length:2000},(_,i)=>String(i));
  const table = f.table('a',[row,row],false);
  const query = table.querySelector;
  table.querySelector = s => s.includes('colspan') ? {} : query(s);
  table.rows[0].cells[0].colSpan=2;
  const mixed = table.rows[0].cells[1];
  const anchor = Object.assign(f.element('a'),{textContent:'1',href:'https://example.com/1'});
  mixed.children = [anchor,f.element('span')];
  mixed.querySelectorAll = s => s.startsWith('a') ? [anchor] : [];
  f.tables=[table];
  let firstYield;
  f.context.performance={now:()=>f.reads/100};
  f.context.scheduler={yield:async()=>{firstYield ??= f.reads;}};
  await f.send('activate');
  const result = await f.send('getTableData',{index:0});
  assert.equal(result.data[0][2],'1');
  assert.ok(firstYield<=1600);
  assert.equal(f.reads,4000);
});

test('a mutation during idle extraction discards partial data, and old idle callbacks cannot run after refresh', async () => {
  const f = fixture();
  f.tables = [f.table('a', Array.from({length:200},(_,i)=>[String(i),'value']),false)];
  const callbacks = [];
  let resume;
  f.context.requestIdleCallback = fn => callbacks.push(fn);
  f.context.performance = {now: () => f.reads / 10};
  f.context.scheduler = {yield: () => new Promise(resolve => { resume = resolve; })};
  await f.send('getDetectedTables');
  await f.send('getDetectedTables',{refresh:true});
  assert.equal(callbacks.length,2);
  callbacks[0]();
  assert.equal(f.reads,0);
  callbacks[1]();
  await new Promise(setImmediate);
  assert.ok(f.reads>0 && f.reads<400);
  f.tables[0].rows[0].cells[0].textContent = 'new value';
  f.mutate(f.tables[0]);
  f.context.scheduler.yield = async () => {};
  const read = f.send('getTableData',{index:0});
  resume();
  assert.equal((await read).data[0][0],'new value');
  assert.equal((await f.send('getTableData',{index:0})).data[0][0],'new value');
});

test('headerless HTML keeps the first row and restricts nested tables to the containing cell', async () => {
  const f = fixture();
  const outer = f.table('a',[['A','one two'],['B','three']],false);
  const inner = f.table('b',[['one','two'],['x','y']],false);
  inner.parentElement = outer.rows[0].cells[1];
  inner.parentElement.children = [inner];
  inner.parentElement.closest = s => s==='table' ? outer : null;
  outer.rows[0].querySelectorAll = s => s==='th' ? [] : [...outer.rows[0].cells,...inner.rows[0].cells];
  f.tables = [outer,inner];
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables.length,2);
  assert.equal(tables[0].cols,2);
  const json = await f.send('getFormattedData',{index:0,format:'json'});
  assert.deepEqual(JSON.parse(json.text),[{col_0:'A',col_1:'one two'},{col_0:'B',col_1:'three'}]);
  const md = await f.send('getFormattedData',{index:0,format:'markdown'});
  assert.match(md.text,/^\| col_0 \| col_1 \|\n.*\n\| A \| one two \|/);
});

test('explicit index beats selection, old ID or generation cannot read another result', async () => {
  const f = fixture();
  const {tables} = await f.send('getDetectedTables');
  await f.send('selectTable',{index:0});
  assert.equal((await f.send('getTableData',{index:1})).data[1][0], 'B');
  assert.equal((await f.send('getFormattedData',{index:1})).text,'Name\tCity\nB\tParis');
  assert.equal((await f.send('getTableData',{...tables[0], index:1})).success,false);
  await f.send('getDetectedTables',{refresh:true});
  assert.equal((await f.send('getFormattedData',tables[0])).success,false);
});

test('same-URL mutations and hash routes cannot serve a previous snapshot', async () => {
  const f = fixture();
  const {tables} = await f.send('getDetectedTables');
  await f.send('getTableData',tables[0]);
  f.tables[0].rows[1].cells[0].textContent = 'changed';
  f.mutate(f.tables[0]);
  assert.equal((await f.send('getTableData',{index:0})).data[1][0],'changed');
  f.location.hash = '#destination';
  assert.equal((await f.send('getTableData',tables[0])).success,false);
  assert.equal((await f.send('getTableData',{index:0})).data[1][0],'changed');
});

test('detection failure is explicit and preserves the usable snapshot', async () => {
  const f = fixture();
  f.broken = true;
  assert.equal((await f.send('activate')).success,false);
  f.broken = false;
  const {tables} = await f.send('getDetectedTables');
  f.broken = true;
  assert.equal((await f.send('getDetectedTables',{refresh:true})).success,false);
  f.broken = false;
  assert.equal((await f.send('getTableData',tables[0])).data[1][0],'A');
});

test('empty specialized route falls back and labels unavailable source', async () => {
  const f = fixture({route:'https://open.spotify.com/recents'});
  const result = await f.send('getDetectedTables');
  assert.equal(result.tables[0].type,'html-table');
  assert.match(result.warning,/unavailable/i);
});

test('context copy needs a fresh target and checks the boolean clipboard fallback', async () => {
  const f = fixture();
  assert.equal((await f.send('copyTableHere')).picking,true);
  f.rightClick();
  assert.match((await f.send('copyTableHere')).error,/clipboard/i);
  f.context.document.execCommand = () => true;
  assert.equal((await f.send('copyTableHere')).picking,true);
  f.rightClick();
  const copied = await f.send('copyTableHere');
  assert.equal(copied.success,true);
  assert.equal(copied.picking,undefined);
});

test('unchanged Next fails visibly and overlapping capture and refresh are guarded', async () => {
  const f = fixture();
  f.number = 1;
  f.advance = () => f.mutate(f.section);
  await f.send('activate');
  const result = f.send('capturePagination',{index:0});
  assert.equal((await f.send('capturePagination',{index:0})).success,false);
  assert.equal((await f.send('getDetectedTables',{refresh:true})).refreshSkipped,true);
  const r = await result;
  assert.equal(r.success,false);
  assert.equal(r.partial,true);
  assert.deepEqual([...r.gaps],[2]);
  assert.equal(f.clicks,1);
});

test('a vanished Next with no new rows identifies the last confirmed page', async () => {
  const f = fixture();
  f.number = 5;
  f.advance = next => {
    if (f.number===5) {
      f.number++;
      f.replace([['Name','City'],['X','Denver']]);
    } else {
      next.isConnected=false;
      f.advance=null;
      f.mutate(f.section);
    }
  };
  await f.send('activate');
  const result=await f.send('capturePagination',{index:0});
  assert.equal(result.partial,true);
  assert.equal(result.error,'The Next button disappeared after page 6');
  assert.equal(result.pages.length,2);
  assert.equal(result.dataRows,2);
});

test('unnumbered pagination counts captured pages across resume without inventing numbers or gaps', async () => {
  const f = fixture();
  f.advance = next => {
    f.replace([['Name','City'],['row '+f.clicks,'Austin']]);
    if (f.clicks===2) next.disabled=true;
  };
  await f.send('activate');
  const cap=await f.send('capturePagination',{index:0,maxIterations:1});
  assert.equal(cap.reason,'cap');
  const result=await f.send('capturePagination',{index:0});
  assert.equal(result.success,true);
  assert.equal(result.pages.length,3);
  assert.ok(result.pages.every(p=>p.page==null));
  assert.equal(result.gaps.length,0);
  assert.equal(result.dataRows,3);
});

test('pagination resolves a replacement table, counts headerless rows and reports skipped pages', async () => {
  const f = fixture();
  f.number = 1;
  f.tables = [f.table('a',[['first','1'],['second','2']],false)];
  f.advance = next => { f.number = 3; f.replace([['third','3'],['fourth','4']],false); next.disabled=true; };
  await f.send('activate');
  const result = await f.send('capturePagination',{index:0});
  assert.equal(result.success,false);
  assert.deepEqual([...result.gaps],[2]);
  assert.deepEqual(result.pages.map(p=>p.rows).join(','),'2,2');
  assert.equal((await f.send('getTableData',{index:0})).data.length,4);
});

test('capturing a repeated record still reaches later pages and survives refresh', async () => {
  const f = fixture();
  f.tables = [f.table('a',[['Name','City'],['A','Boston'],['B','Paris']])];
  f.advance = next => {
    if (f.clicks===1) f.replace([['Name','City'],['B','Paris'],['A','Boston']]);
    else {f.replace([['Name','City'],['C','Denver']]);next.disabled=true;}
  };
  await f.send('activate');
  const result = await f.send('capturePagination',{index:0});
  assert.equal(result.success,true);
  assert.equal(result.pages.length,3);
  assert.equal(result.pages[1].added,0);
  await f.send('getDetectedTables',{refresh:true});
  assert.equal((await f.send('getTableData',{index:0})).data.length,4);
});

for (const action of ['stopCapture','deactivate']) {
  test(action + ' cancels in-flight paging without a false success', async () => {
    const f = fixture();
    f.advance = () => {};
    await f.send('activate');
    const running = f.send('capturePagination',{index:0});
    await new Promise(resolve=>setTimeout(resolve, 10));
    await f.send(action,{index:0});
    const r = await running;
    assert.equal(r.success,false);
    assert.equal(r.reason,'stopped');
    if (action==='stopCapture') assert.equal((await f.send('getTableData',{index:0})).data[1][0],'A');
  });
}

test('a route switch during Next aborts without importing unrelated rows', async () => {
  const f = fixture();
  f.advance = next => {f.location.pathname='/unrelated';f.replace([['Name','City'],['X','Y']]); next.disabled=true;};
  await f.send('activate');
  const result = await f.send('capturePagination',{index:0});
  assert.equal(result.success,false);
  assert.match(result.error,/route|navigat/i);
});

function cardFixture(size) {
  const f = fixture();
  const stage = f.element('fixture-list');
  const {body} = f.context.document;
  f.context.Node.TEXT_NODE = 3;
  stage.parentElement = body;
  body.children.push(stage);
  f.tables = [];
  function render(first) {
    f.context.scrollY = (first-1)*24;
    stage.children = Array.from({length:size}, (_,i) => {
      const card = f.element('fixture-row');
      card.getBoundingClientRect = () => ({top:i*24,height:24,width:100});
      const id = String(first+i);
      card.children = ['record-id','account'].map(cls => {
        const span = f.element('span');
        span.classList = [cls];
        span.textContent = cls === 'record-id' ? id : 'Acme';
        span.childNodes = [{nodeType:3,textContent:span.textContent}];
        return span;
      });
      card.textContent = id+' Acme';
      card.querySelector = selector => card.children.find(x=>'.'+x.classList[0]===selector);
      card.querySelectorAll = selector => card.children.filter(x=>'.'+x.classList[0]===selector);
      return card;
    });
    f.mutate(stage);
  }
  return Object.assign(f,{render});
}

test('successive rendered card windows survive before a frame, refresh and explicit clear', async () => {
  const f = cardFixture(4);
  const {render} = f;
  render(1);
  const result = await f.send('getDetectedTables');
  assert.equal(result.tables[0].isAccumulating,true);
  render(5);
  render(9);
  render(5);
  const seen = await f.send('getTableData',{index:0});
  assert.equal(seen.data.slice(1).map(row=>row[0]).join(','),'1,2,3,4,5,6,7,8,9,10,11,12');
  const refreshed = await f.send('getDetectedTables',{refresh:true});
  assert.equal(refreshed.tables[0].rows,13);
  assert.equal((await f.send('clearCapture',{index:0})).success,true);
  const cleared = await f.send('getDetectedTables',{refresh:true});
  assert.equal(cleared.tables[0].rows,5);
});

test('30-row steps down and up backfill unindexed rows 651–660 between their neighbours', async () => {
  const f = cardFixture(50);
  f.render(1);
  await f.send('activate');
  for (let first=31; first<=931; first+=30) {
    if (first!==631) f.render(first);
  }
  f.render(951);
  const skipped = (await f.send('getDetectedTables')).tables[0];
  assert.equal(skipped.rows,991);
  assert.equal(skipped.warning,'Some rows may be missing; scroll more slowly to capture them');
  for (let first=921; first>0; first-=30) f.render(first);
  f.render(1);
  const rows = (await f.send('getTableData',{index:0})).data;
  assert.equal(rows.length,1001);
  assert.equal(rows.findIndex(row=>row[0]==='651'),651);
  assert.ok(rows.slice(1).every((row,i)=>row[0]===String(i+1)));
  assert.ok(!(await f.send('getDetectedTables')).tables[0].warning);
});

test('deduplicating repeated cards in one window does not imply a scroll gap', async () => {
  const f = cardFixture(4);
  f.render(1);
  const stage = f.context.document.body.children[0];
  stage.children[1] = stage.children[0];
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables[0].rows,4);
  assert.ok(!tables[0].warning);
});

test('cap and resume report the whole page history without duplicating earlier rows', async () => {
  const f = fixture();
  f.tables.length = 1;
  f.number = 1;
  f.advance = next => {
    f.number++;
    f.replace([['Name','City'],['row '+f.clicks,'Austin']]);
    if (f.clicks === 2) next.disabled = true;
  };
  await f.send('activate');
  const cap = await f.send('capturePagination',{index:0,maxIterations:1});
  assert.equal(cap.reason,'cap');
  assert.equal(cap.success,false);
  const resumed = await f.send('capturePagination',{index:0});
  assert.equal(resumed.pages.map(p=>p.page).join(','),'1,2,3');
  assert.equal(resumed.pages.map(p=>p.added).join(','),'1,1,1');
  assert.equal(resumed.totalRows,4);
});

test('a failed Next followed by a late host update cannot silently overwrite partial rows', async () => {
  const f = fixture();
  f.advance = () => {};
  await f.send('activate');
  const failed = await f.send('capturePagination',{index:0});
  assert.equal(failed.success,false);
  assert.deepEqual([...failed.gaps],[]);
  f.tables[0].rows[1].cells[0].textContent='unverified';
  f.mutate(f.tables[0]);
  const result = await f.send('getDetectedTables');
  assert.match(result.tables[0].warning,/captured|source/i);
  assert.equal((await f.send('getTableData',{index:0})).data[1][0],'A');
});

test('replacing a header while preview is open rejects an export with the old column picks', async () => {
  const f = fixture();
  const {tables} = await f.send('getDetectedTables');
  await f.send('getPreview',tables[0]);
  f.tables[0].rows[0].cells[0].textContent='Account';
  f.mutate(f.tables[0]);
  assert.equal((await f.send('getFormattedData',{...tables[0],columns:[0]})).success,false);
});

test('an in-place change to a table with rowspans preserves merged cell positions', async () => {
  const f = fixture();
  const t = f.table('a',[['A','B','C'],['one','two','three'],['four','five']]);
  t.rows[1].cells[0].rowSpan = 2;
  const query = t.querySelector;
  t.querySelector = selector => selector.includes('rowspan') ? {} : query(selector);
  f.tables = [t];
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables[0].cols,3);
  assert.equal((await f.send('getTableData',{index:0})).data[2].join(','),'one,four,five');
});

test('an indexed virtual ARIA grid reports missing source rows, then clears the warning on backfill', async () => {
  const f = fixture();
  f.tables = [];
  const grid = f.element('div');
  grid.parentElement = f.section;
  grid.getAttribute = name => name==='aria-rowcount' ? '20' : name==='role' ? 'grid' : null;
  let rows;
  function render(first) {
    rows = Array.from({length:4},(_,i)=>{
      const row = f.element('div');
      row.getAttribute = key => key==='aria-rowindex' ? String(i+first) : null;
      const cells = [String(i+first),'item'].map(text=>{
        const cell=f.element('div'); cell.textContent=text;
        cell.getAttribute = name=>name==='role' ? 'gridcell' : null;
        return cell;
      });
      row.querySelectorAll = selector => selector.includes('gridcell') ? cells : [];
      return row;
    });
    f.mutate(grid);
  }
  grid.querySelectorAll = selector => selector==='[role="row"]' ? rows : [];
  f.context.document.querySelectorAll = selector=>selector.includes('[role="treegrid"]') ? [grid] : [];
  render(1);
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables[0].isAccumulating,true);
  render(9);
  const partial = (await f.send('getDetectedTables')).tables[0];
  assert.equal(partial.missingRows,4);
  assert.equal(partial.warning,'Some rows may be missing; scroll more slowly to capture them');
  render(5);
  const full = (await f.send('getDetectedTables')).tables[0];
  assert.equal(full.rows,12);
  assert.ok(!full.warning);
  const data = await f.send('getTableData',{index:0});
  assert.equal(data.data.map(r=>r[0]).join(','),'1,2,3,4,5,6,7,8,9,10,11,12');
});

test('flat div grid is a single headerless candidate and preserves every JSON row and link', async () => {
  const f = fixture();
  const grid = f.element('div');
  const rows = Array.from({length:2000},(_,i)=>{
    const row = f.element('div');
    row.textContent = 'row '+i;
    row.children = Array.from({length:12},(_,col)=>{
      const cell = f.element('div');
      cell.textContent = 'item '+i+'-'+col;
      if (col===1 && i%4===0) {
        const link = f.element('a');
        link.textContent = cell.textContent;
        link.href = '/records/'+i;
        cell.children = [link];
        cell.querySelectorAll = s=>s.startsWith('a') ? [link] : [];
      }
      return cell;
    });
    row.firstElementChild = row.children[0];
    return row;
  });
  grid.children=rows;
  grid.firstElementChild=rows[0];
  rows.forEach((r,i)=>{r.nextElementSibling=rows[i+1];});
  f.tables = [];
  f.context.document.body.children = [grid];
  f.context.document.querySelectorAll = s => s.startsWith('div,') ? [grid,...rows] : [];
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables.length,1);
  assert.equal(tables[0].hasHeader,false);
  assert.equal(tables[0].cols,12);
  assert.equal(tables[0].rows,2000);
  const json = await f.send('getFormattedData',{...tables[0],format:'json'});
  const data = JSON.parse(json.text);
  assert.equal(data.length,2000);
  assert.equal(data[0].col_1_url,'/records/0');
  assert.equal(data.at(-1).col_11,'item 1999-11');
});

test('wrapper-only sections never become a 61st result', async () => {
  const f = fixture();
  f.tables = Array.from({length:60},(_,i)=>f.table(String(i),[['ID','Name'],[String(i),'Company']]));
  f.context.document.body.children = f.tables.map(t=>{
    const section=f.element('section');
    section.querySelectorAll = s=>s.includes('table') ? [t] : [];
    Object.defineProperty(section,'innerText',{get(){throw Error('wrapper text read');}});
    return section;
  });
  const reply = await f.send('getDetectedTables');
  assert.equal(reply.tables.length,60);
  assert.equal(f.reads,0);
});

test('partial first-page duplicates remain intact unless exact mode is selected', async () => {
  const f = fixture();
  f.tables = [f.table('a',[['Name','City'],['A','X'],['A','X']])];
  f.advance = next => { f.replace([['Name','City'],['B','Y']]); next.disabled=true; };
  await f.send('activate');
  const r = await f.send('capturePagination',{index:0});
  assert.equal(r.pages[0].added,2);
  assert.equal(r.totalRows,4);
});

test('a disabled or vanished Next cannot start a zero-click success', async () => {
  const f = fixture();
  await f.send('activate');
  const r = await f.send('capturePagination',{index:0});
  assert.equal(r.success,false);
  assert.match(r.error,/next/i);
});

test('capture rejects a replacement with a different identity even when the columns match', async () => {
  const f = fixture();
  f.advance = next => { f.replace([['Name','City'],['X','Y']],true,'other'); next.disabled=true; };
  await f.send('activate');
  const r = await f.send('capturePagination',{index:0});
  assert.equal(r.success,false);
  assert.equal((await f.send('getTableData',{index:0})).data[1][0],'A');
});

test('numbered pages with identical data after a real row replacement are distinct in keep-all mode', async () => {
  const f = fixture();
  f.number=1;
  f.advance = next => {
    f.number++;
    f.replace([['Name','City'],['A','Boston']]);
    next.disabled=true;
  };
  await f.send('activate');
  const r=await f.send('capturePagination',{index:0,options:{duplicatePolicy:'all'}});
  assert.equal(r.success,true);
  assert.equal(r.totalRows,3);
});

test('an unverified page-number change never counts a page with unchanged rows', async () => {
  const f = fixture();
  f.number=1;
  f.advance = next => { f.number++; next.disabled=true; f.mutate(f.section); };
  await f.send('activate');
  const r=await f.send('capturePagination',{index:0});
  assert.equal(r.success,false);
  assert.deepEqual([...r.gaps],[2]);
});

test('a failed Clear leaves the old capture available to export', async () => {
  const f=fixture();
  f.advance = next => {f.replace([['Name','City'],['Z','Dublin']]);next.disabled=true;};
  await f.send('activate');
  await f.send('capturePagination',{index:0});
  f.broken=true;
  assert.equal((await f.send('clearCapture',{index:0})).success,false);
  f.broken=false;
  const read=await f.send('getTableData',{index:0});
  assert.equal(read.data.length,3);
});

test('a page-level failure in a table selector is not an empty detection', async () => {
  const f = fixture();
  const query = f.context.document.querySelectorAll;
  f.context.document.querySelectorAll = selector => {
    if (selector === 'table') throw Error('table selector failed');
    return query(selector);
  };
  assert.equal((await f.send('activate')).success,false);
});

test('a change inside a nested shadow root invalidates the selected table snapshot', async () => {
  const f=fixture();
  const table=f.tables[0];
  const host=f.element('span');
  host.parentNode=table;
  const root={host,querySelectorAll(){return [];}};
  host.shadowRoot=root;
  const query=f.context.document.querySelectorAll;
  f.context.document.querySelectorAll=s=>s.startsWith(':not(') ? [host] : query(s);
  const targets=[];
  const observer=f.context.MutationObserver;
  f.context.MutationObserver=class extends observer {
    observe(target,config){targets.push(target);super.observe(target,config);}
  };
  await f.send('activate');
  await f.send('getTableData',{index:0});
  assert.ok(targets.includes(root));
});

test('a stale selected target cannot start pagination on a replacement table', async () => {
  const f=fixture();
  f.advance=next=>{next.disabled=true;};
  const {tables}=await f.send('getDetectedTables');
  f.replace([['Name','City'],['X','Y']]);
  const result=await f.send('capturePagination',tables[0]);
  assert.equal(result.success,false);
  assert.equal(f.clicks,0);
});

test('unrelated context-menu actions do not start passive observation while turned off', async () => {
  const f=fixture();
  let active=0;
  const observer=f.context.MutationObserver;
  f.context.MutationObserver=class extends observer {
    observe(...args){active++;super.observe(...args);}
    disconnect(){active--;super.disconnect();}
  };
  f.rightClick();
  await f.send('copyTableHere');
  assert.equal(active,0);
  assert.equal((await f.send('getStatus')).active,false);
});

test('specialized attendee capture respects keep-all, case and distinct record identifiers', async () => {
  for (const [policy,expected] of [['current',4],['all',4],['exact',3]]) {
    const f=fixture({route:'https://events.gleango.com/hub/events/test-event/attendees'});
    const main=f.element('main'), list=f.element('ul');
    const rows=['Example','Example','EXAMPLE'].map((name,i)=>{
      const item=f.element('li'), button=f.element('button');
      button.textContent=name;
      button.getAttribute=()=>name;
      item.querySelectorAll=s=>s==='button[aria-label]' ? [button] : [];
      item.closest=s=>s==='ul' ? list : null;
      item.getAttribute=s=>s==='data-id' ? String(i) : null;
      item.innerText=name+'\nResearch';
      return item;
    });
    main.querySelectorAll = s=>s==='ul li' ? rows : [];
    list.querySelectorAll = s=>s==='li' ? rows : [];
    f.context.document.querySelector = s=>s==='main' ? main : null;
    const result=await f.send('getDetectedTables',{options:{duplicatePolicy:policy}});
    assert.equal(result.tables[0].rows,expected,policy);
  }
});

test('indexed div windows keep identical values at different source positions across extraction batches', async () => {
  const f=fixture();
  const grid=f.element('div');
  const rows=Array.from({length:130},(_,i)=>{
    const row=f.element('div');
    row.textContent='same two';
    row.getAttribute=s=>s==='data-index' ? String(i) : null;
    row.children=['same','two'].map(value=>Object.assign(f.element('div'),{textContent:value}));
    return row;
  });
  grid.children=rows;
  grid.firstElementChild=rows[0];
  rows.forEach((row,i)=>{row.nextElementSibling=rows[i+1];});
  f.context.document.querySelectorAll=s=>s.startsWith('div,') ? [grid] : [];
  const {tables}=await f.send('getDetectedTables',{options:{duplicatePolicy:'all'}});
  assert.equal(tables[0].rows,130);
  assert.equal((await f.send('getTableData',{index:0})).data.length,130);
});

test('header override none treats a misidentified header as data on every page', async () => {
  const f=fixture();
  f.tables=[f.table('a',[['first','1'],['second','2']])];
  f.advance=next=>{f.replace([['third','3'],['fourth','4']]);next.disabled=true;};
  const options={headerMode:'none'};
  await f.send('activate');
  const r=await f.send('capturePagination',{index:0,options});
  assert.equal(r.success,true);
  assert.equal(r.pages.map(p=>p.rows).join(','),'2,2');
  const result=await f.send('getFormattedData',{index:0,options});
  assert.equal(result.text,'first\t1\nsecond\t2\nthird\t3\nfourth\t4');
});

test('header override first removes repeated headings in a table marked up without headers', async () => {
  const f=fixture();
  f.tables=[f.table('a',[['Name','City'],['A','Paris']],false)];
  f.advance=next=>{f.replace([['Name','City'],['B','LA']],false);next.disabled=true;};
  const options={headerMode:'first',duplicatePolicy:'all'};
  await f.send('activate');
  const r=await f.send('capturePagination',{index:0,options});
  assert.equal(r.pages.map(p=>p.rows).join(','),'1,1');
  assert.equal((await f.send('getFormattedData',{index:0,options})).text,'Name\tCity\nA\tParis\nB\tLA');
});

test('a long extraction cooperatively yields without truncating data or spreading 100k cells', async () => {
  const f=fixture();
  let clock=0, yields=0;
  f.context.performance={now:()=>clock+=6};
  f.context.scheduler={yield:async()=>{yields++;}};
  const row=f.table('r',[Array.from({length:20},(_,i)=>String(i))],false).rows[0];
  const t=f.table('a',[['First','Last']],false);
  t.rows=Array(5000).fill(row);
  f.tables=[t];
  const {tables}=await f.send('getDetectedTables');
  assert.equal(tables[0].rows,5000);
  assert.equal(f.reads,0);
  const initial=yields;
  assert.ok(initial>0);
  const result=await f.send('getTableData',{index:0});
  assert.ok(yields>initial);
  assert.equal(result.data.length,5000);
  assert.equal(result.data[4999][19],'19');
  assert.equal(f.reads,100000);
});

test('keep-all preserves more than one batch of identical cards without multiplying them on refresh', async () => {
  const f=fixture();
  f.tables=[];
  f.context.Node.TEXT_NODE=3;
  const stage=f.element('record-list');
  f.context.document.body.children=[stage];
  stage.children=Array.from({length:150},()=>{
    const card=f.element('record-row');
    const child=f.element('span');
    child.textContent=card.textContent='same';
    child.childNodes=[{nodeType:3,textContent:'same'}];
    child.classList=['name'];
    card.children=[child];
    card.querySelector=s=>s==='.name'?child:null;
    card.querySelectorAll=s=>s==='.name'?[child]:[];
    return card;
  });
  const options={duplicatePolicy:'all'};
  const first=await f.send('getDetectedTables',{options});
  assert.equal(first.tables[0].rows,151);
  const refresh=await f.send('getDetectedTables',{refresh:true,options});
  assert.equal(refresh.tables[0].rows,151);
});

// Computed style comes from each fixture element's `css`, as a page's own rules would.
function styled() {
  const f = fixture();
  f.context.getComputedStyle = el => ({opacity:1,display:'block',visibility:'visible',...el.css});
  return f;
}
const names = ['Keep 1','Gone display','Keep 2','Gone collapse','Gone group','Keep 3'];
function filtered(f) {
  const table = f.table('a',[['Name','Qty'],...names.map((name,i)=>[name,String(i)])]);
  table.rows[2].css = {display:'none'};
  table.rows[4].css = {visibility:'collapse'};
  table.rows[5].parentElement = Object.assign(f.element('tbody'),{css:{display:'none'},parentElement:table});
  f.tables = [table];
  return table;
}

test('hidden rows are left out of every format, preview and count unless included', async () => {
  const f = styled();
  filtered(f);
  const {tables} = await f.send('getDetectedTables');
  assert.equal(tables[0].rows,4);
  for (const format of ['tsv','csv','json','markdown']) {
    const result = await f.send('getFormattedData',{index:0,format});
    assert.doesNotMatch(result.text,/Gone/);
    assert.match(result.text,/Keep 3/);
    assert.equal(result.hiddenRows,3);
  }
  const preview = await f.send('getPreview',{index:0,limit:2});
  assert.equal(preview.totalRows,4);
  assert.deepEqual([...preview.data.map(row=>row[0])],['Name','Keep 1']);
  const all = await f.send('getFormattedData',{index:0,options:{includeHiddenRows:true}});
  assert.equal(all.text.split('\n').length,7);
  assert.equal(all.hiddenRows,0);
  assert.equal((await f.send('getDetectedTables')).tables[0].rows,7);
});

test('a page filter applied after a table was read is respected', async () => {
  const f = styled();
  f.tables = [f.table('a',[['Name','Qty'],['A','1'],['B','2']])];
  await f.send('activate');
  assert.equal((await f.send('getFormattedData',{index:0})).hiddenRows,0);
  f.tables[0].rows[1].css = {display:'none'};
  const result = await f.send('getFormattedData',{index:0});
  assert.equal(result.text,'Name\tQty\nB\t2');
  assert.equal(result.hiddenRows,1);
});

test('a rowspan crossing a hidden row still lines up', async () => {
  const f = styled();
  const table = f.table('a',[['Team','Name'],['Red','Ann'],['Bo'],['Cy']]);
  table.rows[1].cells[0].rowSpan = 3;
  table.rows[1].css = {display:'none'};
  table.querySelector = s => s.includes('colspan') ? {} : s === 'thead' ? {} : null;
  f.tables = [table];
  await f.send('activate');
  assert.equal((await f.send('getFormattedData',{index:0})).text,'Team\tName\nRed\tBo\nRed\tCy');
});

test('context copy says how many hidden rows were left out', async () => {
  const f = styled();
  filtered(f);
  f.context.document.execCommand = () => true;
  f.rightClick();
  assert.equal((await f.send('copyTableHere')).success,true);
  assert.equal(f.context.document.body.children.at(-1).textContent,'Copied as TSV. 3 hidden rows left out');
});

// Put each inner table in a cell of the outer one.
function nest(f, outer, ...inner) {
  const text = table => table.rows.flatMap(row => row.cells.map(cell => cell.textContent)).join('');
  for (const table of inner) {
    table.parentElement = {closest: () => outer};
  }
  outer.contains = node => node === outer || inner.some(table => table.contains(node));
  outer.textContent = text(outer) + inner.map(table => table.textContent ?? text(table)).join('');
  for (const table of inner) table.textContent ??= text(table);
  return outer;
}
const data = (f,id) => f.table(id,[['Product','Units'],['Widget','1200'],['Gadget','3400']]);
const ids = async f => Array.from((await f.send('getDetectedTables',{refresh:true})).tables, t => t.label);

test('layout wrappers give way to the data table inside, through two levels', async () => {
  const f = fixture();
  const inner = data(f,'data');
  const middle = nest(f,f.table('middle',[['Menu',''],['Help','']],false),inner);
  const outer = nest(f,f.table('outer',[['Home',''],['','']],false),middle);
  inner.parentElement = {closest: () => middle};
  outer.contains = node => [outer,middle,inner].includes(node);
  f.tables = [outer,middle,inner];
  assert.deepEqual(await ids(f),['#data']);
});

test('a data table holding a small table is still offered, and a click inside picks the small one', async () => {
  const f = fixture();
  const small = f.table('small',[['a','b'],['1','2']],false);
  const outer = nest(f,f.table('outer',[['Region','Manager','Detail'],['North region','Alex Example',''],
    ['South region','Sam Sample','']]),small);
  f.tables = [outer,small];
  await f.send('activate',{pick:true});
  assert.deepEqual(await ids(f),['#outer','#small']);
  f.click(small);
  assert.equal(f.events.at(-1).tableIndex,1);
  await f.send('activate',{pick:true});
  f.click(outer);
  assert.equal(f.events.at(-1).tableIndex,0);
  f.context.document.execCommand = () => true;
  f.rightClick();
  assert.equal((await f.send('copyTableHere')).success,true);
});

test('presentation role drops a wrapper and header cells keep a text-light data table', async () => {
  const f = fixture();
  const inner = data(f,'data');
  const outer = nest(f,f.table('outer',[['Long introduction '.repeat(20),''],['','']],false),inner);
  f.tables = [outer,inner];
  assert.deepEqual(await ids(f),['#outer','#data']);
  outer.getAttribute = name => name === 'role' ? 'presentation' : name === 'id' ? 'outer' : null;
  assert.deepEqual(await ids(f),['#data']);
  const report = data(f,'big');
  const headed = nest(f,f.table('headed',[['A','B'],['1','']]),report);
  headed.rows[0].cells.forEach(cell => { cell.tagName = 'TH'; });
  f.tables = [headed,report];
  assert.deepEqual(await ids(f),['#headed','#big']);
});

test('captured pages leave out hidden rows', async () => {
  const f = styled();
  f.advance = next => { f.replace([['Name','City'],['C','Denver'],['D','Austin']]);
    f.tables[0].rows[2].css = {display:'none'}; next.disabled = true; };
  f.tables = [f.table('a',[['Name','City'],['A','Boston'],['B','Paris']])];
  f.tables[0].rows[2].css = {display:'none'};
  await f.send('activate');
  await f.send('capturePagination',{index:0});
  const result = await f.send('getFormattedData',{index:0});
  assert.equal(result.text,'Name\tCity\nA\tBoston\nC\tDenver');
  assert.equal(result.hiddenRows,2);
});

const json = async (f,options) => {
  const result = await f.send('getFormattedData',{index:0,format:'json',options});
  return [JSON.parse(result.text),result.hiddenRows];
};
const scores = [{Name:'Ada',Score:'12'},{Name:'Bo',Score:'7'}];

for (const css of [{display:'none'},{visibility:'hidden'}]) {
  test('a header row hidden with ' + Object.keys(css) + ' still names the columns and is not counted', async () => {
    const f = styled();
    f.tables = [f.table('a',[['Name','Score'],['Gone','0'],['Ada','12'],['Bo','7']])];
    f.tables[0].rows[0].css = css;
    f.tables[0].rows[1].css = {display:'none'};
    assert.equal((await f.send('getDetectedTables')).tables[0].rows,3);
    assert.deepEqual(await json(f),[scores,1]);
    const preview = await f.send('getPreview',{index:0,limit:5});
    assert.deepEqual([[...preview.headers],preview.totalRows,preview.meta.rows],[['Name','Score'],3,3]);
    for (const format of ['tsv','csv','markdown']) {
      assert.match((await f.send('getFormattedData',{index:0,format})).text,/Name/);
    }
  });
}

test('a visible header row replaces a hidden one above it', async () => {
  const f = styled();
  f.tables = [f.table('a',[['Filter','Filter'],['Name','Score'],['Ada','12'],['Bo','7']])];
  const [filter,names] = f.tables[0].rows;
  filter.css = {display:'none'};
  names.parentElement = Object.assign(f.element('thead'),{parentElement:f.tables[0]});
  assert.equal((await f.send('getDetectedTables')).tables[0].rows,3);
  assert.deepEqual(await json(f),[scores,1]);
});

test('a hidden first row without a detected header is left out', async () => {
  const f = styled();
  f.tables = [f.table('a',[['Gone','0'],['Ada','12'],['Bo','7']],false)];
  f.tables[0].rows[0].css = {display:'none'};
  assert.equal((await f.send('getDetectedTables')).tables[0].rows,2);
  assert.deepEqual(await json(f,{headerMode:'detected'}),[[{col_0:'Ada',col_1:'12'},{col_0:'Bo',col_1:'7'}],1]);
});

test('an ARIA table keeps its hidden header row', async () => {
  const f = styled();
  const grid = f.element('div');
  grid.getAttribute = name => name === 'role' ? 'grid' : null;
  const rows = [['Name','Score'],['Ada','12'],['Bo','7']].map((values,i) => {
    const row = f.element('div');
    const cells = values.map(value => Object.assign(f.element('span'),{textContent:value,
      getAttribute:() => i ? 'cell' : 'columnheader'}));
    row.querySelectorAll = s => s.includes('gridcell') ? cells : [];
    return row;
  });
  rows[0].css = {display:'none'};
  grid.querySelectorAll = s => s === '[role="row"]' ? rows : [];
  f.context.document.querySelectorAll = s => s.includes('role="grid"') ? [grid] : [];
  assert.equal((await f.send('getDetectedTables')).tables[0].rows,3);
  assert.deepEqual(await json(f),[scores,0]);
});

test('captured pages keep a hidden header row', async () => {
  const f = styled();
  const hide = () => { f.tables[0].rows[0].css = {display:'none'}; };
  f.tables = [f.table('a',[['Name','Score'],['Ada','12']])];
  hide();
  f.advance = next => { f.replace([['Name','Score'],['Bo','7']]); hide(); next.disabled = true; };
  await f.send('activate');
  await f.send('capturePagination',{index:0});
  assert.deepEqual(await json(f),[scores,0]);
});

test('tables nested in navigation are not offered and do not displace the outer one', async () => {
  const f = fixture();
  const links = data(f,'links');
  const outer = nest(f,f.table('footer',[['By region','Asia'],['By country','Lists']],false),links);
  links.closest = s => s.includes('navigation') ? {} : null;
  f.tables = [outer,links];
  await f.send('activate',{pick:true});
  assert.deepEqual(await ids(f),['#footer']);
  f.click(links);
  assert.equal(f.events.at(-1).tableIndex,0);
  // A table that is not nested stays, navigation or not.
  outer.closest = links.closest;
  f.tables = [outer];
  assert.deepEqual(await ids(f),['#footer']);
});

test('finding tables leaves page clicks alone, and picking takes exactly one', async () => {
  const f = fixture();
  await f.send('activate');
  assert.equal(f.click(f.tables[0]),false);
  assert.equal((await f.send('getStatus')).picking,false);

  await f.send('activate',{pick:true});
  assert.equal((await f.send('getStatus')).picking,true);
  assert.equal(f.click(f.element('p')),false);
  assert.equal(f.click(f.tables[1]),true);
  assert.equal(f.click(f.tables[1]),false);
  const status = await f.send('getStatus');
  assert.equal(status.picking,false);
  assert.equal(status.hasSelection,true);
  assert.deepEqual(f.events.map(e => e.action === 'pickingChanged' ? e.picking : e.action),[true,false,'tableSelected']);

  await f.send('activate',{pick:true});
  f.press('Escape');
  assert.equal(f.click(f.tables[0]),false);
});

test('outlining a table for the popup does not pick it, and ends with the popup', async () => {
  const f = fixture();
  const {tables} = await f.send('getDetectedTables');
  assert.equal((await f.send('outlineTable',tables[0])).tableId,tables[0].tableId);
  const outline = f.context.document.body.children.at(-1);
  assert.equal(outline.id,'tablecopy-highlight');
  assert.equal(outline.style.display,'block');
  assert.equal((await f.send('getStatus')).hasSelection,false);

  let close;
  f.connect({onDisconnect:{addListener: fn => { close = fn; }}});
  close();
  assert.equal(outline.style.display,'none');
});

test('the first right-click copies the only table, the one under the selection, or the one clicked next', async () => {
  const copied = [];
  const setup = () => {
    const f = fixture();
    f.context.navigator.clipboard.writeText = async text => { copied.push(text); };
    return f;
  };
  const only = setup();
  only.tables.pop();
  await only.send('copyTableHere');
  assert.match(copied.pop(),/Boston/);

  const selected = setup();
  selected.context.getSelection = () => ({anchorNode:selected.tables[1]});
  await selected.send('copyTableHere');
  assert.match(copied.pop(),/Paris/);

  const clicked = setup();
  assert.equal((await clicked.send('copyTableHere')).picking,true);
  assert.deepEqual(copied,[]);
  clicked.click(clicked.tables[1]);
  // Let the clipboard promise and its cleanup finish before reading the picker state.
  await new Promise(setImmediate);
  assert.match(copied.pop(),/Paris/);
  assert.equal((await clicked.send('getStatus')).active,false);

  const none = setup();
  none.tables.length = 0;
  assert.match((await none.send('copyTableHere')).error,/No table found on this page/);
});

test('picking looks again after the page changes, and ends if the address changes meanwhile', async () => {
  const f = fixture();
  await f.send('activate');
  f.context.location.hash = '#/orders/2';
  f.tables.push(f.table('c',[['Name','City'],['C','Rome']]));
  await f.send('activate',{pick:true});
  assert.equal(f.click(f.tables[2]),true);

  await f.send('activate',{pick:true});
  f.context.location.hash = '#/orders/3';
  let nextFrame;
  f.context.requestAnimationFrame = callback => { nextFrame = callback; };
  f.move(f.tables[0]);
  nextFrame();
  assert.equal((await f.send('getStatus')).picking,false);
});

for (const type of ['html', 'aria']) {
  test(type + ' image-only links keep their alt text, title fallback and URL', async () => {
    const f = fixture();
    const table = f.table('images', [['', ''], ['', 'Label']], false);
    const [first, second] = table.rows;
    const href = 'https://example.com/item';
    for (const [cell, alt, linked] of [
      [first.cells[0], 'Map', true], [first.cells[1], '', true],
      [second.cells[0], 'Map', false], [second.cells[1], 'Ignored', true]
    ]) {
      const image = Object.assign(f.element('img'), {alt, title:'Map title'});
      const anchor = Object.assign(f.element('a'), {
        href, textContent:cell.textContent, children:[image], contains:node=>node===image,
        hasAttribute:key=>key==='href', querySelectorAll:s=>s==='img' ? [image] : []
      });
      const child = linked ? anchor : image;
      Object.assign(cell, {children:[child],firstElementChild:child,firstChild:child,lastChild:child});
      cell.querySelectorAll = s => s==='img' ? [image] : linked && s.startsWith('a') ? [anchor] : [];
    }
    if (type === 'aria') {
      const grid = f.element('div');
      grid.parentElement = f.section;
      grid.querySelectorAll = s => s==='[role="row"]' ? table.rows : [];
      for (const row of table.rows) row.querySelectorAll = s=>s.includes('gridcell') ? row.cells : [];
      f.context.document.querySelectorAll = s=>s.includes('[role="treegrid"]') ? [grid] : [];
    } else f.tables = [table];
    const {tables} = await f.send('getDetectedTables');
    const json = await f.send('getFormattedData',{...tables[0],format:'json'});
    assert.deepEqual(JSON.parse(json.text), [
      {col_0:'Map',col_0_url:href,col_1:'Map title',col_1_url:href},
      {col_0:'Map',col_1:'Label',col_1_url:href}
    ]);
  });
}
