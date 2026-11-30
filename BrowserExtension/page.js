(() => {
  const instanceKey = "__fanyiBilingualPage";
  const apiVersion = 8;
  if (globalThis[instanceKey]?.version === apiVersion) return;
  // Chrome can retain old content-script tasks across an extension reload while replacing
  // their isolated global object. A document event reaches those tasks so they can abort.
  document.dispatchEvent(new Event("fanyi-bilingual-stop"));
  // Upgrade already-open tabs by restoring old in-place translations first.
  globalThis[instanceKey]?.reset?.();
  if (typeof globalThis[instanceKey] === "function" && document.querySelector('[data-fanyi-translation="panel"]')) {
    globalThis[instanceKey]();
  }
  // Remove page overlays left by the earlier floating-panel implementation.
  for (const old of document.querySelectorAll("[data-fanyi-translation]")) old.remove();
  const marker = "data-fanyi-translation";
  const tiktokCommentSelector = '[data-e2e="comment-level-1"],[data-e2e="comment-level-2"]';
  const commentSelector = "ytd-comment-view-model #content-text,ytd-comment-renderer #content-text," + tiktokCommentSelector;
  const commentAuthorSelector = '[data-e2e="comment-username-1"],[data-e2e="comment-username-2"]';
  const readingSelector = commentSelector + ",ytd-watch-metadata h1,ytd-watch-metadata #attributed-snippet-text";
  const proseSelector = "h1,h2,h3,h4,h5,h6,p,blockquote,[role=paragraph],[data-testid=tweetText]," + readingSelector;
  const blockSelector = "h1,h2,h3,h4,h5,h6,p,li,dt,dd,figcaption,blockquote,td,th,div,section,article,main,header,footer,aside,nav,figure,summary,[role=paragraph]," + readingSelector;
  const excluded = "form,button,pre,script,style,textarea,input,select,summary,[contenteditable],[hidden],[aria-hidden=true],[role=navigation],[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=combobox],[role=slider]," + commentAuthorSelector;
  const languages = ["zh", "zh-Hant", "en", "ja", "ko", "fr", "de", "es", "pt", "it", "ru", "vi", "th", "ar", "bg", "bn", "cs", "da", "el", "fi", "he", "hi", "hr", "hu", "id", "kn", "lt", "mr", "nl", "no", "pl", "ro", "sk", "sl", "sv", "ta", "te", "tr", "uk"];
  const textExcluded = "form,pre,script,style,textarea,input,select,svg,math,[contenteditable],[hidden],[aria-hidden=true],[role=textbox]," + commentAuthorSelector;
  const controls = "button,a,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=link],summary";
  const overlaySelector = "dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[popover]:popover-open,tp-yt-paper-dialog,yt-dialog-view-model,ytd-engagement-panel-section-list-renderer[visibility=ENGAGEMENT_PANEL_VISIBILITY_EXPANDED]";
  const supported = typeof globalThis.Translator?.create === "function" && typeof globalThis.LanguageDetector?.create === "function";
  const translations = new Map();
  const inlineTranslations = new Map();
  const translatedNodes = new WeakSet();
  const ownTextChanges = new WeakMap();
  let active;
  let observer;
  let scanTimer;
  let sessionTranslators = new Map();
  let cache = new Map();
  let settings;
  let queue = [];
  let processing = false;
  let failed = new Map();
  const skipped = new Map();
  const pendingLanguages = new Set();
  const unavailableLanguages = new Set();
  const detectionCache = new Map();
  let detector;

  function codeFor(tag = "") {
    const parts = tag.toLowerCase().split("-");
    if (parts[0] === "zh" && parts.some(part => ["hant", "tw", "hk", "mo"].includes(part))) return "zh-Hant";
    return parts[0];
  }
  function localizeMetadata(text) {
    if (settings?.targetLanguage && settings.targetLanguage !== "zh") return null;
    const input = text.trim();
    function formatToken(token) {
      const value = token.trim();
      const relative = value.match(/^(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|s|m|h|d|w|y)(?:\s+ago)?$/i);
      // A capital M denotes millions; a lower-case m denotes minutes in compact timestamps.
      if (relative && !/^\d+(?:\.\d+)?\s*[A-Z]$/.test(value)) {
        const unit = relative[2].toLowerCase();
        const label = /^(mo|month)/.test(unit) ? "个月" : /^(y|yr|year)/.test(unit) ? "年" : /^(w|wk|week)/.test(unit) ? "周"
          : /^(d|day)/.test(unit) ? "天" : /^(h|hr|hour)/.test(unit) ? "小时" : /^(m|min|minute)/.test(unit) ? "分钟" : "秒";
        return relative[1] + label + "前";
      }
      const common = { "just now": "刚刚", "now": "刚刚", "today": "今天", "yesterday": "昨天", "tomorrow": "明天", "views": "次观看" };
      if (common[value.toLowerCase()]) return common[value.toLowerCase()];
      const clock = value.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i);
      if (clock && Number(clock[1]) >= 1 && Number(clock[1]) <= 12 && Number(clock[2]) < 60 && (!clock[3] || Number(clock[3]) < 60)) {
        const hour = Number(clock[1]) % 12 + (clock[4].toUpperCase() === "PM" ? 12 : 0);
        return String(hour).padStart(2, "0") + ":" + clock[2] + (clock[3] ? ":" + clock[3] : "");
      }
      const count = value.match(/^(\d+(?:[,.]\d+)*)\s*([KkMB])(?:\s+(views?|subscribers?|followers?|likes?|repl(?:y|ies)|reposts?|posts?))?$/);
      if (count) {
        const amount = Number(count[1].replaceAll(",", "")) * ({ K: 1e3, M: 1e6, B: 1e9 }[count[2].toUpperCase()]);
        if (!Number.isFinite(amount) || amount > Number.MAX_SAFE_INTEGER) return null;
        const display = amount >= 1e8 ? [amount / 1e8, "亿"] : amount >= 1e4 ? [amount / 1e4, "万"] : [amount, ""];
        const suffix = count[3] ? (/^view/.test(count[3]) ? "次观看" : /^subscriber/.test(count[3]) ? "位订阅者" : /^follower/.test(count[3]) ? "位关注者"
          : /^like/.test(count[3]) ? "次赞" : /^repl/.test(count[3]) ? "条回复" : /^repost/.test(count[3]) ? "次转发" : "条帖子") : "";
        return display[0].toLocaleString("zh-CN", { useGrouping: false, maximumFractionDigits: 2 }) + display[1] + suffix;
      }
      const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      let year, month, day;
      const named = value.match(/^(?:[A-Za-z]+,\s*)?([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
      const reversed = value.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
      const numeric = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
      const shortDate = value.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/);
      if (shortDate) {
        const m = months.indexOf(shortDate[1].slice(0, 3).toLowerCase()) + 1;
        const d = Number(shortDate[2]);
        if (m && d >= 1 && d <= new Date(Date.UTC(2000, m, 0)).getUTCDate()) return `${m}月${d}日`;
      }
      if (named) { year = Number(named[3]); month = months.indexOf(named[1].slice(0, 3).toLowerCase()) + 1; day = Number(named[2]); }
      else if (reversed) { year = Number(reversed[3]); month = months.indexOf(reversed[2].slice(0, 3).toLowerCase()) + 1; day = Number(reversed[1]); }
      else if (numeric) { year = Number(numeric[1]); month = Number(numeric[2]); day = Number(numeric[3]); }
      if (year >= 1800 && year <= 2200 && month && day) {
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return `${year}年${month}月${day}日`;
      }
      return null;
    }
    const parts = input.split(/(\s*[·•|]\s*)/);
    const output = [];
    for (const part of parts) {
      if (/^\s*[·•|]\s*$/.test(part)) { output.push(part); continue; }
      const converted = formatToken(part);
      if (!converted) return null;
      output.push(converted);
    }
    return output.join("");
  }
  const pageCode = codeFor(document.documentElement.lang);
  const state = {
    targetLanguage: "zh", scope: "main",
    message: supported ? "本机翻译 · 首次使用需准备语言包" : "此页无法使用本地翻译，请更新 Chrome 并在 HTTPS 网页重试。"
  };

  function isReadingBlock(element, sourceText = () => originalText(element)) {
    if (element.closest(`[${marker}],${excluded}`)) return false;
    const prose = element.matches(proseSelector) || (!element.closest("button,[role=button],nav,[role=navigation]") && sourceText().length >= 80);
    // Compact interactive labels cannot accommodate a second line without breaking their layout.
    if (element.closest("a,[role=link]") && !prose) return false;
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || !element.getClientRects().length) return false;
    // Comments remain reading content inside clamped expanders and clipped sidebars.
    if (prose) return true;
    if (/^(inline-)?(flex|grid)$/.test(style.display)) return false;
    // Do not force a second paragraph into text that the site deliberately clamps or clips.
    for (let container = element; container && container !== document.body; container = container.parentElement) {
      const layout = getComputedStyle(container);
      // An outer panel may clip the viewport while its inner scroller still lays out text normally.
      if (container !== element && /^(auto|scroll)$/.test(layout.overflowY)) break;
      const clamp = parseInt(layout.webkitLineClamp, 10);
      if (clamp > 0 || ((layout.overflowY === "hidden" || layout.overflowY === "clip") &&
          (layout.maxHeight !== "none" || (container.clientHeight < 100 && layout.height !== "auto")))) return false;
    }
    return true;
  }

  function originalText(element) {
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE && node.tagName !== "BR") return NodeFilter.FILTER_SKIP;
        const parent = node.parentElement;
        if (!parent || parent.closest(`[${marker}],${excluded}`) || (!element.matches(readingSelector) && parent.closest(blockSelector) !== element) ||
            getComputedStyle(parent).visibility !== "visible") return NodeFilter.FILTER_REJECT;
        if (parent.closest("a,[role=link]") && element.matches("main,article,section,header,footer,nav,figure")) return NodeFilter.FILTER_REJECT;
        if (node.nodeType === Node.ELEMENT_NODE) return node.getClientRects().length
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        range.selectNode(node);
        // Unassigned slots and collapsed tooltips can have DOM text without any visible glyphs.
        return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0)
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let text = "";
    while (walker.nextNode()) text += walker.currentNode.nodeType === Node.TEXT_NODE ? walker.currentNode.nodeValue : "\n";
    return text.trim();
  }

  function scan() {
    const mains = [...document.querySelectorAll("main,[role=main]")];
    const articles = [...document.querySelectorAll("article,[role=article]")];
    const bases = settings.scope === "all" ? [document.body]
      : mains.length ? mains : articles.length ? articles : [document.body];
    // Portals (including YouTube's channel description) live beside the main content, not inside it.
    const visibleOverlays = [...document.querySelectorAll(overlaySelector)].filter(element =>
      !element.closest("[hidden],[aria-hidden=true]") && element.getClientRects().length && getComputedStyle(element).visibility === "visible");
    const roots = [...new Set([...bases.filter(Boolean), ...visibleOverlays])].filter((root, index, all) =>
      !all.some((other, otherIndex) => index !== otherIndex && other.contains(root)));
    const current = [];
    for (const entries of [skipped, failed]) {
      for (const key of entries.keys()) if (key instanceof Node && !key.isConnected) entries.delete(key);
    }
    for (const [element, value] of translations) {
      if (!element.isConnected || !value.node.isConnected || !isReadingBlock(element) || originalText(element) !== value.text) {
        value.node.remove(); translations.delete(element);
      }
    }
    for (const [key, value] of inlineTranslations) {
      if (value.nodes.some(({ node, translated }) => !node.isConnected || node.nodeValue !== translated)) {
        restoreInline(value);
        inlineTranslations.delete(key);
      }
    }
    const inlineOwners = new Set([...inlineTranslations.values()].flatMap(value =>
      value.nodes.map(({ node }) => node.parentElement?.closest(blockSelector))));
    const candidates = [...new Set(roots.flatMap(root =>
      [...(root.matches(blockSelector) ? [root] : []), ...root.querySelectorAll(blockSelector)]))];
    for (const element of candidates) {
      let text;
      const sourceText = () => text ??= originalText(element);
      if (!isReadingBlock(element, sourceText)) continue;
      // An in-place translation must not become source text for a second translation pass.
      if (inlineOwners.has(element)) continue;
      if (settings.scope === "main" && element.closest("nav,footer") && !element.closest(overlaySelector)) continue;
      if (getComputedStyle(element).visibility !== "visible") continue;
      // Containers whose text lives entirely in nested paragraphs are handled by those paragraphs.
      text = sourceText();
      if (!/\p{L}/u.test(text) || /^@[\w.-]+$/.test(text)) continue;
      // Metadata is always replaced in place, so dates/counters do not gain an extra row.
      if (localizeMetadata(text)) continue;
      const old = translations.get(element);
      if (old && old.text === text && old.node.isConnected) continue;
      old?.node.remove();
      translations.delete(element);
      if (!wasFailed(element, text)) current.push({ element, text });
    }
    const dualTargets = new Set([...translations.keys(), ...current.map(item => item.element)]);
    const groups = new Map();
    const range = document.createRange();
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const parent = node.parentElement;
        const metadata = localizeMetadata(node.nodeValue);
        if (!parent || translatedNodes.has(node) || parent.closest(`[${marker}],${textExcluded}`) || (!/\p{L}/u.test(node.nodeValue) && !metadata)) continue;
        if (settings.scope === "main" && parent.closest("nav,footer,[role=navigation]") && !parent.closest(overlaySelector)) continue;
        if (/^(https?:\/\/|www\.|\S+@\S+\.\S+|@[\w.-]+$)/i.test(node.nodeValue.trim())) continue;
        const owner = parent.closest(blockSelector);
        // A parent article may have its own short label without owning the nested post body.
        if (dualTargets.has(owner) || parent.closest(readingSelector) || getComputedStyle(parent).visibility !== "visible") continue;
        if (/icon|symbol/i.test(getComputedStyle(parent).fontFamily)) continue;
        range.selectNode(node);
        if (![...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0)) continue;
        const control = parent.closest(controls);
        // Cards can be clickable links containing an author, timestamp, body and media.
        // Keep each inner text block separate rather than moving the whole card into its first label.
        const key = metadata ? node : control ? (owner && control.contains(owner) ? owner : control) : owner || node;
        if (!groups.has(key)) groups.set(key, { key, mode: "inline", element: control || parent, nodes: [], text: "" });
        const group = groups.get(key);
        group.nodes.push({ node, original: node.nodeValue });
        group.text += node.nodeValue;
      }
    }
    for (const item of groups.values()) {
      item.text = item.text.trim();
      if (item.text && !inlineTranslations.has(item.key) && !wasFailed(item.key, item.text)) current.push(item);
    }
    return current.sort((a, b) => {
      const visible = el => { const rect = el.getBoundingClientRect(); return rect.top < innerHeight && rect.bottom > 0; };
      return Number(visible(b.element)) - Number(visible(a.element));
    });
  }

  function wasFailed(key, text) {
    if (skipped.get(key) === text) return true;
    skipped.delete(key);
    if (!failed.has(key)) return false;
    if (failed.get(key) === text) return true;
    // Virtualized feeds reuse a container for a completely different post.
    failed.delete(key);
    return false;
  }

  function updateStatus() {
    if (failed.has("service")) return;
    const count = translations.size + [...inlineTranslations.values()].filter(value => value.changed).length;
    state.message = count || failed.size
      ? `已翻译 ${count} 处${failed.size ? `，${failed.size} 处暂未完成${pendingLanguages.size ? "（点击继续准备语言包）" : "（本机暂不支持该语种或翻译失败）"}` : ""}。滚动可继续阅读。`
      : "未找到需要翻译的段落；可收起译文后试试「整个页面」。";
  }

  function setText(node, value) {
    ownTextChanges.set(node, value);
    node.nodeValue = value;
  }

  function restoreInline(value) {
    for (const { node, original, translated } of value.nodes) {
      translatedNodes.delete(node);
      // Preserve content that the website itself has updated since translation.
      if (node.isConnected && node.nodeValue === translated && translated !== original) setText(node, original);
    }
  }

  function currentItem(item) {
    return item.element.isConnected && (item.mode === "inline"
      ? item.nodes.every(({ node, original }) => node.isConnected && node.nodeValue === original)
      : originalText(item.element) === item.text);
  }

  function showInline(item, result) {
    const changed = result !== item.text;
    const nodes = item.nodes.map(({ node, original }, index) => {
      const translated = changed ? (index === 0 ? original.match(/^\s*/)[0] + result + item.nodes.at(-1).original.match(/\s*$/)[0] : "") : original;
      translatedNodes.add(node);
      if (translated !== original) setText(node, translated);
      return { node, original, translated };
    });
    inlineTranslations.set(item.key, { nodes, changed });
  }

  function showTranslation(element, text, result) {
    const node = document.createElement("span");
    node.setAttribute(marker, "text");
    node.lang = settings.targetLanguage;
    node.dir = "auto";
    node.textContent = result;
    const style = getComputedStyle(element);
    for (const property of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "color", "letterSpacing", "textAlign"]) {
      node.style[property] = style[property];
    }
    Object.assign(node.style, { display: "block", marginBlockStart: "0.35em", whiteSpace: "pre-wrap", overflowWrap: "anywhere" });
    const nested = [...element.children].find(child => child.matches("ul,ol,p,blockquote"));
    if (element.matches(readingSelector)) {
      const expander = element.closest("ytd-text-inline-expander,ytd-expander");
      (expander || element).after(node);
    } else {
      let clipping;
      if (element.matches(proseSelector) || text.length >= 80) {
        for (let container = element; container && container !== document.body; container = container.parentElement) {
          // Never carry a paragraph's translation beyond its post/card or interactive boundary.
          if (container !== element && container.matches("article,[role=article],main,[role=main],[data-testid=cellInnerDiv],a,[role=link]")) break;
          const layout = getComputedStyle(container);
          if (container !== element && /^(auto|scroll)$/.test(layout.overflowY)) break;
          if (parseInt(layout.webkitLineClamp, 10) > 0 || (/^(hidden|clip)$/.test(layout.overflowY) &&
              layout.maxHeight !== "none")) { clipping = container; break; }
        }
      }
      if (clipping) clipping.after(node);
      else if (/^(inline-)?(flex|grid)$/.test(style.display)) element.after(node);
      else element.insertBefore(node, nested || null);
    }
    translations.set(element, { node, text });
  }

  async function sourceFor(text, element) {
    if (detectionCache.has(text)) return detectionCache.get(text);
    const hint = codeFor(element.closest("[lang]")?.lang || "");
    let best;
    try { [best] = await detector.detect(text.slice(0, 4000)); }
    catch (error) {
      if (active?.signal.aborted || error.name === "AbortError") throw error;
      // Chrome can fail on an individual snippet; script cues and page language remain useful.
    }
    let language = best?.confidence >= 0.5 ? codeFor(best.detectedLanguage) : "";
    // Script cues are more reliable than page language for short mixed-language comments.
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) language = "ja";
    else if (/\p{Script=Hangul}/u.test(text)) language = "ko";
    else if (!language && /\p{Script=Han}/u.test(text)) language = hint === "zh-Hant" ? hint : "zh";
    if (language === "zh" && hint === "zh-Hant") language = hint;
    if (!language) language = languages.includes(hint) ? hint : languages.includes(pageCode) ? pageCode : "en";
    detectionCache.set(text, language);
    if (detectionCache.size > 200) detectionCache.delete(detectionCache.keys().next().value);
    return language;
  }

  async function prepareLanguage(sourceLanguage, session) {
    if (sessionTranslators.has(sourceLanguage)) return sessionTranslators.get(sourceLanguage);
    if (pendingLanguages.has(sourceLanguage) || unavailableLanguages.has(sourceLanguage)) return null;
    try {
      const translator = await Translator.create({
        sourceLanguage, targetLanguage: settings.targetLanguage, signal: session.signal,
        monitor(monitor) {
          monitor.addEventListener("downloadprogress", ({ loaded }) => {
            if (active === session) state.message = `正在准备语言包 ${Math.round(loaded * 100)}%`;
          });
        }
      });
      if (active !== session) { translator.destroy(); return null; }
      sessionTranslators.set(sourceLanguage, translator);
      return translator;
    } catch (error) {
      if (active !== session) return null;
      if (error.name === "NotSupportedError") unavailableLanguages.add(sourceLanguage);
      else pendingLanguages.add(sourceLanguage);
      return null;
    }
  }

  async function process(session) {
    if (processing || active !== session) return;
    processing = true;
    try {
      while (queue.length && active === session) {
        const item = queue.shift();
        const { element, text } = item;
        if (!currentItem(item) || (item.mode === "inline" ? inlineTranslations.has(item.key) : translations.get(element)?.text === text)) continue;
        const metadata = localizeMetadata(text);
        if (metadata) {
          if (item.mode === "inline") showInline(item, metadata);
          else showTranslation(element, text, metadata);
          updateStatus();
          continue;
        }
        const sourceLanguage = await sourceFor(text, element);
        if (active !== session) break;
        if (!sourceLanguage || sourceLanguage === settings.targetLanguage) {
          skipped.set(item.key || element, text);
          continue;
        }
        let translator = sessionTranslators.get(sourceLanguage);
        if (!translator) {
          translator = await prepareLanguage(sourceLanguage, session);
          if (active !== session) break;
          if (!translator) { failed.set(item.key || element, text); updateStatus(); continue; }
        }
        const key = sourceLanguage + "\n" + settings.targetLanguage + "\n" + text;
        let result = cache.get(key);
        if (!result) {
          try { result = (await translator.translate(text, { signal: session.signal })).trim(); }
          catch (error) {
            if (session.signal.aborted) break;
            // A transient local-engine failure must not abandon every later paragraph.
            if (["UnknownError", "InvalidStateError"].includes(error.name)) {
              translator.destroy();
              sessionTranslators.delete(sourceLanguage);
              translator = await prepareLanguage(sourceLanguage, session);
              if (active !== session) break;
              if (translator) {
                try { result = (await translator.translate(text, { signal: session.signal })).trim(); }
                catch { /* Leave this source intact and continue with the rest of the page. */ }
              }
            }
            if (!result) { failed.set(item.key || element, text); updateStatus(); continue; }
          }
          if (active !== session) break;
          cache.set(key, result);
          if (cache.size > 200) cache.delete(cache.keys().next().value);
        }
        if (active !== session) break;
        if (currentItem(item) && result) {
          if (item.mode === "inline") showInline(item, result);
          else if (result !== text) showTranslation(element, text, result);
        }
        updateStatus();
      }
    } catch {
      if (active === session) {
        failed.set("service", "interrupted");
        state.message = "本地翻译中断，请收起译文后重试。";
      }
    } finally {
      if (active === session) processing = false;
    }
  }

  function scheduleScan(session) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      if (active !== session) return;
      queue = scan();
      void process(session);
    }, 400);
  }

  function resetPage() {
    active?.abort();
    active = undefined;
    observer?.disconnect();
    observer = undefined;
    clearTimeout(scanTimer);
    scanTimer = undefined;
    for (const translator of sessionTranslators.values()) translator.destroy();
    sessionTranslators = new Map();
    detector?.destroy();
    detector = undefined;
    for (const { node } of translations.values()) node.remove();
    translations.clear();
    for (const value of inlineTranslations.values()) restoreInline(value);
    inlineTranslations.clear();
    cache.clear();
    failed.clear();
    skipped.clear();
    pendingLanguages.clear();
    unavailableLanguages.clear();
    detectionCache.clear();
    queue = [];
    processing = false;
    state.message = "译文已收起。";
  }

  async function startTranslation(options = {}) {
    if (!supported) return;
    if (active) {
      const session = active;
      const sources = [...pendingLanguages];
      pendingLanguages.clear();
      // Start all requested downloads within this new user gesture.
      await Promise.all(sources.map(source => prepareLanguage(source, session)));
      if (active === session) { failed.clear(); scheduleScan(session); }
      return;
    }
    const session = new AbortController();
    active = session;
    settings = { targetLanguage: languages.includes(options.targetLanguage) ? options.targetLanguage : state.targetLanguage,
      scope: options.scope === "all" ? "all" : "main" };
    state.targetLanguage = settings.targetLanguage;
    state.scope = settings.scope;
    state.message = "正在准备本地翻译…";
    try {
      // Initialize detection and the page's likely pair within the click/keyboard gesture.
      const seed = pageCode && pageCode !== settings.targetLanguage ? pageCode : settings.targetLanguage === "en" ? "zh" : "en";
      const detectorPromise = LanguageDetector.create({ signal: session.signal });
      const seedPromise = prepareLanguage(seed, session);
      const createdDetector = await detectorPromise;
      if (active !== session) { createdDetector.destroy(); await seedPromise; return; }
      detector = createdDetector;
      await seedPromise;
      if (active !== session) return;
      queue = scan();
      await process(session);
      if (active !== session) return;
      observer = new MutationObserver(records => {
        const originalChanged = records.some(record => {
          const parent = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
          if (!parent) return true;
          if (parent.closest?.(`[${marker}]`)) return false;
          if (record.type === "attributes") return Boolean(parent.closest?.(overlaySelector) || parent.querySelector?.(overlaySelector) ||
            parent.matches?.("main,[role=main],article,[role=article],[data-testid=tweetText]") || parent.querySelector?.("main,[role=main],article,[role=article]"));
          if (record.type === "characterData") return ownTextChanges.get(record.target) !== record.target.nodeValue;
          return [...record.addedNodes, ...record.removedNodes].some(node =>
            !(node.nodeType === Node.ELEMENT_NODE && node.hasAttribute(marker)));
        });
        if (originalChanged) scheduleScan(session);
      });
      observer.observe(document.body, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ["hidden", "open", "style", "class", "aria-hidden", "aria-modal", "role", "visibility", "popover"]
      });
      updateStatus();
      scheduleScan(session);
    } catch (error) {
      if (active !== session) return;
      resetPage();
      state.message = error.name === "NotSupportedError" ? "此页无法使用本机语言识别或翻译，请更新 Chrome 或换一个页面。"
        : error.name === "NotAllowedError" ? "语言包未获准下载，请再次点击「翻译此页」。"
        : "语言包未准备好，请检查网络后重试。";
    }
  }
  globalThis[instanceKey] = {
    version: apiVersion,
    start: startTranslation,
    reset: resetPage,
    getState: () => ({ ...state, supported, active: Boolean(active), needsPreparation: pendingLanguages.size > 0, count: translations.size + [...inlineTranslations.values()].filter(value => value.changed).length })
  };
  document.addEventListener("fanyi-bilingual-stop", resetPage, { once: true });
})();
