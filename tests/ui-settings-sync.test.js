// 设置改动在两个已打开界面之间的同步：
//  1) 设置页切语言后，收藏库要自己重新取词条并重绘（不能等手动刷新）
//  2) 卡片上「所属项目」浮层要跟着用户选的主题，而不是永远 "system"
//  3) 诊断区的「最近一次错误」行有 [hidden] 兜底（display:flex 会压过浏览器默认规则）
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const html = fs.readFileSync(`${ROOT}/library.html`, "utf8");
const i18nSource = fs.readFileSync(`${ROOT}/i18n.js`, "utf8");
const librarySource = fs.readFileSync(`${ROOT}/library.js`, "utf8");
const settingsCss = fs.readFileSync(`${ROOT}/settings.css`, "utf8");

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (error) => errors.push(String(error?.message || error)));
virtualConsole.on("error", (message) => errors.push(String(message)));

const dom = new JSDOM(html, {
  runScripts: "outside-only",
  pretendToBeVisual: true,
  // 从侧栏展开到具体项目才是卡片列表；直接打开 library.html 会固定在「全部项目」图板。
  url: "chrome-extension://lateron/library.html?from=sidepanel&project=work",
  virtualConsole
});
const { window } = dom;
const { document } = window;

const now = Date.now();
const item = (id, extra) => ({
  id, title: `标题 ${id}`, description: "摘要", image: "", favicon: "",
  source: "未知", url: `https://example.com/${id}`, savedAt: now, read: false, ...extra
});
const store = {
  laterOnItems: [
    item("a1", { title: "工作里的甲", projectId: "work", savedAt: now - 500 }),
    item("a2", { title: "没归类的乙", savedAt: now - 1000 })
  ],
  laterOnProjects: [{ id: "work", name: "工作", createdAt: 1 }],
  // 具体项目 = 卡片列表（「全部项目」是图板，卡片上没有所属项目控件）。
  laterOnActiveProject: "work",
  laterOnSettings: { language: "zh-CN", theme: "dark", defaultSort: "newest" },
  laterOnFilter: "all",
  laterOnFilterChosen: true,
  laterOnCovers: {},
  laterOnOrder: {}
};

const changeListeners = [];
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
        const changes = {};
        for (const [key, value] of Object.entries(patch)) {
          changes[key] = { oldValue: store[key], newValue: value };
          store[key] = value;
        }
        window.setTimeout(() => changeListeners.forEach((fn) => fn(changes, "local")), 0);
        return Promise.resolve();
      }
    },
    onChanged: { addListener(fn) { changeListeners.push(fn); } }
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
window.scrollTo = () => {};
window.LaterOnDialog = { confirm: async () => true, prompt: async () => null };
if (typeof window.crypto?.randomUUID !== "function") {
  Object.defineProperty(window, "crypto", { configurable: true, value: { randomUUID: () => `fake-${Math.random().toString(36).slice(2)}` } });
}

// 浮层本体不加载，只记录调用参数——这里验的是「传进去的主题对不对」。
const pickerCalls = [];
window.openFolderPicker = (options) => { pickerCalls.push(options); };

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const tick = (ms = 30) => new Promise((resolve) => window.setTimeout(resolve, ms));
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
const firstSelect = () => document.querySelector("#cardGrid .card .project-select");

(async () => {
  window.eval(i18nSource);
  window.eval(librarySource);
  await tick(100);

  console.log("── ① 初始语言与主题 ──");
  check("初始是中文", document.documentElement.lang === "zh-CN", document.documentElement.lang);
  check("回收站入口是中文「回收站」",
    document.querySelector('#openTrash [data-i18n="trash"]')?.textContent === "回收站",
    document.querySelector('#openTrash [data-i18n="trash"]')?.textContent);

  console.log("\n── ② 卡片浮层跟随用户选的深色主题 ──");
  check("（准备）卡片上有所属项目控件", !!firstSelect());
  click(firstSelect());
  await tick(20);
  check("浮层收到 theme=dark（不是永远 system）", pickerCalls.at(-1)?.theme === "dark", pickerCalls.at(-1)?.theme);

  console.log("\n── ③ 另一个标签页切英文：库页不刷新也跟着变 ──");
  await window.chrome.storage.local.set({
    laterOnSettings: { language: "en", theme: "dark", defaultSort: "newest" }
  });
  await tick(160);
  check("<html lang> 变成 en", document.documentElement.lang === "en", document.documentElement.lang);
  check("静态文案重新翻译（回收站 → Trash）",
    document.querySelector('#openTrash [data-i18n="trash"]')?.textContent === "Trash",
    document.querySelector('#openTrash [data-i18n="trash"]')?.textContent);
  check("卡片列表仍然在（重绘没有把数据弄丢）", document.querySelectorAll("#cardGrid .card").length === 1,
    String(document.querySelectorAll("#cardGrid .card").length));
  click(firstSelect());
  await tick(20);
  check("切语言后浮层仍用用户选的主题", pickerCalls.at(-1)?.theme === "dark", pickerCalls.at(-1)?.theme);
  check("浮层语言也跟着切到 en", pickerCalls.at(-1)?.language === "en", pickerCalls.at(-1)?.language);

  console.log("\n── ④ 设置页诊断行的 [hidden] 兜底 ──");
  check("settings.css 有 .setting-row[hidden]{display:none}",
    /\.setting-row\[hidden\]\s*\{\s*display:\s*none/.test(settingsCss));

  console.log("\n── 页面错误 ──");
  check("整个过程没有未捕获的错误", errors.length === 0, errors.join(" | "));

  console.log(failures ? `\n有 ${failures} 项失败` : "\n全部检查通过 🎉");
  process.exit(failures ? 1 : 0);
})();
