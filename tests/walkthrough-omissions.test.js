import test from 'node:test';
import assert from 'node:assert/strict';
import { walkthroughOmission } from '../extension/agent/walkthrough-omissions.js';

const clip = (lane, site, outFromMs, outToMs) => ({ lane, site, outFromMs, outToMs });
const first = clip(1, 'index.test', 1000, 5000);
const article = [clip(2, 'story.test', 6000, 7533), clip(2, 'story.test', 7533, 9800)];
const missing = { lane: 2, outFromMs: 6000, outToMs: 9800 };
const loss = { omittedMs: 3800, omitted: [missing] };

test('one continuous omission can cover every selected clip of a site', () => {
  const notice = walkthroughOmission([first, ...article], loss);
  assert.match(notice, /3\.8 seconds of page footage/);
  assert.match(notice, /every selected scene from one site/);
  assert.doesNotMatch(notice, /story|index|\.test|lane|6000|9800/);
});

test('partial coverage, repeats on other tabs, and a different lane at the same time are not entire sources', () => {
  for (const [clips, result] of [
    [[first, ...article], { omittedMs: 1533, omitted: [{ ...missing, outToMs: 7533 }] }],
    [[first, ...article, clip(3, 'story.test', 10000, 14000)], loss],
    [[first, ...article], { ...loss, omitted: [{ ...missing, lane: 1 }] }],
    [[first, clip(2, null, 6000, 9800)], loss],
    [[first, clip(2, 'Recorded site', 6000, 9800)], loss],
  ]) {
    const text = walkthroughOmission(clips, result);
    assert.match(text, /missing .* page footage/);
    assert.doesNotMatch(text, /every|site/);
  }
});

test('mixed loss counts only the site that is absent throughout the selected output', () => {
  const note = walkthroughOmission([first, ...article], {
    omittedMs: 4800, omitted: [{ lane: 1, outFromMs: 1100, outToMs: 2100 }, missing],
  });
  assert.match(note, /4\.8 seconds of page footage/);
  assert.match(note, /every selected scene from one site/);
});

test('one omitted frame is not rounded to zero, and masks, holds and gaps are not omissions', () => {
  const sample = { omittedMs: 33, omitted: [{ ...missing, outToMs: 6033 }] };
  assert.match(walkthroughOmission(article, sample), /33 ms/);
  assert.equal(walkthroughOmission(article, { omittedMs: 0, omitted: [], maskedFrames: 57, held: [missing], gaps: [missing] }), '');
});
