// MAIN world 的翻译脚本跑在网页自己的 JS 上下文里，页面脚本看得见它做的一切。
// 以前它把「是否正在翻译 / 取消开关」挂成 window.__laterOnTranslationRun，
// 页面脚本置一下 cancelled 就能掐断翻译，预置 {active:true} 就能让下次 Alt+2
// 直接进「恢复原文」分支。现在状态只从 DOM 推断，可变对象活在脚本闭包里。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "content-translation.js"), "utf8");
let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
// 等条件成立，而不是赌固定时长（翻译第一段要过 Translator.create，慢机器会顶到边界）。
async function waitUntil(fn, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await tick(20);
  }
  return false;
}

function boot({ run = true } = {}) {
  const dom = new JSDOM(`<html lang="en"><body>
    <article><p>This is a fairly long English paragraph that should be translated into Chinese by the test double.</p>
    <p>Another sufficiently long paragraph for the translation worker to pick up during this test run.</p>
    <p>A third paragraph with enough characters to be considered a valid translation candidate.</p></article>
  </body></html>`, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://example.com/article" });
  const { window } = dom;
  const calls = [];
  let cancelRequested = false;
  window.Translator = {
    availability: async () => "available",
    create: async () => ({
      translate: async (text) => {
        calls.push(text);
        if (cancelRequested) await new Promise((resolve) => setTimeout(resolve, 40));
        return `译文：${text.slice(0, 20)}`;
      },
      destroy() {}
    })
  };
  // jsdom 不实现 innerText，而翻译脚本按它取正文——缺了它所有段落都会被过滤掉。
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    configurable: true,
    get() { return this.textContent || ""; }
  });
  window.getComputedStyle = () => ({ getPropertyValue: () => "", display: "block", visibility: "visible" });
  window.Element.prototype.getBoundingClientRect = () => ({ width: 500, height: 20, top: 0, left: 0, right: 500, bottom: 20 });
  const ctx = vm.createContext(window);
  if (run) vm.runInContext(source, ctx, { filename: "content-translation.js" });
  return { window, calls, ctx, setCancel: (v) => { cancelRequested = v; } };
}

(async () => {
  console.log("── ① 全局命名空间 ──");
  const a = boot();
  await waitUntil(() => !!a.window.document.querySelector("#lateron-translation-status"));
  check("不再往 window 挂 togglePageTranslation", typeof a.window.togglePageTranslation === "undefined", String(typeof a.window.togglePageTranslation));
  check("不再有明文的 __laterOnTranslationRun 状态对象", !("__laterOnTranslationRun" in a.window), Object.keys(a.window).filter((k) => k.includes("laterOn")).join(","));
  check("状态条上带运行标记", a.window.document.querySelector("#lateron-translation-status")?.dataset.lateronRunning === "1", a.window.document.querySelector("#lateron-translation-status")?.dataset.lateronRunning);
  await waitUntil(() => a.window.document.querySelectorAll(".lateron-inline-translation").length > 0);

  console.log("\n── ② 页面预置的假状态骗不了它 ──");
  const b = boot();
  // 页面脚本想在下次 Alt+2 时触发「恢复原文」，于是伪造一个 active 的运行对象。
  // 这个对象在 boot() 里脚本刚跑完时还没被写（现在不用它了），我们直接塞进去。
  b.window.__laterOnTranslationRun = { active: true, cancelled: false };
  await waitUntil(() => b.calls.length > 0);
  check("页面伪造的全局对象不影响翻译", b.calls.length > 0, `翻译了 ${b.calls.length} 段`);
  check("伪造对象骗不出「恢复原文」提示", !/已恢复原文/.test(b.window.document.querySelector("#lateron-translation-status")?.textContent || ""), b.window.document.querySelector("#lateron-translation-status")?.textContent);

  console.log("\n── ③ 恢复原文的判定只认 DOM ──");
  const c = boot();
  await waitUntil(() => c.window.document.querySelectorAll(".lateron-inline-translation").length > 0);
  const translatedCount = c.window.document.querySelectorAll(".lateron-inline-translation").length;
  check("翻译完确实插入了译文", translatedCount > 0, `${translatedCount} 段`);
  // 有译文元素时，再注入一次脚本应该走「恢复原文」分支：删掉译文，不再调用翻译 API。
  const before = c.calls.length;
  vm.runInContext(source, vm.createContext(c.window), { filename: "content-translation.js (第二次 Alt+2)" });
  await tick(40);
  check("再按一次把译文清掉", c.window.document.querySelectorAll(".lateron-inline-translation").length === 0);
  check("恢复原文时不再调翻译 API", c.calls.length === before, `${before} → ${c.calls.length}`);

  console.log("\n── ④ 页面脚本删掉状态条 = 取消（不依赖全局对象） ──");
  const d = boot();
  await waitUntil(() => !!d.window.document.querySelector("#lateron-translation-status"));
  d.window.document.querySelector("#lateron-translation-status")?.remove();
  await tick(120);
  const inserted = d.window.document.querySelectorAll(".lateron-inline-translation").length;
  check("状态条被摘掉后不再继续插入译文", inserted === 0, `${inserted} 段`);
  check("也不会残留 running 标记", !d.window.document.querySelector('#lateron-translation-status[data-lateron-running="1"]'));

  console.log("\n── ⑤ 失败提示的自动隐藏定时器不能误删下一次的状态条 ──");
  {
    const f = boot({ run: false });
    // 第一次：每段都翻不出来，整次以「没有生成可显示的译文」结束，状态条进入自动隐藏倒计时。
    f.window.Translator.create = async () => ({ translate: async () => { throw new Error("boom"); }, destroy() {} });
    vm.runInContext(source, f.ctx, { filename: "content-translation.js (失败那次)" });
    await waitUntil(() => {
      const el = f.window.document.querySelector("#lateron-translation-status");
      return !!el && !el.dataset.lateronRunning;
    });
    const failedEl = f.window.document.querySelector("#lateron-translation-status");
    check("首次失败留下了错误提示", /没有生成可显示的译文|失败/.test(failedEl?.textContent || ""), failedEl?.textContent);

    // 2.2 秒内再按一次 Alt+2：状态条会被复用，翻译很慢，仍在进行。
    f.window.Translator.create = async () => ({
      translate: async (text) => { await new Promise((resolve) => setTimeout(resolve, 3000)); return `译文：${text.slice(0, 10)}`; },
      destroy() {}
    });
    vm.runInContext(source, f.ctx, { filename: "content-translation.js (紧接着重试)" });
    await tick(120);
    const runningEl = f.window.document.querySelector("#lateron-translation-status");
    check("第二次翻译复用同一张状态条并重新开始", runningEl?.dataset.lateronRunning === "1", runningEl?.dataset.lateronRunning);
    // 跨过第一次的 2.2 秒倒计时：修复前旧定时器会把这张正在用的状态条删掉，
    // worker 看到 isConnected=false 就当成被取消，译文只翻几段就停。
    await tick(2300);
    check("上一次的自动隐藏定时器没有删掉正在用的状态条",
      runningEl?.isConnected === true, `connected=${runningEl?.isConnected}`);
    check("运行标记也还在（worker 不会提前收工）",
      runningEl?.dataset.lateronRunning === "1", runningEl?.dataset.lateronRunning);
    f.window.close();
  }

  console.log(failures ? `\n❌ 有 ${failures} 项失败` : "\n🎉 全部通过");
  if (failures) process.exitCode = 1;
})().catch((error) => { console.error(error); process.exitCode = 1; });
