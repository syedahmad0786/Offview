import { HOST_NAME } from './agent/protocol.js';
import { studioSkill } from './core/studio-sop.js';
import { makeZipBlob } from './core/zip.js';
import { icon } from './ui/icons.js';
import { skillEditPrompt } from './viewer-ai-edit.js';

function saveFolder(skill) {
  if (location.protocol !== 'chrome-extension:' || !chrome.runtime.connectNative) return null;
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    const finish = result => {
      clearTimeout(timer);
      port.disconnect();
      if (result?.ok === false) reject(new Error(result.message || 'Could not save the skill.'));
      else resolve(result);
    };
    const timer = setTimeout(() => finish(null), 12000);
    port.onMessage.addListener(message => {
      if (message?.type === 'skill-export') finish(message);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      clearTimeout(timer);
      resolve(null);
    });
    port.postMessage({ type: 'skill-export', skill });
  });
}

function showSkill(skill, saved, toast) {
  const dialog = document.createElement('dialog');
  dialog.className = 'dlg skill-draft';
  dialog.setAttribute('aria-labelledby', 'skillTitle');
  dialog.innerHTML = `
    <header class="dlg-head"><h2 id="skillTitle">${saved ? 'Skill saved' : 'Skill ZIP requested'}</h2>
      <button class="btn btn-ghost btn-icon" data-dismiss aria-label="Close">${icon('x', 16)}</button></header>
    <div class="dlg-body">
      <div class="skill-file">${icon('folder-open', 18)}<div><b>SKILL.md</b><span class="mono"></span></div></div>
      <p>${saved ? 'Review the steps before installing this skill.' : 'The local bridge didn’t answer. Unzip the download to get the skill folder.'} Nothing was installed.</p>
      <details><summary>${skill.steps} steps · ${skill.checks} checks · View draft</summary><pre></pre></details>
      <div data-edit-fields hidden>
        <label for="skillRequest">How should your agent polish this skill?</label>
        <textarea id="skillRequest" rows="2" maxlength="500">Clarify the steps and checks so I can repeat this task with new inputs.</textarea>
        <label class="skill-ok"><input type="checkbox"> <span>Include this redacted draft in the prompt. Pasting it sends the draft to my agent, not the recording.</span></label>
      </div>
    </div>
    <footer class="dlg-foot">
      <button class="btn" data-polish>${icon('sparkles', 15)}Edit with AI</button>
      <button class="btn btn-primary" data-done>Done</button>
      <button class="btn btn-primary" data-prompt hidden disabled>${icon('copy', 15)}Copy prompt</button>
    </footer>`;
  const find = selector => dialog.querySelector(selector);
  find('.mono').textContent = saved?.folder || skill.name + '.zip';
  find('pre').textContent = skill.markdown;
  const fields = find('[data-edit-fields]'), edit = find('[data-polish]'), copy = find('[data-prompt]');
  const input = find('textarea'), allow = find('input');
  find('[data-dismiss]').onclick = find('[data-done]').onclick = () => dialog.close();
  edit.onclick = () => {
    fields.hidden = copy.hidden = !fields.hidden;
    find('[data-done]').hidden = !fields.hidden;
    edit.textContent = fields.hidden ? 'Edit with AI' : 'Cancel';
    allow.checked = false;
    copy.disabled = true;
    if (!fields.hidden) input.focus();
  };
  fields.oninput = () => { copy.disabled = !allow.checked || !input.value.trim(); };
  copy.onclick = async () => {
    if (fields.hidden || !allow.checked || !input.value.trim()) return;
    try {
      await navigator.clipboard.writeText(skillEditPrompt(input.value.trim(), skill.markdown));
      dialog.close();
      toast('Prompt copied. Paste it into your agent to polish the skill.', 'copy');
    } catch { toast('Clipboard access is blocked. Copy the draft manually.', 'triangle-alert'); }
  };
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

export async function exportSkill(state, { opts, covered, settings, range, isPrivate, download, toast }) {
  const skill = await studioSkill(state, opts, { covered, settings, range, isPrivate, D: globalThis.ABX?.detect });
  const saved = await saveFolder(skill);
  if (!saved) download(makeZipBlob([{ name: `${skill.name}/SKILL.md`, data: skill.markdown }]), skill.name + '.zip');
  showSkill(skill, saved, toast);
}
