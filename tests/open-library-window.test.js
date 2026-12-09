// 「展开全屏」的窗口跟随：人在 B 窗口的侧栏点「展开全屏」，收藏库应该跟着人走
// （从 A 窗口挪过来，或就在 B 窗口新建），而不是把焦点拽回 A——
// 那会像「点了没反应」，人在 B 窗口盯着屏幕等不出任何东西。
// 用真实 background.js 里的 openLibrary 跑（不在桩里重写逻辑）。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const source = fs.readFileSync(`${ROOT}/background.js`, "utf8");
const start = source.indexOf("async function openLibrary(");
const end = source.indexOf("// 在网页里提取标题");
if (start < 0 || end < 0 || end <= start) throw new Error("openLibrary 没切出来");

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};

const LIB_URL = "chrome-extension://lateron/library.html";

function makeSandbox({ tabs = [], moveError = null } = {}) {
  const calls = { move: [], update: [], create: [], focus: [] };
  const chrome = {
    runtime: { getURL: () => LIB_URL },
    tabs: {
      query: () => Promise.resolve(tabs),
      update: (id, patch) => { calls.update.push({ id, patch }); return Promise.resolve({ id, ...patch }); },
      move: (id, opts) => {
        calls.move.push({ id, opts });
        if (moveError) return Promise.reject(new Error(moveError));
        return Promise.resolve({ id, ...opts });
      },
      create: (opts) => { calls.create.push(opts); return Promise.resolve({ id: 99 }); }
    },
    windows: {
      update: (id, opts) => { calls.focus.push(id); return Promise.resolve({ id }); }
    }
  };
  const context = vm.createContext({ chrome, URL, Number, Promise, console });
  vm.runInContext(source.slice(start, end), context);
  return { openLibrary: context.openLibrary, calls };
}

const libTab = (id, windowId, url = LIB_URL) => ({ id, windowId, url, pendingUrl: "" });

(async () => {
  console.log("── 库页在旧窗口 A，人在窗口 B ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [libTab(1, 1)] });
    await openLibrary({ source: "sidepanel", windowId: 2, projectId: "" });
    check("库页被挪到 B 窗口（单实例，只挪不新建）",
      calls.move.length === 1 && calls.move[0].opts.windowId === 2 && calls.move[0].opts.index === -1,
      JSON.stringify(calls.move));
    check("挪完在 B 窗口激活",
      calls.update.length === 1 && calls.update[0].patch.active === true && calls.move[0].id === calls.update[0].id,
      JSON.stringify(calls.update));
    check("焦点落在 B 窗口，不再拽回 A",
      calls.focus.length === 1 && calls.focus[0] === 2, JSON.stringify(calls.focus));
  }

  console.log("\n── 库页已经就在当前窗口 ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [libTab(1, 2)] });
    await openLibrary({ source: "sidepanel", windowId: 2, projectId: "" });
    check("不挪窗口", calls.move.length === 0, JSON.stringify(calls.move));
    check("焦点落在当前窗口（2）", calls.focus.join(",") === "2", JSON.stringify(calls.focus));
  }

  console.log("\n── 当前窗口还没有库页 ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [] });
    await openLibrary({ source: "sidepanel", windowId: 2, projectId: "" });
    check("在 B 窗口新建（不是聚焦窗口随缘）",
      calls.create.length === 1 && calls.create[0].windowId === 2 && String(calls.create[0].url).startsWith(LIB_URL),
      JSON.stringify(calls.create));
    check("新建不触发 focus 也不触发 move",
      calls.move.length === 0 && calls.focus.length === 0, JSON.stringify(calls.focus));
  }

  console.log("\n── 非侧栏入口（工具栏 / 地址栏）保持原行为 ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [libTab(1, 1)] });
    await openLibrary(null);
    check("不带 windowId 时库页不挪", calls.move.length === 0, JSON.stringify(calls.move));
    check("焦点落在库页所在窗口（1）", calls.focus.join(",") === "1", JSON.stringify(calls.focus));
  }
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [] });
    await openLibrary(null);
    check("不带 windowId 时新建不带 windowId（浏览器默认开在聚焦窗口）",
      calls.create.length === 1 && !("windowId" in calls.create[0]), JSON.stringify(calls.create));
  }

  console.log("\n── 目标窗口刚被关掉：move 失败要回退，不能崩 ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [libTab(1, 1)], moveError: "No window with id: 2" });
    await openLibrary({ source: "sidepanel", windowId: 2, projectId: "" });
    check("move 失败后仍激活库页（留在 A）",
      calls.update.length === 1 && calls.update[0].id === 1, JSON.stringify(calls.update));
    check("焦点回退到库页所在窗口（A=1）", calls.focus.join(",") === "1", JSON.stringify(calls.focus));
  }

  console.log("\n── 侧栏现场参数仍然带上 ──");
  {
    const { openLibrary, calls } = makeSandbox({ tabs: [] });
    await openLibrary({ source: "sidepanel", windowId: 2, projectId: "work", filter: "unread", focusItemId: "i9" });
    const created = calls.create[0] || {};
    check("URL 带上 from=sidepanel / project / filter / focus",
      typeof created.url === "string" && created.url.includes("from=sidepanel")
        && created.url.includes("project=work") && created.url.includes("focus=i9"),
      created.url);
  }

  console.log(failures ? `\n❌ 有 ${failures} 项没通过` : "\n🎉 全部通过");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error("测试崩溃：", error);
  process.exit(1);
});
