import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeLabel, navStep, navLabel, createNavDeduper } from '../extension/core/routes.js';

const L = (u) => routeLabel(u).label;
const G = 'https://mail.google.com/mail/u/0/';

test('Gmail hash routes', () => {
  assert.equal(L(G + '#inbox'), 'Went to Gmail Inbox');
  assert.equal(L(G), 'Went to Gmail Inbox');
  assert.equal(L(G + '#sent'), 'Went to Gmail Sent');
  assert.equal(L(G + '#drafts'), 'Went to Gmail Drafts');
  assert.equal(L(G + '#starred'), 'Went to Gmail Starred');
  assert.equal(L(G + '#snoozed'), 'Went to Gmail Snoozed');
  assert.equal(L(G + '#scheduled'), 'Went to Gmail Scheduled');
  assert.equal(L(G + '#spam'), 'Went to Gmail Spam');
  assert.equal(L(G + '#trash'), 'Went to Gmail Trash');
  assert.equal(L(G + '#all'), 'Went to Gmail All mail');
  assert.equal(L(G + '#label/Clients%2FAcme'), 'Went to a Gmail label');
  assert.equal(L(G + '#search/invoice+from%3Aacme'), 'Searched Gmail');
  assert.equal(L(G + '#inbox/FMfcgzQXJWfKjkPnKGTXQhLRvrxNbQsX'), 'Opened an email in Gmail');
  assert.equal(L(G + '#inbox?compose=new'), 'Opened compose in Gmail');
  assert.equal(L(G + '?compose=new'), 'Opened compose in Gmail');
  for (const u of [G + '#search/invoice+from%3Aacme', G + '#label/Clients%2FAcme', G + '#inbox/FMfcgzQXJWfKjkPnKGTXQhLRvrxNbQsX']) {
    const s = JSON.stringify(routeLabel(u));
    assert.ok(!/invoice|acme|Clients|FMfcg/i.test(s), s);
  }
});

test('GoHighLevel sections, with no ids', () => {
  const B = 'https://app.gohighlevel.com/v2/location/AbC123xYz/';
  assert.equal(L(B + 'contacts/smart_list/All'), 'Went to Contacts in GoHighLevel');
  assert.equal(L(B + 'contacts/detail/9f8e7d6c5b'), 'Opened a contact in GoHighLevel');
  assert.equal(L(B + 'conversations/conversations'), 'Went to Conversations in GoHighLevel');
  assert.equal(L(B + 'conversations/conversations/xyz987'), 'Opened a conversation in GoHighLevel');
  assert.equal(L(B + 'opportunities/list'), 'Went to Opportunities in GoHighLevel');
  assert.equal(L(B + 'calendars/view'), 'Went to Calendars in GoHighLevel');
  assert.equal(L(B + 'automation/workflows'), 'Went to Workflows in GoHighLevel');
  assert.equal(L(B + 'marketing/social-planner'), 'Went to Marketing in GoHighLevel');
  assert.equal(L(B + 'funnels-websites/funnels'), 'Went to Sites in GoHighLevel');
  assert.equal(L(B + 'payments/invoices'), 'Went to Payments in GoHighLevel');
  assert.equal(L(B + 'reporting/reports'), 'Went to Reporting in GoHighLevel');
  assert.equal(L(B + 'settings/company'), 'Went to Settings in GoHighLevel');
  assert.equal(L(B + 'dashboard'), 'Went to Dashboard in GoHighLevel');
  assert.equal(L(B + 'launchpad'), 'Went to Launchpad in GoHighLevel');
  // white-label domain recognised by its path shape
  assert.equal(L('https://crm.myagency.com/v2/location/Q1w2E3/contacts/'), 'Went to Contacts in GoHighLevel');
  assert.ok(!/AbC123|9f8e7d/.test(JSON.stringify(routeLabel(B + 'contacts/detail/9f8e7d6c5b'))));
});

