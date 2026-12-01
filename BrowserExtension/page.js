(() => {
  const instanceKey = "__fanyiBilingualPage";
  const apiVersion = 13;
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
  let processing;
  let retryAction;
  const failed = new Map();
  const skipped = new Map();
  const pendingLanguages = new Set();
  const unavailableLanguages = new Set();
  const detectionCache = new Map();
  let detector;
  let detectorInterrupted = false;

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
    targetLanguage: "zh", scope: "main", underline: true,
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
    const visibleFailures = new Set();
    function alreadyHandled(key, text) {
      if (skipped.get(key) === text) return true;
      skipped.delete(key);
      if (failed.get(key)?.text === text) {
        visibleFailures.add(key);
        return true;
      }
      failed.delete(key);
      return false;
    }
    for (const key of skipped.keys()) if (!key.isConnected) skipped.delete(key);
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
    const dualTargets = new Set();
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
      dualTargets.add(element);
      const old = translations.get(element);
      if (old && old.text === text && old.node.isConnected) continue;
      old?.node.remove();
      translations.delete(element);
      if (!alreadyHandled(element, text)) current.push({ element, text });
    }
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
      if (item.text && !inlineTranslations.has(item.key) && !alreadyHandled(item.key, item.text)) current.push(item);
    }
    for (const key of failed.keys()) if (!visibleFailures.has(key)) failed.delete(key);
    return current.sort((a, b) => {
      const visible = el => { const rect = el.getBoundingClientRect(); return rect.top < innerHeight && rect.bottom > 0; };
      return Number(visible(b.element)) - Number(visible(a.element));
    });
  }

  function failureCounts() {
    const counts = { detection: 0, preparation: 0, unsupported: 0, engine: 0, interrupted: 0 };
    for (const { reason } of failed.values()) counts[reason]++;
    return counts;
  }

  function translationCount() {
    return translations.size + [...inlineTranslations.values()].filter(value => value.changed).length;
  }

  function updateStatus() {
    const count = translationCount();
    if (!failed.size) {
      state.message = count ? `已翻译 ${count} 处。滚动可继续阅读。` : "未找到需要翻译的段落。可收起译文后试试「整个页面」。";
      return;
    }
    const counts = failureCounts();
    const labels = { detection: "未识别出语种", preparation: "需准备语言包", unsupported: "本机不支持该语种",
      engine: "翻译失败", interrupted: "翻译中断" };
    const details = Object.entries(counts).filter(([, n]) => n).map(([reason, n]) => `${n} 处${labels[reason]}`);
    state.message = `已翻译 ${count} 处，${failed.size} 处暂未完成（${details.join("，")}）。`;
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
    Object.assign(node.style, {
      display: "block", marginBlockStart: "0.35em", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
      textDecorationLine: state.underline ? "underline" : "none",
      textDecorationThickness: "1px", textUnderlineOffset: "0.16em"
    });
    const nested = [...element.children].find(child => child.matches("ul,ol,p,blockquote"));
    if (element.matches(readingSelector)) {
      const expander = element.closest("ytd-text-inline-expander,ytd-expander");
      (expander || element).after(node);
    } else {
      let clipping;
      if (element.matches(proseSelector) || text.length >= 80) {
        for (let container = element; container && container !== document.body; container = container.parentElement) {
          // Never carry a paragraph's translation beyond its post/card or interactive boundary.
          if (container !== element && container.matches("article,[role=article],main,[role=main],aside,dialog,[role=dialog],[aria-modal=true],[data-testid=cellInnerDiv],a,[role=link]")) break;
          const layout = getComputedStyle(container);
          if (container !== element && /^(auto|scroll)$/.test(layout.overflowY)) break;
          const boundedHeight = layout.maxHeight !== "none" || container.computedStyleMap().get("height").toString() !== "auto";
          const reservedExcerpt = boundedHeight && layout.overflowY === "visible" && (container === element ||
            (container.childElementCount === 1 && container.textContent.trim() === text));
          if (reservedExcerpt || parseInt(layout.webkitLineClamp, 10) > 0 || (boundedHeight && /^(hidden|clip)$/.test(layout.overflowY))) {
            // Even with visible overflow, writing past a reserved excerpt slot can cover the next button.
            clipping = container;
          }
        }
      }
      if (clipping) clipping.after(node);
      else if (/^(inline-)?(flex|grid)$/.test(style.display)) element.after(node);
      else element.insertBefore(node, nested || null);
    }
    translations.set(element, { node, text });
  }

  function setUnderline(enabled) {
    const underline = enabled !== false;
    if (state.underline === underline) return;
    state.underline = underline;
    for (const { node } of translations.values()) {
      node.style.textDecorationLine = state.underline ? "underline" : "none";
    }
  }

  async function detectLanguages(text) {
    if (detectionCache.has(text)) return detectionCache.get(text);
    const session = active;
    let candidates;
    try { candidates = await detector.detect(text.slice(0, 4000)); }
    catch (error) {
      if (session.signal.aborted) throw error;
      if (["AbortError", "InvalidStateError"].includes(error.name)) {
        detectorInterrupted = true;
        throw error;
      }
      return null;
    }
    if (active === session) {
      detectionCache.set(text, candidates);
      if (detectionCache.size > 200) detectionCache.delete(detectionCache.keys().next().value);
    }
    return candidates;
  }

  // Only used for ambiguous comments. Compare the model's guesses to the actual writing system.
  function matchesCommentScript(language, text) {
    if (!languages.includes(language)) return false;
    const script = new Intl.Locale(language).maximize().script;
    // Combined CJK script codes are handled by the script cues in sourceFor.
    if (["Hans", "Hant", "Jpan", "Kore"].includes(script)) return false;
    return new RegExp(`\\p{Script=${script}}`, "u").test(text);
  }

  async function sourceFor(text, element) {
    const hint = codeFor(element.closest("[lang]")?.lang || "");
    const candidates = await detectLanguages(text);
    if (!candidates) return "und";
    const best = candidates[0];
    const detected = codeFor(best?.detectedLanguage);
    let language = best?.confidence >= 0.5 && detected !== "und" ? detected : "";
    // Script cues are more reliable than page language for short mixed-language comments.
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) language = "ja";
    else if (/\p{Script=Hangul}/u.test(text)) language = "ko";
    else if (!language && /\p{Script=Han}/u.test(text)) language = hint === "zh-Hant" ? hint : "zh";
    if (language === "zh" && hint === "zh-Hant") language = hint;
    if (!language && element.matches(commentSelector)) {
      const taggedText = element.querySelector("[lang]");
      const declared = codeFor(element.lang || (taggedText?.textContent.trim() === text ? taggedText.lang : ""));
      if (matchesCommentScript(declared, text)) return declared;
      for (const candidate of candidates) {
        const guess = codeFor(candidate.detectedLanguage);
        if (candidate.confidence > 0 && matchesCommentScript(guess, text)) return guess;
      }
      if (matchesCommentScript(hint, text)) return hint;
      // A Chinese UI is not a source-language hint for a Latin-script comment.
      if (/\p{Script=Latin}/u.test(text)) return "en";
      return "und";
    }
    if (!language) language = languages.includes(hint) ? hint : languages.includes(pageCode) ? pageCode : "en";
    return language;
  }

  async function prepareLanguage(sourceLanguage, session, fromGesture = false) {
    if (sessionTranslators.has(sourceLanguage)) return sessionTranslators.get(sourceLanguage);
    if ((!fromGesture && pendingLanguages.has(sourceLanguage)) || unavailableLanguages.has(sourceLanguage)) return null;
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
      pendingLanguages.delete(sourceLanguage);
      sessionTranslators.set(sourceLanguage, translator);
      return translator;
    } catch (error) {
      if (active !== session) return null;
      if (error.name === "NotSupportedError") {
        pendingLanguages.delete(sourceLanguage);
        unavailableLanguages.add(sourceLanguage);
      } else if (["NotAllowedError", "NetworkError"].includes(error.name)) {
        pendingLanguages.add(sourceLanguage);
      } else {
        pendingLanguages.delete(sourceLanguage);
      }
      return null;
    }
  }

  function translatorFailure(sourceLanguage) {
    if (unavailableLanguages.has(sourceLanguage)) return "unsupported";
    return pendingLanguages.has(sourceLanguage) ? "preparation" : "engine";
  }

  function process(session) {
    if (active !== session) return;
    if (!processing) {
      processing = processQueue(session).finally(() => {
        if (active === session) processing = undefined;
      });
    }
    return processing;
  }

  async function processQueue(session) {
    let item;
    try {
      while (queue.length && active === session) {
        item = queue.shift();
        const { element, text } = item;
        const itemKey = item.key || element;
        if (!currentItem(item) || failed.get(itemKey)?.text === text || skipped.get(itemKey) === text ||
            (item.mode === "inline" ? inlineTranslations.has(item.key) : translations.get(element)?.text === text)) continue;
        const metadata = localizeMetadata(text);
        if (metadata) {
          if (item.mode === "inline") showInline(item, metadata);
          else showTranslation(element, text, metadata);
          updateStatus();
          continue;
        }
        const sourceLanguage = await sourceFor(text, element);
        if (active !== session) break;
        if (sourceLanguage === "und") {
          failed.set(itemKey, { text, reason: "detection" });
          updateStatus();
          continue;
        }
        if (!sourceLanguage || sourceLanguage === settings.targetLanguage) {
          skipped.set(itemKey, text);
          continue;
        }
        let translator = sessionTranslators.get(sourceLanguage);
        if (!translator) {
          translator = await prepareLanguage(sourceLanguage, session);
          if (active !== session) break;
          if (!translator) {
            failed.set(itemKey, { text, reason: translatorFailure(sourceLanguage), sourceLanguage });
            updateStatus();
            continue;
          }
        }
        const key = sourceLanguage + "\n" + settings.targetLanguage + "\n" + text;
        let result = cache.get(key);
        if (!result) {
          let reason = "engine";
          try { result = (await translator.translate(text, { signal: session.signal })).trim(); }
          catch (error) {
            if (session.signal.aborted) break;
            if (error.name === "NotSupportedError") reason = "unsupported";
            // A transient local-engine failure must not abandon every later paragraph.
            if (["UnknownError", "InvalidStateError"].includes(error.name)) {
              translator.destroy();
              sessionTranslators.delete(sourceLanguage);
              translator = await prepareLanguage(sourceLanguage, session);
              if (active !== session) break;
              if (translator) {
                try { result = (await translator.translate(text, { signal: session.signal })).trim(); }
                catch (retryError) { if (retryError.name === "NotSupportedError") reason = "unsupported"; }
              } else reason = translatorFailure(sourceLanguage);
            }
          }
          if (active !== session) break;
          if (!result) {
            failed.set(itemKey, { text, reason, sourceLanguage });
            updateStatus();
            continue;
          }
          cache.set(key, result);
          if (cache.size > 200) cache.delete(cache.keys().next().value);
        }
        if (active !== session) break;
        if (currentItem(item) && result) {
          if (item.mode === "inline") showInline(item, result);
          else if (result !== text) showTranslation(element, text, result);
          else skipped.set(itemKey, text);
        }
        updateStatus();
      }
    } catch {
      if (active === session) {
        for (const entry of [item, ...queue]) {
          const key = entry.key || entry.element;
          if (!failed.has(key)) failed.set(key, { text: entry.text, reason: "interrupted" });
        }
        queue = [];
      }
    } finally {
      if (active === session) updateStatus();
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
    detectorInterrupted = false;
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
    processing = undefined;
    retryAction = undefined;
    state.message = "译文已收起。";
  }

  async function retryFailures(preparePacks = false) {
    const session = active;
    if (!session || retryAction) return;
    const selected = [...failed].filter(([, entry]) =>
      entry.reason !== "unsupported" && (entry.reason === "preparation") === preparePacks);
    if (!selected.length) return;
    retryAction = preparePacks ? "preparation" : "retry";
    try {
      if (preparePacks) {
        // Request every missing pair inside the click gesture, before waiting for any other work.
        const sources = new Set(selected.map(([, entry]) => entry.sourceLanguage));
        await Promise.all([...sources].map(source => prepareLanguage(source, session, true)));
      } else if (detectorInterrupted) {
        // A disconnected detector must be replaced while the retry click still grants activation.
        let replacement;
        try { replacement = await LanguageDetector.create({ signal: session.signal }); }
        catch { return; }
        if (active !== session) { replacement.destroy(); return; }
        detector.destroy();
        detector = replacement;
        detectorInterrupted = false;
      }
      if (processing) await processing;
      if (active !== session) return;
      for (const [key, entry] of selected) {
        if (failed.get(key) !== entry) continue;
        if (preparePacks && !sessionTranslators.has(entry.sourceLanguage)) {
          entry.reason = translatorFailure(entry.sourceLanguage);
          continue;
        }
        failed.delete(key);
        if (entry.reason === "detection") detectionCache.delete(entry.text);
      }
      queue = scan();
      await process(session);
    } finally {
      if (active === session) {
        retryAction = undefined;
        updateStatus();
      }
    }
  }

  async function startTranslation(options = {}) {
    if (!supported) return;
    if (active) return retryFailures(true);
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
          // A pre-rendered accordion or tab panel can become readable without adding any nodes.
          if (record.type === "attributes" && ["hidden", "aria-hidden", "open"].includes(record.attributeName)) return true;
          if (record.type === "attributes") return Boolean(parent.closest?.(overlaySelector) || parent.querySelector?.(overlaySelector) ||
            parent.matches?.("main,[role=main],article,[role=article],[role=tabpanel],[data-testid=tweetText]") || parent.querySelector?.("main,[role=main],article,[role=article]"));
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
    retryFailed: () => retryFailures(),
    setUnderline,
    getState() {
      const counts = failureCounts();
      return { ...state, supported, active: Boolean(active), needsPreparation: counts.preparation > 0,
        retryableCount: counts.detection + counts.engine + counts.interrupted, retrying: Boolean(retryAction),
        preparing: retryAction === "preparation", count: translationCount() };
    }
  };
  const storage = globalThis.chrome?.storage;
  let receivedUnderlineChange = false;
  const appearanceChanged = (changes, areaName) => {
    if (areaName !== "local" || !changes.underline) return;
    receivedUnderlineChange = true;
    setUnderline(changes.underline.newValue);
  };
  storage?.onChanged.addListener(appearanceChanged);
  document.addEventListener("fanyi-bilingual-stop", () => {
    resetPage();
    storage?.onChanged.removeListener(appearanceChanged);
  }, { once: true });
  // Finish the first injection with the saved appearance. A newer change event takes precedence.
  return storage?.local.get({ underline: true }).then(({ underline }) => {
    if (!receivedUnderlineChange) setUnderline(underline);
  });
})();
