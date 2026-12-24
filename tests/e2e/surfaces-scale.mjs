// node tests/e2e/surfaces-scale.mjs [--out screenshot-directory]
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { measure } from './popup-lib.mjs';

const sizes = [
  ['3840x2160@150', 2560, 1440, 1.5], ['3840x2160@200', 1920, 1080, 2],
  ['2560x1440@100', 2560, 1440, 1], ['2560x1440@125', 2048, 1152, 1.25],
  ['1920x1080@100', 1920, 1080, 1], ['1920x1080@125', 1536, 864, 1.25],
  ['laptop-2576x1408@1.5', 2576, 1408, 1.5],
  ['laptop-2040x1220@1.65', 2040, 1220, 1.65], ['laptop-2244x1342@1.5', 2244, 1342, 1.5],
  // narrow windows: the Studio header must fit from 1280 px up (no sideways scroll)
  ['1280x800@100', 1280, 800, 1], ['1480x900@100', 1480, 900, 1],
];
const popupShots = new Set(['1920x1080@100', '3840x2160@200']);
const studioShots = new Set(['1920x1080@100', '2560x1440@125', 'laptop-2040x1220@1.65']);
const popupWidth = 360;
const outFlag = process.argv.indexOf('--out');
const out = outFlag < 0 ? null : path.resolve(process.argv[outFlag + 1]);
if (out) await mkdir(out, { recursive: true });

function inspectLayout() {
  const select = (s) => [...document.querySelectorAll(s)];
  const id = (el) => el.localName + (el.id ? '#' + el.id : '') + [...el.classList].map((x) => '.' + x).join('') +
    (el.dataset.scope ? `[${el.dataset.scope}]` : '') + (el.dataset.tab ? `[${el.dataset.tab}]` : '');
  const rect = (el) => el.getBoundingClientRect();
  const elements = select('body, body *').filter((el) => (el instanceof HTMLElement || el instanceof SVGSVGElement) && !el.closest('.sr-only, [hidden]') &&
    rect(el).width && rect(el).height && getComputedStyle(el).visibility === 'visible' && el.checkVisibility()); // checkVisibility: not inside a closed <details>
  const controls = elements.filter((el) => el.matches('button, a[href], input, select, textarea, summary, label:has(input), [role="button"], [tabindex="0"]'));
  const boxes = new Map(elements.map((el) => [el, rect(el)]));
  const styles = new Map(elements.map((el) => [el, getComputedStyle(el)]));
  const issues = [];
  const limit = 0.75;
  const root = document.documentElement;
  const intendedYScroll = (el) => el.matches('#picker, .pp-main, .st-count ul');
  const hidden = (value) => value === 'hidden' || value === 'clip';
  const bounded = (value) => hidden(value) || value === 'auto' || value === 'scroll';
  const ellipsis = (el) => styles.get(el)?.textOverflow === 'ellipsis' && !!el.getAttribute('title')?.trim();
  if (root.scrollWidth > root.clientWidth) issues.push(`document overflow ${root.scrollWidth} > ${root.clientWidth}`);
  for (const el of elements) {
    const cs = styles.get(el);
    if (el.clientWidth && bounded(cs.overflowX) && el.scrollWidth > el.clientWidth && !ellipsis(el)) {
      issues.push(`horizontal overflow: ${id(el)} (${el.scrollWidth} > ${el.clientWidth})`);
    }
    const r = boxes.get(el);
    let withinVerticalScroller = false;
    for (let p = el.parentElement; p && boxes.has(p); p = p.parentElement) {
      const ps = styles.get(p);
      const b = boxes.get(p);
      if (intendedYScroll(p) && !hidden(ps.overflowY) && bounded(ps.overflowY)) withinVerticalScroller = true;
      const x = b.left + p.clientLeft;
      const y = b.top + p.clientTop;
      if ((hidden(ps.overflowX) && (r.left < x - limit || r.right > x + p.clientWidth + limit) && !ellipsis(p)) ||
          (!withinVerticalScroller && hidden(ps.overflowY) && (r.top < y - limit || r.bottom > y + p.clientHeight + limit))) {
        issues.push(`clipped: ${id(el)} by ${id(p)}`);
        break;
      }
    }
  }
  const controlBoxes = new Map(controls.map((el) => {
    let { left, right, top, bottom } = boxes.get(el);
    for (let p = el.parentElement; p && boxes.has(p); p = p.parentElement) {
      const ps = styles.get(p);
      const b = boxes.get(p);
      if (bounded(ps.overflowX)) {
        left = Math.max(left, b.left + p.clientLeft);
        right = Math.min(right, b.left + p.clientLeft + p.clientWidth);
      }
      if (bounded(ps.overflowY)) {
        top = Math.max(top, b.top + p.clientTop);
        bottom = Math.min(bottom, b.top + p.clientTop + p.clientHeight);
      }
    }
    return [el, { left, right, top, bottom }];
  }));
  for (const [i, a] of controls.entries()) {
    const ar = controlBoxes.get(a);
    for (const b of controls.slice(i + 1)) {
      if (a.contains(b) || b.contains(a)) continue;
      const br = controlBoxes.get(b);
      if (Math.min(ar.right, br.right) - Math.max(ar.left, br.left) > limit &&
          Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top) > limit) {
        issues.push(`overlap: ${id(a)} and ${id(b)}`);
      }
    }
  }
  return [...new Set(issues)];
}

