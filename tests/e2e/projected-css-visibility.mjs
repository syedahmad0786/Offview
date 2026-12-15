import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import '../../extension/shared/styles.js';
import { projectCss } from '../../extension/agent/export.js';

const cases = [
  ['quoted opening parenthesis', false, '[title="("],nav{display:none}'],
  ['quoted closing bracket', true, "nav{display:none}[title=']'],nav{display:block}"],
  ['escaped quote', false, String.raw`[title="\"("],nav{display:none}`],
  ['escaped parenthesis', false, String.raw`.discarded\(,nav{display:none}`],
  ['escaped comma is not a sibling', true, String.raw`.discarded\,nav{display:none}`],
  ['quoted opening brace', false, '[title="{"],nav{display:none}'],
  ['escaped opening brace', false, String.raw`.discarded\{,nav{display:none}`],
  ['quoted closing brace inside media', false, '@media screen{[title="}"],nav{display:none}}'],
  ['quoted comment opener', false, '[title="/*"],nav{display:none}'],
  ['an invalid selector is not an at-rule', true, 'discarded; nav{display:none}'],
  ['real comments do not affect nesting', false, '/* " [ */nav/* } */{display:none}'],
  ['nested selector list', false, ':is(nav,main:not(.unused)){display:none}'],
  ['mixed order restores content', true, '@layer base, theme.dark, components;',
    '@layer components{nav{display:block}}@layer base{nav{display:none}}'],
  ['mixed order hides content', false, '@layer base, theme.dark, components;',
    '@layer components{nav{display:none}}@layer base{nav{display:block}}'],
  ['imported sublayer', false, globalThis.ABX.styles.wrap('nav{display:none}', 'layer(theme.dark)')],
  ['nested and dotted layers agree', true, '@layer theme.low,theme.high;',
    '@layer theme.high{nav{display:block}}@layer theme{@layer low{nav{display:none}}}'],
  ['parent beats sublayer', false, '@layer theme{nav{display:none}}@layer theme.dark{nav{display:block}}'],
  ['invalid sublayer stays inert', true, '@layer theme.-3a{nav{display:none}}'],
];

const browser = await chromium.launch({ channel: 'chromium', args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  const page = await browser.newPage();
  const visible = sheets => page.evaluate(css => {
    document.head.replaceChildren();
    document.body.innerHTML = '<nav>Release notes</nav>';
    for (const text of css) {
      const style = document.createElement('style');
      style.textContent = text;
      document.head.append(style);
    }
    return document.querySelector('nav').offsetHeight > 0;
  }, sheets);
  const failures = [];
  for (const [label, expected, ...sheets] of cases) {
    const names = new Map();
    const name = key => { if (!names.has(key)) names.set(key, 'e' + names.size); return names.get(key); };
    const projected = sheets.map(sheet => projectCss(sheet, name, true));
    assert.doesNotMatch(projected.join(''), /title|discarded|theme|dark|components|unused/);
    assert.equal(await visible(sheets), expected, `source: ${label}`);
    if (await visible(projected) !== expected) failures.push(label);
  }
  assert.deepEqual(failures, []);
  console.log(`PASS: ${cases.length} projected visibility cases match Chromium`);
} finally { await browser.close(); }
