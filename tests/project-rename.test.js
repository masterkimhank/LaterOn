// 项目重命名 —— 验证：
//  1) 正常改名：写进存储，toast 说「已重命名为…」
//  2) 写失败（storage.set 被拒）：侧栏把名字拨回旧值，toast 报「操作失败」，
//     绝不留在「界面上是新名字、重开就变回去」的假状态（这是乐观提交没兜底的坑）
//  3) 重名会被拦下，不发起写入
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const html = fs.readFileSync(`${ROOT}/library.html`, "utf8");
const librarySource = fs.readFileSync(`${ROOT}/library.js`, "utf8");
const dialogSource = fs.readFileSync(`${ROOT}/dialog.js`, "utf8");
const i18nSource = fs.readFileSync(`${ROOT}/i18n.js`, "utf8");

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

const store = {
  laterOnItems: [
    { id: "i1", title: "文章一", description: "一", image: "", favicon: "", source: "a.com", projectId: "p2", url: "https://a.com/1", savedAt: 1000, read: true }
  ],
  laterOnProjects: [
    { id: "p1", name: "工作", createdAt: 1 },
    { id: "p2", name: "稍后细读", createdAt: 2 }
  ],
  laterOnActiveProject: "all",
  laterOnSettings: {}
};
const changeListeners = [];
let failNextSet = false;

window.chrome = {
  storage: {
    local: {
      get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
        return Promise.resolve(out);
      },
      set(patch) {
        if (failNextSet) { failNextSet = false; return Promise.reject(new Error("quota")); }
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
  tabs: { query: () => Promise.resolve([{ id: 1, windowId: 1 }]), create: () => Promise.resolve({ id: 2 }) },
  windows: { getCurrent: () => Promise.resolve({ id: 1 }) },
  runtime: {
    getURL: (p) => `chrome-extension://lateron/${p}`,
    sendMessage: () => Promise.resolve({ ready: true }),
    onMessage: { addListener() {} }
  }
};

const tick = (ms = 20) => new Promise((resolve) => window.setTimeout(resolve, ms));
let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${ok ? "" : "  → " + (extra ?? "")}`);
  if (!ok) failures += 1;
};
const projectName = () => store.laterOnProjects.find((p) => p.id === "p1").name;
const sidebarName = () => [...document.querySelectorAll(".project-nav")].find((el) => el.dataset.project === "p1")?.textContent.trim();
const toastText = () => document.querySelector("#toast")?.textContent || "";

(async () => {
  window.eval(i18nSource);
  window.eval(dialogSource);
  require('./helpers/item-mutation')(window);
  window.eval(librarySource);
  await tick(60);

  // ── ① 正常改名 ──
  console.log("\n── ① 正常改名 ──");
  window.startRename("p1", "工作");
  const input = document.querySelector(".project-rename");
  check("改名框出现了", !!input);
  input.value = "深度工作";
  await window.commitRename("p1", input);
  await tick(20);
  check("存储里改成了新名字", projectName() === "深度工作", projectName());
  check("toast 说「已重命名为…」", toastText().includes("已重命名为"), toastText());

  // ── ② 写失败：回滚侧栏，报「操作失败」 ──
  // 注意用和生产完全一样的触发方式：blur 事件里 fire-and-forget 地调 commitRename。
  // 直接 await 的话，旧实现的 rejection 会砸到测试自己头上变成「崩溃红」，
  // 而生产里它是没人接的——正好掩盖「静默失败」这个要修的点。
  console.log("\n── ② 写失败要回滚 ──");
  failNextSet = true;
  window.startRename("p1", "深度工作");
  const input2 = document.querySelector(".project-rename");
  input2.value = "胡乱起的名";
  input2.dispatchEvent(new window.Event("blur"));
  await tick(30);
  check("侧栏名字拨回旧值（界面上不留假名字）", projectName() === "深度工作", projectName());
  check("侧栏渲染的也是旧值", (sidebarName() || "").includes("深度工作"), sidebarName());
  check("toast 报「操作失败」而不是「已重命名」", toastText().includes("操作失败"), toastText());
  check("没有脚本错误", errors.length === 0, errors.join(" | "));

  // ── ③ 重名拦截 ──
  console.log("\n── ③ 重名拦截 ──");
  const writesBefore = changeListeners.length;
  window.startRename("p1", "深度工作");
  const input3 = document.querySelector(".project-rename");
  input3.value = "稍后细读";
  input3.dispatchEvent(new window.Event("blur"));
  await tick(30);
  check("重名被拦下，名字没变", projectName() === "深度工作", projectName());
  check("toast 提示已有同名项目", toastText().includes("已有同名项目"), toastText());

  console.log(failures ? `\n❌ 有 ${failures} 项没通过` : "\n🎉 全部通过");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
