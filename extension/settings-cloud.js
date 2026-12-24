import { BRIDGE_KEY } from './agent/protocol.js';
import { callCloud } from './core/cloud-upload.js';

const $ = name => document.getElementById('cloud-' + name);
const dialog = document.getElementById('cloud');
let busy = false;

async function update(op = 'status', args) {
  if (busy) return;
  busy = true;
  const buttons = dialog.querySelectorAll('button:not(#cloud-close)');
  for (const button of buttons) button.disabled = true;
  try {
    const result = await callCloud(op, args);
    if (op === 'library') {
      await chrome.tabs.create({ url: result.library });
      return;
    }
    const label = { revoked: ' · revoked', offline: ' · not verified', unverified: ' · not verified' }[result.state] || '';
    $('state').textContent = result.origin ? 'Paired with ' + result.origin + (result.render === false ? ' · storage only' : '') + label : 'Local only';
    $('pair').hidden = !!result.origin;
    $('actions').hidden = !result.origin;
    $('open').hidden = result.state === 'revoked';
    $('status').textContent = result.revoked === false ? 'Disconnected locally. The Worker could not confirm revocation. Remove this device in D1.' :
      result.origin && result.state === 'revoked' ? 'Your Worker no longer accepts this device: it was revoked or the Worker was recreated. Disconnect device, then pair again with a new code.' :
      result.origin && result.state === 'offline' ? 'Could not reach your Worker to check this device. The pairing is kept; check your connection and open this again.' :
      result.origin && result.state === 'unverified' ? 'Your Worker is too old to confirm this device. Run offview cloud setup to update it.' :
      result.origin ? 'Library and download links expire after five minutes.' + (result.render === false ? ' Cloud rendering is not deployed on this Worker.' : '') :
      'Run offview cloud setup with your own Cloudflare account, or use a code from your Worker. Restart MCP clients after pairing.';
  } catch (e) {
    $('status').textContent = e.message;
    if (op === 'status' || op === 'refresh') {
      $('state').textContent = 'Local bridge unavailable';
      $('pair').hidden = $('actions').hidden = true;
    }
  } finally {
    busy = false;
    for (const button of buttons) button.disabled = false;
  }
}

function open() {
  if (!dialog.querySelector('form')) {
    dialog.append(dialog.querySelector('template').content.cloneNode(true));
    $('pair').onsubmit = e => {
      e.preventDefault();
      const code = $('code').value.trim();
      $('code').value = '';
      void update('pair', { endpoint: $('endpoint').value.trim(), code });
    };
    $('open').onclick = () => update('library');
    $('disconnect').onclick = () => update('disconnect');
    $('close').onclick = () => dialog.close();
    dialog.onclose = () => { $('code').value = ''; };
  }
  dialog.showModal();
  void update('refresh');
}
$('settings').onclick = e => {
  e.preventDefault();
  open();
};
chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[BRIDGE_KEY];
  if (dialog.open && area === 'session' && change && change.oldValue?.state !== change.newValue?.state) void update();
});
if (location.hash === '#cloud') open();
