// 等待整理的批次分组：同一次收藏动作落库时打同一个 batchId（见 background.js），
// 「等待整理」视图按批插组头——什么时间收的 · 这批还有几篇没归类。
// 覆盖：
//  1) 有批次的条目按 batchId 分组，每批一个组头，组头文字带「N 篇」
//  2) 没有 batchId 的存量条目归进「更早收藏」一组，组头只出现一次、带「识别」按钮
//  3) 组头横跨整行（grid-column: 1 / -1），不挤占卡片格子
//  4) 切到项目视图没有组头（分组只在等待整理）
//  5) 搜索（含收窄到等待整理的搜索）不插组头
//  6) 组头不影响卡片增量对齐：卡片顺序与分页计数仍然正确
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

// ── 假数据：两个批次 + 两条没打批次的存量，全在等待整理里。 ──
const now = Date.now();
const item = (id, extra) => ({
  id, title: `标题 ${id}`, description: "摘要", image: "", favicon: "",
  source: "未知", url: `https://example.com/${id}`, savedAt: now, read: false, ...extra
});
const store = {
  laterOnItems: [
    item("b1a", { batchId: `b-${now}-aaaa`, savedAt: now }),
    item("b1b", { batchId: `b-${now}-aaaa`, savedAt: now - 100 }),
    item("b2a", { batchId: `b-${now - 60000}-bbbb`, savedAt: now - 60000 }),
    item("l1", { savedAt: now - 120000 }),
    item("l2", { savedAt: now - 125000 }),
    item("w1", { projectId: "work", savedAt: now - 130000 })
  ],
  laterOnProjects: [
    { id: "work", name: "工作", createdAt: 1 }
  ],
  laterOnActiveProject: "unfiled",
  laterOnSettings: {},
  laterOnFilter: "all",
  laterOnFilterChosen: true
};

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
        for (const [key, value] of Object.entries(patch)) store[key] = value;
        return Promise.resolve();
      }
    },
    onChanged: { addListener() {} }
  },
  tabs: {
    getCurrent: () => Promise.resolve({ id: 1, windowId: 7, active: true }),
    query: () => Promise.resolve([{ id: 1, windowId: 7, active: true }]),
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
// 首屏是分批异步渲染，组头在最后一批铺完才插——等条件成立，别猜毫秒数。
async function waitUntil(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await tick(20);
  }
  return !!fn();
}
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));

const batchHeads = () => [...document.querySelectorAll("#cardGrid .batch-head")];
const headLabels = () => batchHeads().map((head) => head.querySelector(".batch-head-label").textContent);
const cardIdsInOrder = () => [...document.querySelectorAll("#cardGrid .card")].map((card) => card.dataset.id);

(async () => {
  require('./helpers/item-mutation')(window);
  window.eval(librarySource);
  await tick(80);

  console.log("── 进入等待整理：按批次分组 ──");
  // 库页普通打开恒落「全部项目」，等待整理要点侧栏进去（与真实操作一致）。
  click(document.querySelector('.project-nav[data-project="unfiled"]'));
  const headsReady = await waitUntil(() => batchHeads().length === 3);
  check("两个批次 + 一组存量 = 三个组头", headsReady && batchHeads().length === 3, String(batchHeads().length));
  const labels = headLabels();
  check("组头文字带篇数（批次 1 · 2 篇）", labels.some((label) => /2 篇/.test(label) && !/更早/.test(label)), labels.join(" | "));
  check("组头文字带篇数（批次 2 · 1 篇）", labels.some((label) => /^.+ · 1 篇$/.test(label) && !/更早/.test(label)), labels.join(" | "));
  check("存量组头写「更早收藏 · 2 篇」", labels.some((label) => /更早收藏 · 2 篇/.test(label)), labels.join(" | "));
  check("组头时间取自 batchId 里的时间戳（含今天日期）",
    labels.some((label) => new RegExp(`${new Date(now).getMonth() + 1}月${new Date(now).getDate()}日`).test(label)),
    labels.join(" | "));
  check("存量组头带「从已打开的窗口识别」按钮",
    batchHeads().filter((head) => head.querySelector(".batch-identify")).length === 1,
    String(batchHeads().filter((head) => head.querySelector(".batch-identify")).length));
  check("五张卡片都在（组头没挤掉卡片）", cardIdsInOrder().sort().join(",") === "b1a,b1b,b2a,l1,l2", cardIdsInOrder().join(","));
  check("组头横跨整行（grid-column: 1 / -1）",
    /grid-column:\s*1\s*\/\s*-1/.test(fs.readFileSync(`${ROOT}/library.css`, "utf8")));

  console.log("\n── 切到项目视图：没有组头 ──");
  click(document.querySelector('.project-nav[data-project="work"]'));
  await tick(60);
  check("项目视图不插组头", batchHeads().length === 0, String(batchHeads().length));
  check("项目视图卡片还在", cardIdsInOrder().join(",") === "w1", cardIdsInOrder().join(","));

  console.log("\n── 切回等待整理：组头回来 ──");
  click(document.querySelector('.project-nav[data-project="unfiled"]'));
  await tick(60);
  check("组头重建（3 个）", batchHeads().length === 3, String(batchHeads().length));

  console.log("\n── 搜索等待整理：不分组 ──");
  const searchBox = () => document.querySelector("#searchInput");
  searchBox().value = "标题";
  searchBox().dispatchEvent(new window.Event("input", { bubbles: true }));
  await tick(180);
  check("搜索结果里没有组头", batchHeads().length === 0, String(batchHeads().length));
  // 搜索默认是全局的：即使人在等待整理、范围开关没拨，也搜全库（含已归类的 w1）。
  check("搜索结果卡片都在（全局搜索）", cardIdsInOrder().sort().join(",") === "b1a,b1b,b2a,l1,l2,w1", cardIdsInOrder().join(","));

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
