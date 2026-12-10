// Usage: node scripts/utility-ui-smoke.mjs <Orca browser page id>
// Checks actual route modules; browser-only mode deliberately performs no file I/O.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const orca = process.env.ORCA_CLI_COMMAND;
assert(orca, 'Run in an Orca environment with ORCA_CLI_COMMAND');
const page = process.argv[2];
assert(page, 'Pass the isolated browser page id');
function command(...args) {
  const result = JSON.parse(execFileSync(orca, [...args, '--json'], { encoding: 'utf8' }));
  assert(result.ok, JSON.stringify(result.error));
  return result.result;
}
const expression = async () => {
  const { navigate } = await import('/js/core/router.js');
  async function waitFor(selector) {
    const deadline = performance.now() + 5000;
    while (!document.querySelector(selector)) {
      if (performance.now() > deadline) throw new Error('Route did not mount: ' + document.title);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const result = [];
  for (const path of ['toolbox', 'batch-rename', 'batch-organize', 'tool-images', 'file-verification', 'disk-usage']) {
    const started = performance.now();
    navigate(path);
    await waitFor('.utility-route > section');
    const body = document.querySelector('#content-body');
    const bareNative = [...body.querySelectorAll('select, progress, input[type="checkbox"]')]
      .filter(el => !el.closest('ui-select, ui-progress, ui-switch, ui-checkbox, ui-stepper, ui-slider, ui-input, ui-textarea, ui-summary-bar'));
    result.push({
      path,
      mountMs: Math.round(performance.now() - started),
      focused: document.activeElement?.className,
      title: document.title,
      width: innerWidth,
      contentWidth: body.clientWidth,
      contentScrollWidth: body.scrollWidth,
      bareNativeCount: bareNative.length,
      text: body.innerText,
    });
    if (path === 'batch-rename') {
      const control = document.querySelector('[data-field="start"]');
      control.value = '27';
      control.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (path === 'tool-images') document.querySelector('[data-number="quality"]').value = '67';
    if (path === 'file-verification') document.querySelector('[data-expected]').value = 'retained-value';
  }
  for (const [path, selector, value] of [
    ['batch-rename', '[data-field="start"]', 27],
    ['tool-images', '[data-number="quality"]', 67],
    ['file-verification', '[data-expected]', 'retained-value'],
  ]) {
    navigate(path);
    await waitFor(selector);
    if (String(document.querySelector(selector)?.value) !== String(value)) throw new Error('State lost: ' + path);
  }
  navigate('home');
  return result;
};
for (const [width, height] of [[1180, 760], [900, 600]]) {
  command('viewport', '--page', page, '--width', String(width), '--height', String(height));
  for (const theme of ['light', 'dark']) {
    command('eval', '--page', page, '--expression', `document.documentElement.setAttribute('data-theme','${theme}')`);
    const response = command('eval', '--page', page, '--expression', `(${expression.toString()})()`);
    const result = typeof response.result === 'string' ? JSON.parse(response.result) : response.result;
    for (const row of result) {
      assert(row.focused?.includes('utility-route'), `${row.path}: route focus`);
      assert.equal(row.bareNativeCount, 0, `${row.path}: bare native controls found`);
      assert(row.contentScrollWidth <= row.contentWidth + 1, `${row.path}: overflow at ${width}x${height}`);
      assert(!row.text.includes('无法加载工具'), `${row.path}: module failed`);
    }
    console.log(JSON.stringify({ width, height, theme, result: result.map(({ text, ...row }) => row) }));
  }
}
