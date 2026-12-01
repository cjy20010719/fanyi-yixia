const pendingTabs = new Set();

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-translation") void toggleTranslation(tab);
});

async function toggleTranslation(tab) {
  let tabId;
  let locked = false;
  try {
    tabId = tab?.id ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
    if (tabId == null || pendingTabs.has(tabId)) return;
    pendingTabs.add(tabId);
    locked = true;
    const target = { tabId };
    const defaults = { targetLanguage: "zh", scope: "main" };
    const [[injected], preferences] = await Promise.all([
      chrome.scripting.executeScript({ target, files: ["page.js"] }),
      chrome.storage.local.get(defaults).catch(() => defaults)
    ]);
    // Pin the toggle to the document that was injected, even if this tab navigates meanwhile.
    if (injected.documentId) target.documentIds = [injected.documentId];
    await chrome.scripting.executeScript({
      target,
      func: options => {
        const api = globalThis.__fanyiBilingualPage;
        const state = api.getState();
        if (!state.supported) throw new Error("Local translation unavailable");
        if (state.active) api.reset();
        else void api.start(options);
      },
      args: [preferences]
    });
  } catch {
    // The popup explains unsupported pages without injecting an overlay into the website.
    try { await chrome.action.openPopup(); } catch { /* Chrome may have lost focus. */ }
  } finally {
    if (locked) pendingTabs.delete(tabId);
  }
}
