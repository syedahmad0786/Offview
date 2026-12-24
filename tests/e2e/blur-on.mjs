// Studio and exports start with blur off. A suite that checks what blur covers switches it on first, the way the
// person does it in Settings for all recordings. page: any page of the extension.
export const blurOn = (page) => page.evaluate(async () => {
  const { abxSettings } = await chrome.storage.local.get('abxSettings');
  await chrome.storage.local.set({ abxSettings: { ...abxSettings, blur: { ...abxSettings?.blur, enabled: true, chosen: true } } });
});
