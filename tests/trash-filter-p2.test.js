// 回收站上线后，一批「列条目 / 数条目 / 认条目」的旧代码需要把 deletedAt 算进去。
// 这个文件把能独立跑的几处集中钉住：
//  1) settings.js isImportableItem —— 和同步内核同一条校验，坏值不许进门
//  2) library.js projectPickerFolders —— 项目/等待整理的计数不含已删条目
//  3) library.js projectCoverFor / 编辑项目封面候选 —— 已删条目不当项目门面
//  4) library.js / sidepanel.js projectScopeItems —— 关标签页的范围不含已删条目
//  5) background.js countAlreadySaved —— 浮层「已收藏 N 篇」不含已删条目
//  6) sidepanel.js saveSlimCache —— 已删条目不占秒开缓存的槽位
//  7) background.js omnibox 直接输入 URL —— 不命中回收站条目
// 界面比例/坐标这类纯视觉的东西不在这里测（见 e2e 与真机截图）。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");
let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const item = (id, extra = {}) => ({
  id, title: id, url: `https://example.com/${id}`, source: "example.com",
  description: "摘要", image: "", favicon: "", savedAt: 1, status: "unread", ...extra
});
// 按大括号配对切出一个完整函数，比「找下一个 function」稳（后面可能是 init() 或注释）。
function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  const brace = src.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`函数 ${name} 的大括号没配上`);
}

// ── 1) 导入校验 ─────────────────────────────────────────────
{
  const src = read("settings.js");
  const start = src.indexOf("function isImportableItem");
  const rest = src.slice(start + "function isImportableItem".length);
  // 这个函数后面紧跟的是 init() 调用，不是另一个函数声明。
  const end = rest.indexOf("\ninit();");
  const ctx = vm.createContext({ URL, Number });
  vm.runInContext("function isImportableItem" + rest.slice(0, end), ctx);
  const valid = ctx.isImportableItem;
  check("合法条目可导入", valid(item("a")) === true);
  check("deletedAt 缺省可导入", valid(item("a", { deletedAt: null })) === true);
  check("deletedAt 是时间戳可导入", valid(item("a", { deletedAt: 1700000000000 })) === true);
  check("deletedAt 是字符串 → 拒绝", valid(item("a", { deletedAt: "oops" })) === false);
  check("deletedAt 是负数 → 拒绝", valid(item("a", { deletedAt: -1 })) === false);
  check("deletedAt 是小数 → 拒绝", valid(item("a", { deletedAt: 1.5 })) === false);
  check("deletedAt 超出安全整数 → 拒绝", valid(item("a", { deletedAt: Number.MAX_SAFE_INTEGER + 1 })) === false);
  check("网址不是 http(s) → 拒绝", valid(item("a", { url: "javascript:alert(1)" })) === false);
}