test('Meta Ads Manager, Slack, Google Docs/Sheets, Skool, LinkedIn', () => {
  assert.equal(L('https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=123&business_id=9'), 'Went to Meta Ads Campaigns');
  assert.equal(L('https://adsmanager.facebook.com/adsmanager/manage/adsets?act=123'), 'Went to Meta Ads Ad sets');
  assert.equal(L('https://business.facebook.com/adsmanager/manage/ads?act=1'), 'Went to Meta Ads Ads');
  assert.equal(L('https://app.slack.com/client/T0123/C0456'), 'Opened a Slack channel');
  assert.equal(L('https://app.slack.com/client/T0123/D0789'), 'Opened a Slack DM');
  assert.equal(L('https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0'), 'Opened a Google Sheet');
  assert.equal(L('https://docs.google.com/document/d/1AbC/edit'), 'Opened a Google Doc');
  assert.equal(L('https://www.skool.com/ai-automation/classroom'), 'Went to Skool classroom');
  assert.equal(L('https://www.skool.com/ai-automation'), 'Went to a Skool community');
  assert.equal(L('https://www.linkedin.com/in/some-person-123/'), 'Opened a LinkedIn profile');
  assert.equal(L('https://www.linkedin.com/feed/'), 'Went to LinkedIn feed');
  assert.equal(L('https://www.linkedin.com/search/results/all/?keywords=secret'), 'Searched LinkedIn');
  assert.equal(L('https://www.linkedin.com/messaging/thread/2-abc/'), 'Went to LinkedIn messaging');
});

test('generic: host + short path, no query, no ids', () => {
  assert.equal(L('https://www.example.com/'), 'Went to example.com');
  assert.equal(L('https://example.com/docs/guide/intro?q=secret#x'), 'Went to example.com/docs/guide');
  assert.equal(L('https://shop.example.com/orders/123456/items'), 'Went to shop.example.com/orders');
  assert.equal(L('https://x.io/u/3f2a9c1e-4b5d-4e6f-8a7b-9c0d1e2f3a4b'), 'Went to x.io/u');
  assert.equal(L('https://x.io/people/tovan@example.com'), 'Went to x.io/people');
  assert.ok(L('https://averyveryveryverylonghostname.example.com/section-name/another-long-section').length <= 'Went to '.length + 40);
  assert.equal(L('https://app.example.com/#/contacts/12345'), 'Went to app.example.com#contacts');
  assert.equal(L('https://app.example.com/home#!/settings'), 'Went to app.example.com/home#settings');
  assert.equal(L('https://example.com/docs#section-2'), 'Went to example.com/docs#section-2');
  assert.equal(L('https://example.com/docs#a1b2c3d4e5f6a7b8'), 'Went to example.com/docs');
  assert.equal(routeLabel('chrome://newtab/'), null);
});

test('navStep and navLabel', () => {
  const s = navStep(G + '#sent', 'spa');
  assert.deepEqual(s, { kind: 'spa', verb: 'Went to', target: 'Gmail Sent', context: 'Gmail', label: 'Went to Gmail Sent' });
  assert.equal(navStep('https://example.com/a', 'nav').kind, 'nav');
  assert.equal(navLabel(G + '#inbox', 'spa'), 'Went to Gmail Inbox');
  assert.equal(navLabel('about:blank', 'nav'), '');
});

test('a malformed navigation path keeps its safe prefix without copying the undecodable segment', () => {
  for (const suffix of ['%', '%E0%A4%A', 'private%40label%ZZ']) {
    assert.equal(navLabel('https://example.test/orders/' + suffix + '?token=fixture', 'nav'), 'Went to example.test/orders');
  }
});

test('dedupe: same document and URL within 2 s, not distinct URLs or documents', () => {
  const d = createNavDeduper(2000);
  const u = G + '#inbox';
  assert.equal(d.accept(1, u, 'doc1', 1000), true);
  assert.equal(d.accept(1, u, 'doc1', 1500), false);
  assert.equal(d.accept(1, u, 'doc1', 2500), false);
  assert.equal(d.accept(2, u, 'doc2', 1600), true);
  assert.equal(d.accept(1, G + '#inbox/abc', 'doc1', 2600), true);
  assert.equal(d.accept(1, G + '#inbox/def', 'doc1', 3000), true);
  assert.equal(d.accept(1, G + '#inbox/def', 'doc3', 3100), true);
  assert.equal(d.accept(1, G + '#inbox/def', 'doc3', 6000), true);
});
