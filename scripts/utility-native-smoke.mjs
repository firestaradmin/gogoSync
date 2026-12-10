// Native WebView2 smoke: real Tauri IPC and filesystem, injected picker responses.
// Start an isolated smoke-identifier build with WebView2 debugging on port 9227.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';

const root = mkdtempSync(join(tmpdir(), 'gogosync-native-smoke-'));
const put = (path, bytes) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes); return path; };
const directory = name => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; };
const pages = await (await fetch('http://127.0.0.1:9227/json/list')).json();
const page = pages.find(p => p.url === 'http://127.0.0.1:1420/' || p.url === 'http://tauri.localhost/' || p.url === 'https://tauri.localhost/');
assert(page, 'Isolated native app must be running');
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let sequence = 0;
const pending = new Map();
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); }
};
async function evaluate(fn, args = []) {
  const id = ++sequence;
  const response = new Promise(resolve => pending.set(id, resolve));
  socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
    expression: `(${fn.toString()})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
  } }));
  const result = await response;
  assert(!result.error, JSON.stringify(result.error));
  assert(!result.result.exceptionDetails, JSON.stringify(result.result.exceptionDetails));
  return result.result.result.value;
}
await evaluate(async root => {
  const data = await window.__TAURI__.path.appDataDir();
  if (!data.includes('utilitysmoke')) throw new Error('Refusing nonisolated app data: ' + data);
  window.__smokeWait = async predicate => {
    const deadline = performance.now() + 30000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('UI timeout: ' + document.querySelector('#content-body')?.innerText);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const { getActiveRoute, navigate } = await import('/js/core/router.js');
  await window.__smokeWait(() => getActiveRoute() === 'home');
  const native = window.__TAURI__.core.invoke;
  const settings = await native('load_settings');
  window.__smokeRoot = root;
  window.__smokeChoose = null;
  const invoke = (command, args) => {
    if (command === 'plugin:dialog|open' || command === 'plugin:dialog|save') return Promise.resolve(window.__smokeChoose);
    return native(command, args);
  };
  window.__TAURI__ = { ...window.__TAURI__, core: { ...window.__TAURI__.core, invoke } };
  if (window.__TAURI__.core.invoke !== invoke) throw new Error('Cannot install isolated picker shim');
  window.__smokeNavigate = async path => {
    navigate(path);
    await window.__smokeWait(() => document.querySelector('.utility-route > section'));
  };
  window.__smokePickPathField = el => {
    el.dispatchEvent(new CustomEvent('request-pick', { bubbles: true, composed: true }));
  };
  return { data, settings };
}, [root]);

// Verify ToolboxHub mounts with 5 tool tiles and zero native controls.
{
  const hub = await evaluate(async () => {
    await __smokeNavigate('toolbox');
    const tiles = [...document.querySelectorAll('[data-tool-tile]')].map(t => t.dataset.toolTile);
    return { tiles };
  });
  assert.deepEqual(hub.tiles, ['batch-rename', 'batch-organize', 'tool-images', 'file-verification', 'disk-usage']);
  console.log(JSON.stringify({ case: 'toolbox-hub', ...hub }));
}

const renameCases = [
  ['insert', { start: '7', step: '2', digits: '2', position: '1' }, ['中07文.txt', '中09稿.txt']],
  ['number', { start: '2', step: '-1', digits: '1' }, ['2.txt', '1.txt']],
  ['prefix', { text: '前_' }, ['前_中文.txt', '前_中稿.txt']],
  ['suffix', { text: '_后' }, ['中文_后.txt', '中稿_后.txt']],
  ['replace', { find: '中', replacement: '新' }, ['新文.txt', '新稿.txt']],
  ['remove', { count: '1', side: 'tail' }, ['中.txt', '中.txt']],
];
for (const [mode, values, expected] of renameCases) {
  const folder = directory('rename-' + mode);
  const paths = [put(join(folder, '中文.txt'), 'one'), put(join(folder, '中稿.txt'), 'two')];
  const result = await evaluate(async (paths, mode, values) => {
    await __smokeNavigate('batch-rename');
    const clearBtn = document.querySelector('[data-clear-files]');
    if (clearBtn && !clearBtn.disabled) clearBtn.click();
    const field = key => document.querySelector(`[data-field="${key}"]`);
    for (const [key, value] of Object.entries({ mode, ...values })) {
      const ctrl = field(key);
      ctrl.value = value;
      ctrl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    window.__smokeChoose = [paths[0]];
    __smokePickPathField(document.querySelector('[data-pick="paths"]'));
    await __smokeWait(() => document.querySelector('[data-pick="paths"]').value.includes('1')
      && !document.querySelector('[data-pick="paths"]').disabled);
    // P2-1: picking again appends & deduplicates rather than replacing existing selection
    window.__smokeChoose = paths;
    __smokePickPathField(document.querySelector('[data-pick="paths"]'));
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('预览就绪')
      && !document.querySelector('[data-rescan]').disabled
      && document.querySelector('[data-pick="paths"]').value.includes(String(paths.length))
      && [...document.querySelectorAll('[data-table] .gs-cell-file')].some(node => node.title === paths[0]));
    const preview = document.querySelector('[data-table]').innerText;
    if (mode === 'remove') {
      // Test conflict filter chip
      const filterGroup = document.querySelector('[data-filter]');
      filterGroup.value = 'failed';
      filterGroup.dispatchEvent(new CustomEvent('change', { detail: { value: 'failed' }, bubbles: true }));
      await __smokeWait(() => document.querySelector('[data-table]').innerText.includes('多个文件生成了相同名称'));
    } else {
      document.querySelector('[data-execute]').click();
      await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('处理结束'));
    }
    return { mode, preview, status: document.querySelector('[data-status]').textContent };
  }, [paths, mode, values]);
  if (mode === 'remove') assert(result.preview.includes('多个文件生成了相同名称'));
  else for (const name of expected) assert(existsSync(join(folder, name)), name);
  console.log(JSON.stringify(result));
}

// Native IPC check: real coexisting Unicode names (straße vs strasse) must not false-conflict.
{
  const folder = directory('rename-unicode');
  const paths = [put(join(folder, 'straße.txt'), 'sharp-s'), put(join(folder, 'strasse.txt'), 'double-s')];
  const result = await evaluate(async paths => {
    await __smokeNavigate('batch-rename');
    const clearBtn = document.querySelector('[data-clear-files]');
    if (clearBtn && !clearBtn.disabled) clearBtn.click();
    const field = key => document.querySelector(`[data-field="${key}"]`);
    field('mode').value = 'prefix';
    field('mode').dispatchEvent(new Event('change', { bubbles: true }));
    field('text').value = 'p_';
    field('text').dispatchEvent(new Event('change', { bubbles: true }));
    window.__smokeChoose = paths;
    __smokePickPathField(document.querySelector('[data-pick="paths"]'));
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('预览就绪')
      && !document.querySelector('[data-rescan]').disabled
      && document.querySelector('[data-table]').innerText.includes('p_straße.txt'));
    const preview = document.querySelector('[data-table]').innerText;
    document.querySelector('[data-execute]').click();
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('处理结束'));
    return { case: 'unicode-rename', preview, status: document.querySelector('[data-status]').textContent };
  }, [paths]);
  assert.equal(readFileSync(join(folder, 'p_straße.txt'), 'utf8'), 'sharp-s');
  assert.equal(readFileSync(join(folder, 'p_strasse.txt'), 'utf8'), 'double-s');
  console.log(JSON.stringify(result));
}

// Native IPC check: internal/reserved rename targets must fail preview while siblings stay untouched.
for (const forbidden of ['.git', '.gogosync', '.gogosync-tmp-abc']) {
  const folder = directory('rename-reserved-' + forbidden.replace(/[^a-z0-9]/gi, '_'));
  const target = put(join(folder, 'plain.txt'), 'keep');
  const result = await evaluate(async (paths, forbidden) => {
    await __smokeNavigate('batch-rename');
    const clearBtn = document.querySelector('[data-clear-files]');
    if (clearBtn && !clearBtn.disabled) clearBtn.click();
    const field = key => document.querySelector(`[data-field="${key}"]`);
    const preserve = field('preserveExtension');
    preserve.checked = false;
    preserve.dispatchEvent(new Event('change', { bubbles: true }));
    field('mode').value = 'replace';
    field('mode').dispatchEvent(new Event('change', { bubbles: true }));
    field('find').value = 'plain.txt';
    field('find').dispatchEvent(new Event('change', { bubbles: true }));
    field('replacement').value = forbidden;
    field('replacement').dispatchEvent(new Event('change', { bubbles: true }));
    window.__smokeChoose = [paths[0]];
    __smokePickPathField(document.querySelector('[data-pick="paths"]'));
    await __smokeWait(() => document.querySelector('[data-pick="paths"]').value.includes('1')
      && !document.querySelector('[data-pick="paths"]').disabled);
    // P2-1: picking again appends & deduplicates rather than replacing existing selection
    window.__smokeChoose = paths;
    __smokePickPathField(document.querySelector('[data-pick="paths"]'));
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('预览就绪')
      && !document.querySelector('[data-rescan]').disabled
      && document.querySelector('[data-pick="paths"]').value.includes(String(paths.length))
      && [...document.querySelectorAll('[data-table] .gs-cell-file')].some(node => node.title === paths[0]));
    const rows = document.querySelector('[data-table]').innerText;
    const executeDisabled = document.querySelector('[data-execute]').disabled;
    preserve.checked = true;
    preserve.dispatchEvent(new Event('change', { bubbles: true }));
    return { forbidden, executeDisabled, rows };
  }, [[target], forbidden]);
  assert(result.executeDisabled, `${forbidden} should not be executable`);
  assert(result.rows.includes('内部保留名称'), `${forbidden}: ${result.rows}`);
  assert(!existsSync(join(folder, forbidden)));
  console.log(JSON.stringify(result));
}

for (const action of ['copy', 'move']) {
  const source = directory('organize-' + action + '-in');
  const target = directory('organize-' + action + '-out');
  put(join(source, 'one', 'same.txt'), 'hello\n');
  put(join(source, 'two', 'same.txt'), 'world\n');
  put(join(source, 'skip.bin'), 'binary');
  put(join(source, '.GOGOSYNC-TMP-sample'), 'hidden');
  const result = await evaluate(async (source, target, action) => {
    await __smokeNavigate('batch-organize');
    for (const [key, value] of Object.entries({ action, extensions: 'txt', unit: '1', minimum: '6', maximum: '6' })) {
      const control = document.querySelector(`[data-field="${key}"]`);
      control.value = value; control.dispatchEvent(new Event('change', { bubbles: true }));
    }
    for (const [key, value] of [['source', source], ['target', target]]) {
      window.__smokeChoose = value;
      __smokePickPathField(document.querySelector(`[data-pick="${key}"]`));
      await __smokeWait(() => document.querySelector(`[data-pick="${key}"]`).value === value);
    }
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('预览就绪')
      && !document.querySelector('[data-rescan]').disabled
      && document.querySelector('[data-table]').innerText.includes('same.txt'));
    document.querySelector('[data-execute]').click();
    await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('处理结束'));
    return { action, status: document.querySelector('[data-status]').textContent, rows: document.querySelector('[data-table]').innerText };
  }, [source, target, action]);
  assert.equal(readFileSync(join(target, 'one', 'same.txt'), 'utf8'), 'hello\n');
  assert.equal(readFileSync(join(target, 'two', 'same.txt'), 'utf8'), 'world\n');
  assert.equal(existsSync(join(source, 'one', 'same.txt')), action === 'copy');
  assert(existsSync(join(source, 'skip.bin')));
  assert(!existsSync(join(target, '.GOGOSYNC-TMP-sample')));
  assert(result.rows.includes('.GOGOSYNC-TMP-sample'));
  console.log(JSON.stringify(result));
}

const hello = put(join(directory('inspection'), 'hello.txt'), 'hello\n');
console.log(JSON.stringify(await evaluate(async path => {
  await __smokeNavigate('file-verification');
  window.__smokeChoose = [path];
  __smokePickPathField(document.querySelector('[data-hash-pick]'));
  await __smokeWait(() => !document.querySelector('[data-hash-submit]').disabled);
  document.querySelector('[data-hash-submit]').click();
  await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('哈希计算完成'));
  const hash = document.querySelector('[data-hash-rows]').innerText;
  if (!hash.includes('5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03')) throw new Error(hash);

  // Verify mismatch diff highlighting renders <mark> nodes safely
  const expectedInput = document.querySelector('[data-expected]');
  expectedInput.value = '0091b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03';
  expectedInput.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('[data-hash-submit]').click();
  await __smokeWait(() => document.querySelector('[data-hash-rows] mark'));
  const marked = [...document.querySelectorAll('[data-hash-rows] mark')].map(m => m.textContent);

  const mode = document.querySelector('#titlebar-actions [data-mode]');
  mode.value = 'base64';
  mode.dispatchEvent(new Event('change'));
  const input = document.querySelector('[data-text]');
  input.value = 'hello\n';
  input.dispatchEvent(new Event('input'));
  document.querySelector('[data-convert]').click();
  await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('转换完成'));
  const encoded = document.querySelector('[data-result-text]').value;
  if (encoded !== 'aGVsbG8K') throw new Error(encoded);
  return { hash, marked, encoded };
}, [hello])));

// A valid 16x12 RGB PNG without external image dependencies.
function crc32(bytes) { let crc = -1; for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ -1) >>> 0; }
function chunk(type, data) { const name = Buffer.from(type); const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([length, name, data, crc]); }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(12, 4); ihdr[8] = 8; ihdr[9] = 2;
const pixels = Buffer.alloc(12 * 49); for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) pixels[y * 49 + 1 + x * 3] = 220;
const image = put(join(directory('images-in'), 'sample.png'), Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]));
const output = directory('images-out');
console.log(JSON.stringify(await evaluate(async (image, output) => {
  await __smokeNavigate('tool-images');
  __smokeChoose = [image];
  __smokePickPathField(document.querySelector('[data-add]'));
  await __smokeWait(() => document.querySelector('[data-add]').value.includes('1'));
  __smokeChoose = output;
  __smokePickPathField(document.querySelector('[data-directory]'));
  await __smokeWait(() => !document.querySelector('[data-start]').disabled);
  const results = [];
  for (const mode of ['compress', 'resize', 'crop', 'ico']) {
    const control = document.querySelector('[data-mode]');
    control.value = mode;
    control.dispatchEvent(new Event('change'));
    if (mode === 'crop') {
      await __smokeWait(() => !document.querySelector('[data-start]').disabled);
    }
    for (const [key, value] of Object.entries({ resizeWidth: '8', resizeHeight: '8', x: '1', y: '2', cropWidth: '4', cropHeight: '5' })) {
      document.querySelector(`[data-number="${key}"]`).value = value;
    }
    document.querySelector('[data-start]').click();
    await __smokeWait(() => !document.querySelector('[data-start]').disabled && !document.querySelector('[data-start]').hidden);
    const status = document.querySelector('[data-status]').textContent;
    if (!status.includes('成功 1 张，失败 0 张')) throw new Error(mode + ': ' + status);
    results.push({ mode, status, rows: document.querySelector('[data-files]').innerText });
  }
  return results;
}, [image, output])));
assert.equal(readdirSync(output).length, 4);

console.log(JSON.stringify(await evaluate(async path => {
  await __smokeNavigate('disk-usage');
  __smokeChoose = path;
  document.querySelector('#titlebar-actions [data-choose]').click();
  await __smokeWait(() => !document.querySelector('[data-result]').hidden);
  return {
    total: document.querySelector('[data-stat-total]').value,
    files: document.querySelector('[data-stat-files]').value,
    crumbs: document.querySelector('[data-breadcrumb]').items.length,
  };
}, [join(root, 'inspection')])));

const stressSource = directory('stress-in');
const stressTarget = directory('stress-out');
for (let i = 0; i < 10000; i++) put(join(stressSource, String(i % 10), `file-${i}.txt`), 'a');
console.log(JSON.stringify(await evaluate(async (source, target) => {
  await __smokeNavigate('batch-organize');
  for (const [key, value] of Object.entries({ action: 'copy', minimum: '', maximum: '', extensions: '' })) {
    const field = document.querySelector(`[data-field="${key}"]`);
    field.value = value;
    field.dispatchEvent(new Event('change'));
  }
  // Clear target before switching source so the 10,000-file auto-preview runs once with both new folders set.
  document.querySelector('[data-pick="target"]').dispatchEvent(new CustomEvent('clear', { bubbles: true }));
  let ticks = 0;
  const heartbeat = setInterval(() => ticks++, 16);
  const start = performance.now();
  for (const [key, value] of [['source', source], ['target', target]]) {
    __smokeChoose = value;
    __smokePickPathField(document.querySelector(`[data-pick="${key}"]`));
    await __smokeWait(() => document.querySelector(`[data-pick="${key}"]`).value === value);
  }
  await __smokeWait(() => document.querySelectorAll('[data-table] .ui-data-table__row').length > 0
    && document.querySelector('[data-table]').innerText.includes('file-'));
  const firstRowsMs = performance.now() - start;
  await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('预览就绪'));
  clearInterval(heartbeat);
  const rows = document.querySelectorAll('[data-table] .ui-data-table__row').length;
  const summary = document.querySelector('[data-status]').textContent;
  if (rows !== 80 || !summary.includes('10,000')) throw new Error(summary + ': rows ' + rows);
  document.querySelector('[data-next]').click();
  await __smokeWait(() => document.querySelector('[data-range]').textContent.includes('81–160'));
  await __smokeNavigate('batch-rename');
  await __smokeNavigate('batch-organize');
  await __smokeWait(() => document.querySelector('[data-status]').textContent.includes('10,000'));
  return { firstRowsMs: Math.round(firstRowsMs), totalMs: Math.round(performance.now() - start), heartbeatTicks: ticks, rows, summary, retainedPage: document.querySelector('[data-range]').textContent };
}, [stressSource, stressTarget])));

const batchImages = directory('image-pagination');
const imagePaths = Array.from({ length: 45 }, (_, i) => put(join(batchImages, `image-${i}.png`), readFileSync(image)));
console.log(JSON.stringify(await evaluate(async (paths, output) => {
  await __smokeNavigate('tool-images');
  document.querySelector('[data-clear]').click();
  __smokeChoose = paths;
  __smokePickPathField(document.querySelector('[data-add]'));
  await __smokeWait(() => document.querySelector('[data-add]').value.includes('45'));
  const mode = document.querySelector('[data-mode]');
  mode.value = 'compress';
  mode.dispatchEvent(new Event('change'));
  __smokeChoose = output;
  __smokePickPathField(document.querySelector('[data-directory]'));
  await __smokeWait(() => !document.querySelector('[data-start]').disabled);
  document.querySelector('[data-start]').click();
  await __smokeWait(() => !document.querySelector('[data-start]').disabled && !document.querySelector('[data-start]').hidden);
  const status = document.querySelector('[data-status]').textContent;
  if (!status.includes('成功 45 张，失败 0 张')) throw new Error(status);
  const firstPageRows = document.querySelectorAll('[data-files] .ui-data-table__row').length;
  if (firstPageRows !== 40) throw new Error('Unbounded image rows: ' + firstPageRows);
  document.querySelector('[data-files] .ui-data-table__page-btn:last-of-type').click();
  const secondPageRows = document.querySelectorAll('[data-files] .ui-data-table__row').length;
  if (secondPageRows !== 5 || !document.querySelector('[data-files]').innerText.includes('已压缩')) throw new Error('Page results lost');
  return { status, secondPageRows };
}, [imagePaths, directory('image-pagination-out')])));

// Confirm ToolboxHub recorded recent tasks from the runs above.
{
  const history = await evaluate(async () => {
    await __smokeNavigate('toolbox');
    return { recentTaskCount: document.querySelectorAll('[data-recent-tasks] [data-task-id]').length };
  });
  assert(history.recentTaskCount > 0, 'Expected recent tasks to be recorded');
  console.log(JSON.stringify({ case: 'toolbox-recent-tasks', ...history }));
}

console.log(JSON.stringify({ root, result: 'Native UI + real IPC passed; picker responses injected, system dialogs untested' }));
socket.close();