async function keyboardIssues(page) {
  const visited = new Set(), issues = [];
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const renderRing = (node) => {
        if (!node) return false;
        const cs = getComputedStyle(node);
        return Number(cs.opacity) > 0 && ((cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) ||
          (cs.boxShadow !== 'none' && cs.boxShadow !== window.scaleUnfocusedShadows.get(node)));
      };
      const r = el.getBoundingClientRect();
      const reached = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return {
        key: [...document.querySelectorAll('*')].indexOf(el),
        label: el.id || el.dataset.tab || el.ariaLabel || el.textContent.trim().slice(0, 35) || el.className,
        visible: reached && (el.contains(reached) || (el.type === 'checkbox' && el.parentElement.contains(reached))),
        ring: el.matches(':focus-visible') && (renderRing(el) || renderRing(el.nextElementSibling) || renderRing(el.closest('.sc,.st-pack,.st-q'))),
      };
    });
    if (!stop || visited.has(stop.key)) break;
    visited.add(stop.key);
    if (!stop.ring || !stop.visible) issues.push(`focus: ${stop.label} (${stop.ring ? 'obscured' : 'no ring'})`);
  }
  if (!visited.size) issues.push('focus: Tab did not reach any control');
  return { issues, stops: visited.size };
}

async function layoutAndFocus(page) {
  const layout = await page.evaluate(inspectLayout);
  await page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus({ preventScroll: true });
    for (const el of document.querySelectorAll('body *')) {
      if (el instanceof HTMLElement) window.scaleUnfocusedShadows.set(el, getComputedStyle(el).boxShadow);
    }
  });
  const focus = await keyboardIssues(page);
  return { issues: [...layout, ...focus.issues], stops: focus.stops };
}

