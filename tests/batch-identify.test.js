// 「从已打开的窗口识别」：把没有 batchId 的存量条目按当前打开窗口的标签网址
// 归成一批（点「更早收藏」组头上的按钮触发）。
// 覆盖：
//  1) 网址命中的条目拿到同一个新批次号，写进存储、内存同步更新
//  2) 没命中的条目不动，留在「更早收藏」组里
//  3) hash 不同但路径相同也算同一页（split("#") 归一）
//  4) 一个都对不上时不写存储，只提示
//  5) 识别后组头重算：更早收藏的计数变少，出现新批次组头
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const html = fs.readFileSync(`${ROOT}/library.html`, "utf8");
const librarySource = fs.readFileSync(`${ROOT}/library.js`, "utf8");

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (error) => errors.push(String(error?.message || error)));
virtualConsole.on("error", (message) => errors.push(String(message)));

const dom = new JSDOM(html, {
  runScripts: "outside-only",
  pretendToBeVisual: true,
  url: "chrome-extension://lateron/library.html",
  virtualConsole
});
const { window } = dom;
const { document } = window;

const now = Date.now();
const item = (id, extra) => ({
  id, title: `标题 ${id}`, description: "摘要", image: "", favicon: "",
  source: "未知", url: `https://example.com/${id}`, savedAt: now, read: false, ...extra
});
// 两批旧收藏 + 三条存量：l1 开着（hash 不同也算）、l2 没开、l3 开着。
const store = {
  laterOnItems: [
    item("b1a", { batchId: `b-${now}-aaaa`, savedAt: now }),
    item("l1", { url: "https://example.com/open-a", savedAt: now - 1000 }),
    item("l2", { url: "https://example.com/closed", savedAt: now - 2000 }),
    item("l3", { url: "https://example.com/open-b#section", savedAt: now - 3000 })
  ],
  laterOnProjects: [],
  laterOnSettings: {},
  laterOnFilter: "all",
  laterOnFilterChosen: true
};
let setCalls = 0;

const toastMessages = [];
window.chrome = {
  storage: {
    local: {
      get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (key in store) out[key] = store[key];
        return Promise.resolve(out);
      },
      set(patch) {
        setCalls += 1;
        for (const [key, value] of Object.entries(patch)) store[key] = value;
        return Promise.resolve();
      }
    },
    onChanged: { addListener() {} }
  },
  tabs: {
    getCurrent: () => Promise.resolve({ id: 1, windowId: 7, active: true }),
    query: () => Promise.resolve([
      { id: 1, windowId: 7, url: "https://example.com/open-a#hash" },
      { id: 2, windowId: 7, url: "https://example.com/open-b" },
      { id: 3, windowId: 8, url: "https://other.com/somewhere" }
    ]),
    update: () => Promise.resolve({ id: 1 }),
    create: () => Promise.resolve({ id: 9 })
  },
  windows: { getCurrent: () => Promise.resolve({ id: 7 }) },
  sidePanel: { open: () => Promise.resolve() },
  runtime: {
    getURL: (p) => `chrome-extension://lateron/${p}`,
    sendMessage: () => Promise.resolve({ ready: true }),
    onMessage: { addListener() {} }
  }
};

if (typeof window.crypto?.randomUUID !== "function") {
  Object.defineProperty(window, "crypto", { configurable: true, value: { randomUUID: () => `fake-${Math.random().toString(36).slice(2)}` } });
}
window.scrollTo = () => {};

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const tick = (ms = 20) => new Promise((resolve) => window.setTimeout(resolve, ms));
async function waitUntil(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await tick(20);
  }
  return !!fn();
}
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));

const itemById = (id) => store.laterOnItems.find((entry) => entry.id === id);
const batchHeads = () => [...document.querySelectorAll("#cardGrid .batch-head")];
const headLabels = () => batchHeads().map((head) => head.querySelector(".batch-head-label").textContent);

(async () => {
  require('./helpers/item-mutation')(window);
  window.eval(librarySource);
  await tick(80);

  console.log("── 准备：进等待整理，看到「更早收藏」组头 ──");
  click(document.querySelector('.project-nav[data-project="unfiled"]'));
  check("存量组头出现了（带识别按钮）", await waitUntil(() => {
    const head = batchHeads().find((h) => h.querySelector(".batch-identify"));
    return !!head && /更早收藏 · 3 篇/.test(head.textContent);
  }), headLabels().join(" | "));

  console.log("\n── 点「从已打开的窗口识别」 ──");
  setCalls = 0;
  click(batchHeads().find((head) => head.querySelector(".batch-identify")).querySelector(".batch-identify"));
  await waitUntil(() => setCalls > 0);
  await tick(60);
  check("存储写了一次", setCalls >= 1, String(setCalls));
  const afterL1 = itemById("l1").batchId;
  const afterL3 = itemById("l3").batchId;
  check("l1 归入了新批次", typeof afterL1 === "string" && /^b-\d+-/.test(afterL1), String(afterL1));
  check("l3（hash 不同路径相同）归入同一批", afterL3 === afterL1, String(afterL3));
  check("没开着的 l2 不动", itemById("l2").batchId === undefined, String(itemById("l2").batchId));
  check("已有批次的 b1a 不被动", itemById("b1a").batchId === `b-${now}-aaaa`, String(itemById("b1a").batchId));
  check("新批次组头出现（2 篇）", await waitUntil(() => headLabels().some((label) => /^.+ · 2 篇$/.test(label) && !/更早/.test(label))), headLabels().join(" | "));
  check("更早收藏组头只剩 l2（1 篇）", await waitUntil(() => headLabels().some((label) => /更早收藏 · 1 篇/.test(label))), headLabels().join(" | "));

  console.log("\n── 全都认不出时不写存储 ──");
  // 把剩下的 l2 也对不上：当前窗口里没有它的网址。
  setCalls = 0;
  const headBefore = batchHeads().find((head) => head.querySelector(".batch-identify"));
  if (headBefore) {
    click(headBefore.querySelector(".batch-identify"));
    await tick(80);
  }
  check("没有命中就不写存储", setCalls === 0, String(setCalls));
  check("l2 仍然没有批次", itemById("l2").batchId === undefined, String(itemById("l2").batchId));

  if (errors.length) {
    check("整个过程没有出现未捕获的错误", false, errors.join("; "));
  } else {
    check("整个过程没有出现未捕获的错误", true);
  }

  console.log(failures ? `\n❌ 有 ${failures} 项没通过` : "\n🎉 全部通过");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error("测试崩溃：", error);
  process.exit(1);
});
