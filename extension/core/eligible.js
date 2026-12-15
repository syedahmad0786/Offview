import '../shared/privacy.js';

const tabUrl = (tab) => tab?.url || tab?.pendingUrl || '';

export function isWebTab(tab) {
  return /^https?:/i.test(tabUrl(tab));
}

export function isEligibleTab(tab, settings) {
  return isWebTab(tab) && !globalThis.ABX.privacy.excludedBy(tabUrl(tab), settings);
}