const mock = spawn(process.execPath, [fileURLToPath(new URL('./pages.mjs', import.meta.url)), '--serve', '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
let total = 0, cases = 0;
function report(size, name, issues, stops) {
  cases++;
  total += issues.length;
  console.log(`${size} ${name}: ${issues.length} issue(s) · ${stops} Tab stops`);
  for (const issue of issues) console.log('  ' + issue);
}

try {
  const [portLine] = await Promise.race([
    once(mock.stdout, 'data'),
    once(mock, 'exit').then(([code]) => { throw new Error(`Mock server exited (${code})`); }),
  ]);
  const base = portLine.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  for (const [size, width, height, dpr] of sizes) {
    const physical = `${Math.round(width * dpr)},${Math.round(height * dpr)}`;
    const browser = await chromium.launch({
      channel: 'chromium',
      args: [`--window-size=${physical}`, `--screen-info={0,0 ${physical.replace(',', 'x')}}`],
    });
    try {
      const context = await browser.newContext({
        viewport: { width, height }, screen: { width, height }, deviceScaleFactor: dpr, reducedMotion: 'reduce',
      });
      await context.addInitScript(() => { window.scaleUnfocusedShadows = new WeakMap(); });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      const shell = [];
      for (const surface of ['library', 'settings']) {
        await page.goto(`${base}${surface}.html?mock=idle`);
        await page.waitForSelector(surface === 'library' ? '.sc-link' : '#terms-list .st-chip', { state: 'attached' });
        await page.evaluate(() => document.fonts.ready);
        const metrics = await page.evaluate(() => ({
          viewport: [innerWidth, innerHeight, devicePixelRatio],
          shell: [...document.querySelectorAll('.shell,.shell-brand,.shell-nav,.shell-link')].map((el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return [x, y, width, height].map((n) => Math.round(n * 100) / 100);
          }),
        }));
        const { viewport } = metrics;
        const issues = [];
        if (viewport[0] !== width || viewport[1] !== height || Math.abs(viewport[2] - dpr) > 0.001) issues.push(`wrong viewport ${viewport}`);
        if (metrics.shell.length < 4) issues.push('missing Studio shell controls');
        shell.push(metrics.shell);
        if (shell.length === 2 && JSON.stringify(shell[0]) !== JSON.stringify(shell[1])) issues.push('Studio shell header/nav position differs from library');
        if (out && studioShots.has(size)) await page.screenshot({ path: path.join(out, `${surface}-${size}.png`) });
        const audit = await layoutAndFocus(page);
        report(size, surface, [...issues, ...audit.issues, ...errors.splice(0)], audit.stops);
      }
      for (const w of [popupWidth, popupWidth * 1.5, popupWidth * 2]) {
        await page.setViewportSize({ width: w, height: 600 });
        for (const state of ['all', 'choose', 'recording']) {
          for (const recent of [0, 3]) {
            await page.goto(`${base}popup.html?mock=${state === 'recording' ? 'recording' : 'idle'}&windows=3&recent=${recent}`);
            await page.waitForSelector('body.is-ready');
            if (state === 'choose') {
              await page.locator('[data-scope=tabs]').click();
              await page.waitForSelector('.pp-tab');
            }
            await page.evaluate(() => document.fonts.ready);
            const shot = async (suffix = '') => {
              if (out && popupShots.has(size) && (w === popupWidth || (state === 'choose' && recent === 3 && !suffix))) {
                await page.screenshot({ path: path.join(out, `popup-${size}-${w}-${state}-${recent}${suffix}.png`) });
              }
            };
            await shot();
            const bounds = await page.evaluate(measure);
            const issues = [];
            if (bounds.w !== w || Math.abs(bounds.dpr - dpr) > 0.001) issues.push(`wrong popup size/DPR ${bounds.w}@${bounds.dpr}`);
            if (bounds.gapRight) issues.push(`popup dead band: right ${bounds.gapRight}`);
            if (bounds.mainOver > 1) issues.push(`popup main needs to scroll ${bounds.mainOver}px`);
            const ctaGap = await page.locator('.pp-cta').evaluate((row) => row.getBoundingClientRect().right - row.lastElementChild.getBoundingClientRect().right);
            if (Math.abs(ctaGap) > 1) issues.push(`actions leave ${ctaGap}px of popup width unused`);
            if (bounds.cut.length) issues.push(`popup hides sections to fit: ${bounds.cut.join(', ')}`);
            const verify = (ok, message) => { if (!ok) issues.push(message); };
            verify(await page.locator('#recent-block').isVisible(), 'recent recordings section hidden');
            verify(await page.locator('.pp-ri:visible').count() === recent, `expected ${recent} visible recent recordings`);
            if (!recent) verify(await page.locator('.pp-none').isVisible(), 'missing recent empty state');
            if (recent && await page.locator('.pp-ri').first().isVisible()) {
              verify(await page.locator('.pp-ri').first().locator('.pp-ri-fav .pp-fav').count() === 5 &&
                await page.locator('.pp-ri').first().locator('.pp-fav-more').allTextContents().then((text) => text[0] === '+7'),
              'first recent recording must show five favicons and +7 remaining tabs');
            }
            if (state === 'all') verify(await page.locator('[data-scope=all]').getAttribute('aria-checked') === 'true', 'All tabs scope not selected');
            if (state === 'choose') {
              verify(await page.locator('.pp-win').count() === 3 && await page.locator('.pp-tab').count() >= 12, 'incomplete three-window tab checklist');
              verify(await page.locator('.pp-win').last().locator('.pp-window-favs .pp-fav').count() === 5 &&
                await page.locator('.pp-win').last().locator('.pp-fav-more').allTextContents().then((text) => text[0] === '+1'),
              'window summary must show five favicons and +1 remaining tab');
              const first = page.locator('.pp-tab input:enabled').first();
              await first.press('Space');
              verify(!(await first.isChecked()) && await first.evaluate((el) => el === document.activeElement && el.matches(':focus-visible')),
                'unchecking a tab with Space must keep keyboard focus on the checkbox');
            }
            if (state === 'recording') {
              verify(await page.locator('.pp-cell:visible').count() === 4 && /Stop/.test(await page.locator('#toggle').innerText()), 'missing live stats or Stop');
              const toggle = page.locator('#tab-scope');
              verify(/Remove tab/.test(await toggle.innerText()), 'missing Remove tab');
              await toggle.click();
              await toggle.filter({ hasText: 'Add tab' }).waitFor();
              await shot('-add-tab');
              issues.push(...(await page.evaluate(inspectLayout)).map((issue) => 'add-tab: ' + issue));
              await toggle.click();
              await toggle.filter({ hasText: 'Remove tab' }).waitFor();
              await page.evaluate(() => { document.activeElement?.blur(); document.getElementById('main').scrollTop = 0; });
            }
            const audit = await layoutAndFocus(page);
            report(size, `popup/${w}/${state}/${recent}-recent`, [...issues, ...audit.issues, ...errors.splice(0)], audit.stops);
          }
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  mock.kill();
}
console.log(`TOTAL ${total} issues across ${cases} cases`);
process.exitCode = total ? 1 : 0;
