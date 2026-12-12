// 等待整理的批次交互：点击组头只看这一批（再点解除）+ 右键菜单「移动到批次…」。
// 覆盖：
//  A. 点击组头筛选该批：只显示该批卡片与一个组头，计数文案变化，组头高亮
//  B. 再点同一个组头解除：恢复全部卡片与组头
//  C. 「更早收藏」组头也能筛选（batchKey 为空字符串的边界）
//  D. 搜索时筛选自动清掉；搜索结果不插组头
//  E. 右键「移动到批次…」：候选不含自己所在批，选中后 batchId 真实落库、组头重算
//  F. 移出批次：batchId 置 null，归进「更早收藏」组
//  G. 写失败：内存回滚、报「操作失败」、存储不变（乐观提交兜底）
//  H. 等待整理之外（项目视图）右键没有「移动到批次…」菜单项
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
const BATCH1 = `b-${now}-aaaa`;
const BATCH2 = `b-${now - 60000}-bbbb`;
const item = (id, extra) => ({
  id, title: `标题 ${id}`, description: "摘要", image: "", favicon: "",
  source: "未知", url: `https://example.com/${id}`, savedAt: now, read: false, ...extra
});
const store = {
  laterOnItems: [
    item("b1a", { batchId: BATCH1 }),
    item("b1b", { batchId: BATCH1, savedAt: now - 100 }),
    item("b2a", { batchId: BATCH2, savedAt: now - 60000 }),
    item("l1", { savedAt: now - 120000 }),
    item("l2", { savedAt: now - 125000 }),
    item("w1", { projectId: "work", savedAt: now - 130000 })
  ],
  laterOnProjects: [{ id: "work", name: "工作", createdAt: 1 }],
  laterOnActiveProject: "unfiled",
  laterOnSettings: {},
  laterOnFilter: "all",
  laterOnFilterChosen: true
};

let failNextSet = false;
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
        if (failNextSet) { failNextSet = false; return Promise.reject(new Error("quota")); }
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
window.__failNextSet = () => { failNextSet = true; };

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
const contextMenu = (el) => el.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }));

const batchHeads = () => [...document.querySelectorAll("#cardGrid .batch-head")];
const headLabels = () => batchHeads().map((head) => head.querySelector(".batch-head-label").textContent);
const cardIdsInOrder = () => [...document.querySelectorAll("#cardGrid .card")].map((card) => card.dataset.id);
const countText = () => document.querySelector("#countText")?.textContent || "";
const openMenu = () => document.querySelector(".folder-menu");
const menuLabels = () => [...(openMenu()?.querySelectorAll(".folder-menu-item") || [])].map((button) => button.textContent.trim());
const storedBatch = (id) => (store.laterOnItems.find((entry) => entry.id === id) || {}).batchId;

