(() => {
  const targetLanguage = document.querySelector("#target-language");
  const scope = document.querySelector("#scope");
  const status = document.querySelector("#status");
  const start = document.querySelector("#start");
  const reset = document.querySelector("#reset");
  const shortcuts = document.querySelector("#shortcuts");
  let target;
  let polling;
  let busy = false;

  shortcuts.addEventListener("click", async () => {
    await chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    window.close();
  });
  void chrome.commands.getAll().then(commands => {
    const shortcut = commands.find(item => item.name === "toggle-translation")?.shortcut;
    shortcuts.textContent = shortcut ? `${shortcut} · 修改快捷键` : "设置翻译快捷键…";
  });

  function render(state, initial = false) {
    if (initial) { targetLanguage.value = state.targetLanguage; scope.value = state.scope; }
    targetLanguage.disabled = scope.disabled = state.active;
    start.disabled = !state.supported || (state.active && !state.needsPreparation);
    start.textContent = state.active && state.needsPreparation ? "继续准备语言包" : "翻译此页";
    reset.disabled = !state.active;
    status.textContent = state.message;
  }

  function unavailable() {
    clearInterval(polling);
    start.disabled = reset.disabled = targetLanguage.disabled = scope.disabled = true;
    status.textContent = "此页无法翻译，请在普通 HTTPS 网页打开。";
  }

  async function command(action = "getState", options = {}) {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: (action, options) => {
        const api = globalThis.__fanyiBilingualPage;
        if (!api || typeof api.getState !== "function") throw new Error("Page disconnected");
        if (action === "start") void api.start(options);
        else if (action === "reset") api.reset();
        return api.getState();
      },
      args: [action, options]
    });
    if (!result?.result) throw new Error("Page disconnected");
    return result.result;
  }

  start.addEventListener("click", async () => {
    start.disabled = true;
    try { render(await command("start", { targetLanguage: targetLanguage.value, scope: scope.value })); }
    catch { unavailable(); }
  });
  reset.addEventListener("click", async () => {
    try { render(await command("reset")); }
    catch { unavailable(); }
  });

  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id == null) throw new Error("No active tab");
      target = { tabId: tab.id };
      const [injected] = await chrome.scripting.executeScript({ target, files: ["page.js"] });
      if (injected.documentId) target.documentIds = [injected.documentId];
      render(await command(), true);
      polling = setInterval(async () => {
        if (busy) return;
        busy = true;
        try { render(await command()); }
        catch { unavailable(); }
        finally { busy = false; }
      }, 500);
    } catch { unavailable(); }
  })();
  window.addEventListener("pagehide", () => clearInterval(polling));
})();
