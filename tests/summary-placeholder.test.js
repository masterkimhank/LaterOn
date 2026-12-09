// 侧栏摘要占位归一 —— 入库时没抓到摘要的条目，description 存的是中文哨兵「暂无摘要」。
// 全屏库展示前会把哨兵归一成 i18n 的 noDescription（en 用户看到 "No summary"），
// 侧栏此前漏了这层归一，en 用户会在卡片上看到中文「暂无摘要」。
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "sidepanel.html"), "utf8");
const source = fs.readFileSync(path.join(ROOT, "sidepanel.js"), "utf8");
const i18n = fs.readFileSync(path.join(ROOT, "i18n.js"), "utf8");
const tabNavigation = fs.readFileSync(path.join(ROOT, "tab-navigation.js"), "utf8");
const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (error) => errors.push(String(error?.message || error)));

const dom = new JSDOM(html, {
  runScripts: "outside-only",
  pretendToBeVisual: true,
  url: "chrome-extension://lateron/sidepanel.html",
  virtualConsole
});
const { window } = dom;
const { document } = window;
window.scrollTo = () => {};

const now = Date.now();
const store = {
  laterOnItems: [
    { id: "no-desc", title: "没抓到摘要的", description: "暂无摘要", favicon: "", source: "a.com", projectId: null, url: "https://a.com", savedAt: now - 1000, status: "unread" },
    { id: "has-desc", title: "有摘要的", description: "This is a real summary.", favicon: "", source: "b.com", projectId: null, url: "https://b.com", savedAt: now - 2000, status: "unread" },
    // 两侧空格 + 大小写变体也该被 IS_EMPTY_SUMMARY 认出来
    { id: "spaced", title: "带空格的哨兵", description: " 暂无摘要 ", favicon: "", source: "c.com", projectId: null, url: "https://c.com", savedAt: now - 3000, status: "unread" }
  ],
  laterOnProjects: [],
  laterOnActiveProject: "unfiled",
  // 关键：语言是 en——归一前 en 用户看到的是中文哨兵本体
  laterOnSettings: { language: "en", defaultSort: "newest" }
};
const listeners = [];
window.chrome = {
  storage: {
    local: {
      get(keys) {
        const names = Array.isArray(keys) ? keys : [keys];
        return Promise.resolve(Object.fromEntries(names.filter((key) => key in store).map((key) => [key, store[key]])));
      },
      set(patch) {
        const changes = {};
        for (const [key, value] of Object.entries(patch)) {
          changes[key] = { oldValue: store[key], newValue: value };
          store[key] = value;
        }
        window.setTimeout(() => listeners.forEach((listener) => listener(changes, "local")), 0);
        return Promise.resolve();
      }
    },
    onChanged: { addListener(listener) { listeners.push(listener); } }
  },
  tabs: {
    query: () => Promise.resolve([{ id: 1, windowId: 7, active: true, url: "https://current.com" }]),
    onActivated: { addListener() {} },
    onUpdated: { addListener() {} }
  },
  windows: { getCurrent: () => Promise.resolve({ id: 7 }) },
  runtime: { getURL: (f) => `chrome-extension://lateron/${f}`, sendMessage: () => Promise.resolve({ ok: false }), onMessage: { addListener() {} } }
};

const tick = (ms = 30) => new Promise((resolve) => window.setTimeout(resolve, ms));
const descriptionOf = (id) =>
  [...document.querySelectorAll("#items .item")].find((el) => el.dataset.id === id)?.querySelector(".description")?.textContent;

window.eval(i18n);
window.eval(tabNavigation);
require('./helpers/item-mutation')(window);
window.eval(source);

(async () => {
  await tick(90);
  // 等 getLanguage 的异步链把语言切到 en（ready 是异步的）
  await window.LaterOnI18n?.ready;
  await tick(60);
  const refresh = () => { listeners.forEach((l) => l({ laterOnItems: { newValue: store.laterOnItems } }, "local")); };
  refresh();
  await tick(40);

  assert.strictEqual(descriptionOf("no-desc"), "No summary",
    `哨兵应归一成 en 文案，实际「${descriptionOf("no-desc")}」`);
  assert.strictEqual(descriptionOf("spaced"), "No summary",
    `带空格的哨兵也应归一，实际「${descriptionOf("spaced")}」`);
  assert.strictEqual(descriptionOf("has-desc"), "This is a real summary.",
    `真摘要不能被动过，实际「${descriptionOf("has-desc")}」`);
  assert.deepStrictEqual(errors, [], errors.join(" | "));
  console.log("PASS 侧栏把摘要哨兵按语言归一显示");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
