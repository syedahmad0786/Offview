const send = share => chrome.runtime.sendMessage({ share }).catch(() => null);

export async function chooseShare(appId) {
  try {
    const url = 'screen/share.html';
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!existing.length) {
      await chrome.offscreen.createDocument({ url, reasons: ['DISPLAY_MEDIA', 'WORKERS'],
        justification: 'Keep the window you share available to Offview recordings until you stop sharing.' });
    } else if (existing[0].documentUrl !== chrome.runtime.getURL(url)) {
      return { error: 'Offview is rendering a video or preview. Try sharing again when it finishes.' };
    }
    return await chrome.runtime.sendMessage({ share: 'pick', appId });
  } catch {
    return { error: 'Screen sharing is unavailable. You can still record pages.' };
  }
}

export function mountShareControl(button, text, panel = false) {
  let busy = false;
  const warning = document.getElementById('window-recorder-note');
  const pickerText = warning?.textContent;
  async function refresh(error) {
    const [state, helper] = await Promise.all([send('state'), chrome.runtime.sendMessage({ cmd: 'screen.native' }).catch(() => null)]);
    const native = helper?.enabled && helper?.available;
    const on = !!state?.armed || !!state?.apps || !!native;
    const name = state?.surface === 'window' ? 'Window' : 'Screen';
    const active = state?.live?.length > 0;
    const status = native ? (helper.active ? 'Recording window video' : helper.failure ? 'Window capture interrupted' : 'Window video enabled')
      : on ? (active ? 'Recording ' + (state.apps ? 'shared windows' : name.toLowerCase()) : name + ' armed for this session')
      : state?.picking ? 'Choose the Aside window' : 'Screen not armed';
    button.disabled = busy || (!on && !!state?.picking);
    button.textContent = native ? 'Turn off window video' : on ? 'Stop sharing' : 'Share for personal recordings';
    if (warning) warning.textContent = native
      ? 'Agents record background tabs unless window video is requested. The helper records and exports everything visible in a captured window, including what you type, without automatic blur.'
      : pickerText;
    button.dataset.native = String(!!native);
    button.dataset.armed = String(on);
    if (!panel) {
      button.hidden = !on;
      button.classList.toggle('hidden', !on);
    }
    text.textContent = error || (panel || on ? status : status + '. Share the Aside window from the Offview panel.');
  }
  button.addEventListener('click', async () => {
    if (busy) return;
    busy = button.disabled = true;
    const releasing = button.dataset.armed === 'true';
    if (button.dataset.native === 'true') await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { windowVideo: false } }).catch(() => {});
    const result = releasing ? await send('release') : await chooseShare();
    busy = false;
    await refresh(result?.error);
  });
  chrome.runtime.onMessage.addListener(m => { if (m?.screenChanged) refresh(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  return refresh();
}