// ── 2/3) library.js 里的项目计数与封面 ──────────────────────
// 这几处函数互相调用，切一大段出来跑（浏览器 API 全用桩顶掉）。
{
  const src = read("library.js");
  const segment = sliceFunction(src, "projectPickerFolders") + "\n" + sliceFunction(src, "projectCoverFor");
  const store = {
    laterOnItems: [
      item("live", { projectId: "p1", image: "https://example.com/live.jpg" }),
      item("trashed", { projectId: "p1", image: "https://example.com/trashed.jpg", deletedAt: 1000 }),
      item("unfiled-trashed", { deletedAt: 2000 })
    ],
    laterOnProjects: [{ id: "p1", name: "项目一" }]
  };
  const sandbox = {
    console, JSON, Math, Date, Number, String, Array, Object, Set, Map,
    URL, RegExp, Boolean, isNaN, parseInt, parseFloat, Error,
    tr: (key) => key,
    chrome: { storage: { local: { async get() { return {}; }, async set() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // 补齐这些函数体里引用到的上层变量/函数（都跟本测试无关，给最小实现）。
  vm.runInContext(`
    const STORAGE_KEY = "laterOnItems";
    const PROJECTS_KEY = "laterOnProjects";
    const COVERS_KEY = "laterOnCovers";
    const ORDER_KEY = "laterOnOrder";
    const CURRENT_ITEM_KEY = "laterOnCurrentItem";
    const FILTER_KEY = "laterOnFilter";
    const FILTER_CHOSEN_KEY = "laterOnFilterChosen";
    const PIN_FILL_PATH = "";
    let items = ${JSON.stringify(store.laterOnItems)};
    let projects = ${JSON.stringify(store.laterOnProjects)};
    let projectCoverById = {};
    const activeProject = "all";
    const settings = {};
    const covers = {};
    const orders = {};
    const tr = (key) => key;
    function resolveImage(it) { return it?.image || ""; }
    function itemIsArchived() { return false; }
    function isWebUrl() { return true; }
    function safeHostname() { return "example.com"; }
    function formatTime() { return ""; }
    function trWithCount() { return ""; }
  `, sandbox);
  vm.runInContext(segment, sandbox, { filename: "library.js (project helpers)" });

  const folders = sandbox.projectPickerFolders();
  check("项目选择器：已删条目不计入项目数", folders.find((f) => f.id === "p1")?.count === 1, JSON.stringify(folders.map((f) => [f.id, f.count])));
  check("项目选择器：已删条目不计入等待整理", folders.find((f) => f.id === "")?.count === 0, JSON.stringify(folders.map((f) => [f.id, f.count])));
  check("项目封面不取已删条目的图", sandbox.projectCoverFor("p1") === "https://example.com/live.jpg", String(sandbox.projectCoverFor("p1")));

  const dialogSrc = read("library.js");
  const candStart = dialogSrc.indexOf("  const candidates = items");
  const candEnd = dialogSrc.indexOf("  const storedPick = pickAlive", candStart);
  // 语句末尾把 const 的值显式 return 出来，vm 里 const 不会挂到 context 对象上。
  const candidatesSrc = dialogSrc.slice(candStart, candEnd) + "\ncandidates;";
  const ctx2 = vm.createContext({ items: store.laterOnItems, projectId: "p1", resolveImage: (it) => it.image, Number });
  const candidates = vm.runInContext(candidatesSrc, ctx2);
  check("编辑项目的封面候选不含已删条目", candidates.length === 1 && candidates[0].id === "live", JSON.stringify(candidates.map((c) => c.id)));
}

// ── 4) 两个文件的 projectScopeItems ─────────────────────────
for (const file of ["library.js", "sidepanel.js"]) {
  const src = read(file);
  const start = src.indexOf("function projectScopeItems");
  const rest = src.slice(start + "function projectScopeItems".length);
  const end = rest.indexOf("\nfunction ") + 1;
  const ctx = vm.createContext({
    items: [
      item("live", { projectId: "p1" }),
      item("trashed", { projectId: "p1", deletedAt: 1000 }),
      item("live-unfiled"),
      item("trashed-unfiled", { deletedAt: 2000 })
    ]
  });
  vm.runInContext("function projectScopeItems" + rest.slice(0, end), ctx);
  const inProject = ctx.projectScopeItems("p1").map((it) => it.id);
  const unfiled = ctx.projectScopeItems("unfiled").map((it) => it.id);
  check(`${file}：项目范围不含已删条目`, inProject.join(",") === "live", inProject.join(","));
  check(`${file}：等待整理范围不含已删条目`, unfiled.join(",") === "live-unfiled", unfiled.join(","));
}

// ── 5) 批量收藏浮层的「已收藏 N 篇」 ────────────────────────
{
  const src = read("background.js");
  const start = src.indexOf("function countAlreadySaved");
  const rest = src.slice(start + "function countAlreadySaved".length);
  const end = rest.indexOf("\nfunction ") + 1;
  const ctx = vm.createContext({
    findSameArticleIndex(items, candidate) {
      return items.findIndex((entry) => entry.url === candidate.url || entry.title === candidate.title);
    }
  });
  vm.runInContext("function countAlreadySaved" + rest.slice(0, end), ctx);
  const items = [item("live", { title: "A", url: "https://x.com/a" }), item("trashed", { title: "B", url: "https://x.com/b", deletedAt: 1 })];
  const tabs = [{ title: "A", url: "https://x.com/a" }, { title: "B", url: "https://x.com/b" }];
  check("浮层计数不含回收站条目", ctx.countAlreadySaved(items, tabs) === 1, String(ctx.countAlreadySaved(items, tabs)));
}

// ── 6) 侧栏秒开缓存 ─────────────────────────────────────────
{
  const src = read("sidepanel.js");
  const line = src.split(/\r?\n/).find((l) => l.includes("JSON.stringify(items.filter") && l.includes("CACHE_PREVIEW_LIMIT"));
  check("秒开缓存的快照先过滤 deletedAt", !!line && /!item\.deletedAt/.test(line), line || "没找到快照那行");
  const limit = Number(/const CACHE_PREVIEW_LIMIT = (\d+)/.exec(src)?.[1]);
  check("缓存仍只留前 N 条（口径没变）", limit > 0, `CACHE_PREVIEW_LIMIT=${limit}`);
}

// ── 7) 地址栏输入完整 URL ───────────────────────────────────
{
  const src = read("background.js");
  const marker = "chrome.omnibox?.onInputEntered";
  const start = src.indexOf(marker);
  const block = src.slice(start, start + 700);
  const findLine = block.split(/\r?\n/).find((l) => l.includes("normalizeUrl(entry.url)"));
  check("地址栏直接输 URL 时跳过回收站条目", !!findLine && /!entry\.deletedAt/.test(findLine), findLine || "没找到命中那行");
}

console.log(failures ? `\n❌ 有 ${failures} 项失败` : "\n🎉 全部通过");
if (failures) process.exitCode = 1;
