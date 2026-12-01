(() => {
  const targetLanguage = document.querySelector("#target-language");
  const scope = document.querySelector("#scope");
  const underline = document.querySelector("#underline");
  const status = document.querySelector("#status");
  const start = document.querySelector("#start");
  const reset = document.querySelector("#reset");
  const retry = document.querySelector("#retry");
  const shortcuts = document.querySelector("#shortcuts");
  const languages = new Set([...targetLanguage.options].map(option => option.value));
  const defaults = { targetLanguage: "zh", scope: "main", underline: true };
  let preferences = {};
  let pageState;
  let target;
  let polling;
  let busy = false;
  let actionSequence = 0;
  let actionInFlight = false;

  shortcuts.addEventListener("click", async () => {
    await chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    window.close();
  });
  void chrome.commands.getAll().then(commands => {
    const shortcut = commands.find(item => item.name === "toggle-translation")?.shortcut;
    shortcuts.textContent = shortcut ? `${shortcut} · 修改快捷键` : "设置翻译快捷键…";
  });

  function renderPreferences() {
    const source = pageState?.active ? pageState : preferences;
    const language = languages.has(source.targetLanguage) ? source.targetLanguage : defaults.targetLanguage;
    const range = source.scope === "all" ? "all" : defaults.scope;
    if (targetLanguage.value !== language) targetLanguage.value = language;
    if (scope.value !== range) scope.value = range;
    underline.checked = preferences.underline !== false;
  }

  function render(state) {
    pageState = state;
    renderPreferences();
    targetLanguage.disabled = scope.disabled = state.active;
    const retryingPassages = state.retrying && !state.preparing;
    const recovering = retryingPassages || state.preparing;
    start.disabled = !state.supported || recovering || (state.active && !state.needsPreparation);
    start.textContent = state.preparing ? "正在准备语言包…" : state.active && state.needsPreparation ? "继续准备语言包" : "翻译此页";
    reset.disabled = !state.active;
    retry.hidden = !state.active || !(state.retryableCount > 0 || retryingPassages);
    retry.disabled = retry.hidden || recovering;
    if (!retry.hidden) retry.textContent = retryingPassages ? "正在重试…" : `重试未完成的 ${state.retryableCount} 处`;
    status.textContent = state.message;
  }

  function unavailable() {
    clearInterval(polling);
    start.disabled = reset.disabled = targetLanguage.disabled = scope.disabled = true;
    retry.hidden = retry.disabled = true;
    status.textContent = "此页无法翻译，请在普通 HTTPS 网页打开。";
  }

  async function command(action = "getState", options = {}) {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: (action, options) => {
        const api = globalThis.__fanyiBilingualPage;
        if (!api || typeof api.getState !== "function") throw new Error("Page disconnected");
        if (action === "start") void api.start(options);
        else if (action === "retry") void api.retryFailed();
        else if (action === "reset") api.reset();
        return api.getState();
      },
      args: [action, options]
    });
    if (!result?.result) throw new Error("Page disconnected");
    return result.result;
  }

  async function sendAction(action, options) {
    if (actionInFlight) return;
    actionInFlight = true;
    actionSequence++;
    start.disabled = retry.disabled = reset.disabled = true;
    try { render(await command(action, options)); }
    catch { unavailable(); }
    finally { actionInFlight = false; }
  }
  start.addEventListener("click", () => sendAction("start", { targetLanguage: targetLanguage.value, scope: scope.value }));
  reset.addEventListener("click", () => sendAction("reset"));
  retry.addEventListener("click", () => sendAction("retry"));

  async function savePreference(key, value) {
    const previous = preferences[key];
    preferences[key] = value;
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
      if (preferences[key] === value) preferences[key] = previous;
      renderPreferences();
      status.textContent = "设置未保存，请重新选择。";
    }
  }

  targetLanguage.addEventListener("change", () => void savePreference("targetLanguage", targetLanguage.value));
  scope.addEventListener("change", () => void savePreference("scope", scope.value));
  underline.addEventListener("change", () => void savePreference("underline", underline.checked));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const key of Object.keys(defaults)) {
      if (changes[key]) preferences[key] = changes[key].newValue ?? defaults[key];
    }
    renderPreferences();
  });

  void (async () => {
    try {
      const stored = await chrome.storage.local.get(defaults).catch(() => defaults);
      preferences = { ...stored, ...preferences };
      renderPreferences();
      underline.disabled = false;
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id == null) throw new Error("No active tab");
      target = { tabId: tab.id };
      const [injected] = await chrome.scripting.executeScript({ target, files: ["page.js"] });
      if (injected.documentId) target.documentIds = [injected.documentId];
      render(await command());
      polling = setInterval(async () => {
        if (busy || actionInFlight) return;
        busy = true;
        const before = actionSequence;
        try {
          const state = await command();
          if (before === actionSequence) render(state);
        } catch { if (before === actionSequence) unavailable(); }
        finally { busy = false; }
      }, 500);
    } catch { unavailable(); }
  })();
  window.addEventListener("pagehide", () => clearInterval(polling));
})();
