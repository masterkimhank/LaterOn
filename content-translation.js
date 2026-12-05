// 页面翻译必须跑在 MAIN world：内置 Translator / LanguageDetector API 只暴露给
// 网页自己的 JS 上下文。代价是这里的一切页面脚本都看得见——所以状态绝不能挂到
// window 上让人随手改（以前 window.__laterOnTranslationRun 就是个明文开关：
// 页面脚本置一下 cancelled 就能掐断翻译，预置 {active:true} 就能让下次 Alt+2
// 直接进「恢复原文」分支）。
//
// 现在跨调用的状态只从 DOM 推断：译文元素在不在、状态条上有没有 running 标记。
// 页面脚本本来就能改自己页面的 DOM，这不再是「绕过隔离」，而本次运行的 run 对象
// 只活在下面的闭包里，页面脚本拿不到它的引用，也就改不了进行中的 cancelled。
(async function togglePageTranslation() {
  const translationClass = "lateron-inline-translation";
  const statusId = "lateron-translation-status";
  const runningFlag = "lateronRunning";

  let statusElement = document.getElementById(statusId);
  // 状态条的自动隐藏只能有一个定时器：下一次翻译会复用同一个节点，
  // 上一次留下的定时器到点会把它删掉，worker 看到 isConnected=false 就当成「被取消」，
  // 翻译只翻了几段就静默停住。
  let hideTimer = 0;
  const status = (text, autoHide = false) => {
    if (!statusElement || !statusElement.isConnected) {
      statusElement = document.createElement("div");
      statusElement.id = statusId;
      document.documentElement.appendChild(statusElement);
    }
    if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = 0; }
    statusElement.classList.remove("lateron-status-leaving");
    statusElement.textContent = text;
    // 每次注入都是一个新的闭包，clearTimeout 清不掉「上一次 Alt+2」留下的定时器。
    // 所以在节点上记一个序号：不管这次要不要自动隐藏，都要把序号推进一格，
    // 旧定时器到点发现序号变了，就知道这张状态条已被下一次翻译接手，不能再删。
    const seq = String((Number(statusElement.dataset.statusSeq) || 0) + 1);
    statusElement.dataset.statusSeq = seq;
    if (autoHide) {
      const element = statusElement;
      hideTimer = window.setTimeout(() => {
        hideTimer = 0;
        if (element.dataset.statusSeq !== seq) return;
        element.classList.add("lateron-status-leaving");
        window.setTimeout(() => element.remove(), 220);
      }, 2200);
    }
    return statusElement;
  };

  const existing = [...document.querySelectorAll(`.${translationClass}`)];
  const isRunning = statusElement?.dataset?.[runningFlag] === "1";
  if (existing.length || isRunning) {
    // 取消进行中的那次：摘掉运行标记即可。它的 worker 每轮都会重新看这面旗，
    // 不必、也不该把 run 对象的引用交给外面。
    if (statusElement) delete statusElement.dataset[runningFlag];
    existing.forEach((element) => element.remove());
    statusElement?.remove();
    statusElement = null;
    status("已恢复原文", true);
    return { ok: true, removed: true };
  }

  // 本次运行的状态只在闭包里。页面脚本拿不到它，只能看到 DOM 上的进度文字。
  const run = { cancelled: false };
  const banner = status("正在翻译网页…");
  banner.dataset[runningFlag] = "1";
  // worker 只看这两样东西：闭包里的 run，和它自己创建的那张状态条。
  const stillRunning = () => banner.isConnected && banner.dataset[runningFlag] === "1";

  try {
    if (!("Translator" in self)) throw new Error("当前 Chrome 不支持本机网页翻译，请升级浏览器");

    const roots = [document.querySelector("article"), document.querySelector("main"), document.body].filter(Boolean);
    const root = roots.find((candidate) => candidate.querySelectorAll("p").length >= 3) || roots[0];
    if (!root) throw new Error("没有识别到可翻译的正文");

    const selector = "p, h1, h2, h3, h4, blockquote, figcaption";
    const excluded = "nav, header, footer, aside, form, pre, code, script, style, noscript, [contenteditable='true']";
    const candidates = [...root.querySelectorAll(selector)];
    const blocks = candidates.filter((element) => {
      if (element.closest(excluded) || element.closest(`.${translationClass}`) || element.querySelector(selector)) return false;
      const text = element.innerText?.replace(/\s+/g, " ").trim() || "";
      if (text.length < 8 || text.length > 1800) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 40 && rect.height > 5 && style.display !== "none" && style.visibility !== "hidden";
    }).slice(0, 160);
    if (!blocks.length) throw new Error("没有识别到可翻译的正文");

    const sample = blocks.slice(0, 24).map((element) => element.innerText.trim()).join("\n").slice(0, 6000);
    const compactSample = sample.replace(/\s/g, "");
    const hanRatio = (compactSample.match(/[\u3400-\u9fff]/g) || []).length / Math.max(1, compactSample.length);
    if (hanRatio > 0.35) throw new Error("当前网页正文已经是中文");

    // 下载模型这段时间也要响应取消：进度回调只改自己那张状态条。
    let sourceLanguage = (root.lang || document.documentElement.lang || "").trim().toLowerCase().split(/[-_]/)[0];
    if (!sourceLanguage || sourceLanguage === "zh") {
      if ("LanguageDetector" in self && (await LanguageDetector.availability()) !== "unavailable") {
        const detector = await LanguageDetector.create({
          monitor(monitor) {
            monitor.addEventListener("downloadprogress", (event) => {
              banner.textContent = `正在准备语言识别… ${Math.round(event.loaded * 100)}%`;
            });
          }
        });
        const detected = await detector.detect(sample);
        sourceLanguage = detected[0]?.detectedLanguage?.split(/[-_]/)[0] || "";
        detector.destroy?.();
      }
    }
    if (!stillRunning()) {
      run.cancelled = true;
      return { ok: true, removed: true };
    }
    if (!sourceLanguage || sourceLanguage === "und") sourceLanguage = "en";
    if (sourceLanguage === "zh") throw new Error("当前网页正文已经是中文");

    const options = { sourceLanguage, targetLanguage: "zh" };
    if (await Translator.availability(options) === "unavailable") {
      throw new Error(`暂不支持从 ${sourceLanguage} 翻译为中文`);
    }

    const translator = await Translator.create({
      ...options,
      monitor(monitor) {
        monitor.addEventListener("downloadprogress", (event) => {
          banner.textContent = `首次使用，正在下载本机翻译模型… ${Math.round(event.loaded * 100)}%`;
        });
      }
    });

    const typographyProperties = [
      "color", "direction", "font-family", "font-size", "font-style", "font-weight",
      "letter-spacing", "line-height", "margin-bottom", "margin-left", "margin-right",
      "margin-top", "text-align", "text-decoration", "text-indent", "white-space"
    ];
    const buildTranslationElement = (block, translated) => {
      const element = document.createElement("div");
      element.className = translationClass;
      element.lang = "zh-CN";
      element.setAttribute("aria-label", "中文译文");
      const originalStyle = getComputedStyle(block);
      typographyProperties.forEach((property) => {
        const value = originalStyle.getPropertyValue(property);
        if (value) element.style.setProperty(property, value, "important");
      });
      element.textContent = translated;
      return element;
    };

    let translatedCount = 0;
    let cursor = 0;
    const CONCURRENCY = 6;
    const worker = async () => {
      while (cursor < blocks.length && !run.cancelled && stillRunning()) {
        const block = blocks[cursor++];
        banner.textContent = `正在翻译网页… ${Math.min(cursor, blocks.length)}/${blocks.length}`;
        const original = block.innerText.replace(/\s+/g, " ").trim();
        try {
          const translated = (await translator.translate(original)).trim();
          if (!translated || run.cancelled || !stillRunning() || translated === original) continue;
          block.insertAdjacentElement("afterend", buildTranslationElement(block, translated));
          translatedCount += 1;
        } catch {
          // 单个段落出错不应中断整页翻译。
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, blocks.length) }, worker));

    translator.destroy?.();
    // 先判断状态条还在不在：页面把它摘掉 = 用户取消。
    // 不能先删自己的 running 标记再判断——那样 stillRunning() 永远为 false，
    // 成功文案和「一段都没翻出来」的错误都走不到，界面会停在「正在翻译 3/3」。
    if (!stillRunning()) {
      run.cancelled = true;
      return { ok: true, removed: true };
    }
    delete banner.dataset[runningFlag];
    if (!translatedCount) throw new Error("没有生成可显示的译文");
    status(`已翻译 ${translatedCount} 段 · 再按 Alt+2 恢复原文`, true);
    return { ok: true, translatedCount, sourceLanguage };
  } catch (error) {
    delete banner.dataset[runningFlag];
    status(error?.message || "网页翻译失败", true);
    return { ok: false, error: error?.message || "网页翻译失败" };
  }
})();