(async () => {
  require('./helpers/item-mutation')(window);
  window.eval(librarySource);
  await tick(80);

  console.log("── A/B. 点击组头筛选该批，再点解除 ──");
  click(document.querySelector('.project-nav[data-project="unfiled"]'));
  const headsReady = await waitUntil(() => batchHeads().length === 3);
  check("进入等待整理：三个组头", headsReady && batchHeads().length === 3, String(batchHeads().length));

  const firstHead = batchHeads()[0];
  click(firstHead);
  await waitUntil(() => cardIdsInOrder().length === 2);
  check("点批次 1 组头：只剩该批两张卡片", cardIdsInOrder().sort().join(",") === "b1a,b1b", cardIdsInOrder().join(","));
  check("筛选中只有这一个组头", batchHeads().length === 1 && batchHeads()[0].dataset.batchKey === BATCH1, batchHeads().map((h) => h.dataset.batchKey).join("|"));
  check("组头高亮 is-active", batchHeads()[0].classList.contains("is-active"));
  check("计数文案换成「已按批次筛选」", /已按批次筛选/.test(countText()) && /2/.test(countText()), countText());

  click(batchHeads()[0]);
  await waitUntil(() => cardIdsInOrder().length === 5);
  check("再点同一组头：解除筛选，全部回来", cardIdsInOrder().sort().join(",") === "b1a,b1b,b2a,l1,l2", cardIdsInOrder().join(","));
  check("组头恢复三个", batchHeads().length === 3, String(batchHeads().length));

  console.log("\n── C. 「更早收藏」组头筛选 ──");
  const legacyHead = batchHeads().find((head) => head.dataset.batchKey === "");
  click(legacyHead);
  await waitUntil(() => cardIdsInOrder().length === 2);
  check("点更早收藏组头：只剩存量两条", cardIdsInOrder().sort().join(",") === "l1,l2", cardIdsInOrder().join(","));
  click(batchHeads()[0]);
  await waitUntil(() => cardIdsInOrder().length === 5);
  check("再点解除", cardIdsInOrder().length === 5);

  console.log("\n── D. 搜索时筛选自动清掉 ──");
  click(batchHeads().find((head) => head.dataset.batchKey === BATCH2));
  await waitUntil(() => cardIdsInOrder().length === 1);
  const searchBox = document.querySelector("#searchInput");
  searchBox.value = "标题";
  searchBox.dispatchEvent(new window.Event("input", { bubbles: true }));
  await tick(180);
  check("搜索把批次筛选清掉：结果含全部命中（含项目里的 w1）",
    cardIdsInOrder().sort().join(",") === "b1a,b1b,b2a,l1,l2,w1", cardIdsInOrder().join(","));
  searchBox.value = "";
  searchBox.dispatchEvent(new window.Event("input", { bubbles: true }));
  await tick(180);

  console.log("\n── E. 右键「移动到批次…」真实落库 ──");
  const card = document.querySelector('.card[data-id="b2a"]');
  check("等待整理里的卡片存在", !!card);
  contextMenu(card);
  await tick(30);
  check("右键菜单打开了", !!openMenu());
  check("菜单里有「移动到批次…」", menuLabels().includes("移动到批次…"), menuLabels().join(" | "));
  const moveEntry = [...openMenu().querySelectorAll(".folder-menu-item")].find((button) => button.textContent.includes("移动到批次…"));
  click(moveEntry);
  await tick(30);
  const candidates = menuLabels().filter((label) => label !== "标题 b2a");
  check("候选列出批次 1 与更早收藏、不含自己所在批",
    candidates.length === 2 && candidates.some((label) => /· 2 篇/.test(label) && !/更早/.test(label)) && candidates.some((label) => /更早收藏 · 2 篇/.test(label)),
    candidates.join(" | "));
  const batch1Entry = [...openMenu().querySelectorAll(".folder-menu-item")].find((button) => /· 2 篇/.test(button.textContent) && !button.textContent.includes("更早"));
  click(batch1Entry);
  const landed = await waitUntil(() => storedBatch("b2a") === BATCH1);
  check("batchId 真实写进存储（走真实 mutateItems）", landed, String(storedBatch("b2a")));
  await waitUntil(() => headLabels().some((label) => /4 篇/.test(label) && !/更早/.test(label)));
  check("组头重算：批次 1 变 4 篇、批次 2 消失",
    batchHeads().length === 2 && headLabels().some((label) => /更早收藏 · 2 篇/.test(label)), headLabels().join(" | "));
  check("卡片还在（挪批次不删数据）", cardIdsInOrder().sort().join(",") === "b1a,b1b,b2a,l1,l2", cardIdsInOrder().join(","));

  console.log("\n── F. 移出批次归「更早收藏」 ──");
  contextMenu(document.querySelector('.card[data-id="b1a"]'));
  await tick(30);
  click([...openMenu().querySelectorAll(".folder-menu-item")].find((button) => button.textContent.includes("移动到批次…")));
  await tick(30);
  click([...openMenu().querySelectorAll(".folder-menu-item")].find((button) => button.textContent.includes("更早收藏")));
  const cleared = await waitUntil(() => storedBatch("b1a") == null);
  check("batchId 置空（移出批次）", cleared, String(storedBatch("b1a")));
  await waitUntil(() => headLabels().some((label) => /更早收藏 · 3 篇/.test(label)));
  check("组头重算：更早收藏变 3 篇", headLabels().join(" | ").includes("更早收藏 · 3 篇"), headLabels().join(" | "));

  console.log("\n── G. 写失败：回滚 + 报「操作失败」 ──");
  const before = storedBatch("l1");
  window.__failNextSet();
  contextMenu(document.querySelector('.card[data-id="l1"]'));
  await tick(30);
  click([...openMenu().querySelectorAll(".folder-menu-item")].find((button) => button.textContent.includes("移动到批次…")));
  await tick(30);
  click([...openMenu().querySelectorAll(".folder-menu-item")].find((button) => !button.textContent.includes("更早") && /· \d+ 篇/.test(button.textContent)));
  await tick(80);
  check("存储里 batchId 没变", storedBatch("l1") === before, String(storedBatch("l1")));
  // i18n.js 在单测环境不加载，tr 落到 fallback 字典；字典没登记的键就原样显示键名。
  check("弹了「操作失败」", /操作失败|operationFailed/.test(document.querySelector("#toast")?.textContent || ""), document.querySelector("#toast")?.textContent || "(无 toast)");

  console.log("\n── H. 项目视图右键没有「移动到批次…」 ──");
  click(document.querySelector('.project-nav[data-project="work"]'));
  await tick(60);
  contextMenu(document.querySelector('.card[data-id="w1"]'));
  await tick(30);
  check("项目视图菜单里没有「移动到批次…」", !!openMenu() && !menuLabels().includes("移动到批次…"), menuLabels().join(" | "));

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
