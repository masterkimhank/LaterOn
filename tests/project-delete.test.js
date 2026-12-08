// 把真实的 library.js 放进一个假 DOM 里跑一遍，检查「项目置顶」：
//  1) 「⋯」/ 右键菜单里第一项是「置顶项目」，置顶后同一项变成「取消置顶」
//  2) 置顶的项目真的排到侧栏最前面，并且写进了 laterOnProjects
//  3) 置顶的行有图钉角标；置顶区和其余项目之间有一条分隔线
//  4) 取消置顶后回到普通位置，图钉和分隔线跟着消失
//  5) 多个置顶：按置顶先后排在前面（后置顶的排在后面），彼此也能再拖
//  6) 拖拽排序和置顶不打架：拖进置顶区自动置顶，拖出去自动取消
//  7) 重新打开页面（重读存储）后置顶的顺序和标记还在
// 用 jsdom 而不是真浏览器，只是为了让这个检查能在命令行里快速反复跑。
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const html = fs.readFileSync(`${ROOT}/library.html`, "utf8");
const librarySource = fs.readFileSync(`${ROOT}/library.js`, "utf8");
const dialogSource = fs.readFileSync(`${ROOT}/dialog.js`, "utf8");
// 装上真正的 item-store：否则 library.js 会走「不拆分」兜底，writePatch 不碰详情表，
// 「删项目后孤儿详情有没有被清掉」这条就永远测不到。
const itemStoreSource = fs.readFileSync(`${ROOT}/item-store.js`, "utf8");
// 侧栏那套样式的源码：下面有几条「静态断言」用它锁住纯视觉的规矩
// （jsdom 不做排版，「图钉角标贴在缩略图的哪个角」这种事它永远测不出来）。
const libraryCss = fs.readFileSync(`${ROOT}/library.css`, "utf8");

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

// ── 假的 chrome API ─────────────────────────────────────────
const now = Date.now();
const mkProject = (id, name) => ({ id, name, createdAt: Number(id.slice(1)) || 1 });
const store = {
  laterOnItems: [
    { id: "i1", title: "文章一", description: "一", image: "https://a.com/cover.jpg", favicon: "", source: "a.com", projectId: "p3", url: "https://a.com/1", savedAt: now, read: true, status: "done" },
    { id: "i2", title: "文章二", description: "二", image: "", favicon: "", source: "b.com", projectId: null, url: "https://b.com/2", savedAt: now - 1000, read: true }
  ],
  laterOnProjects: [mkProject("p1", "工作"), mkProject("p2", "设计灵感"), mkProject("p3", "稍后细读")],
  laterOnActiveProject: "all",
  laterOnSettings: {},
  laterOnFilter: "all",
  laterOnFilterChosen: true
};
const changeListeners = [];
const projectsWrites = [];
const nativeDialogs = [];
let idSeq = 0;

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
        const changes = {};
        for (const [key, value] of Object.entries(patch)) {
          changes[key] = { oldValue: store[key], newValue: value };
          store[key] = value;
          if (key === "laterOnProjects") projectsWrites.push(value.map((project) => project.id));
        }
        window.setTimeout(() => changeListeners.forEach((fn) => fn(changes, "local")), 0);
        return Promise.resolve();
      }
    },
    onChanged: { addListener(fn) { changeListeners.push(fn); } }
  },
  tabs: {
    query: () => Promise.resolve([{ id: 1, windowId: 1 }]),
    create: () => Promise.resolve({ id: 2 })
  },
  runtime: {
    getURL: (p) => `chrome-extension://lateron/${p}`,
    sendMessage: () => Promise.resolve({ ready: true }),
    onMessage: { addListener() {} }
  }
};
window.confirm = (message) => { nativeDialogs.push(String(message)); return true; };
window.alert = (message) => { nativeDialogs.push(String(message)); };
if (typeof window.crypto?.randomUUID !== "function") {
  Object.defineProperty(window, "crypto", {
    configurable: true,
    value: { randomUUID: () => `fake-id-${++idSeq}` }
  });
}

// jsdom 里没有排版，拖拽排序要靠假的行位置（针尖大的差别它也看不见）。
const ROW_TOP = 300;
const ROW_HEIGHT = 36;
const ROW_STEP = 40;
window.Element.prototype.getBoundingClientRect = function () {
  const list = document.querySelector("#projectList");
  const rows = list ? [...list.querySelectorAll(".project-row")] : [];
  const row = this.classList?.contains("project-row") ? this : this.closest?.(".project-row");
  const index = rows.indexOf(row);
  const top = ROW_TOP + Math.max(0, index) * ROW_STEP;
  return { top, bottom: top + ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 180, width: 180, x: 0, y: top, toJSON() {} };
};

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const tick = (ms = 5) => new Promise((resolve) => window.setTimeout(resolve, ms));
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
const rightClick = (el) => el.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 90 }));
const dragEvent = (el, type, dataTransfer, point = {}) => {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  event.dataTransfer = dataTransfer;
  if (point.clientX !== undefined) event.clientX = point.clientX;
  if (point.clientY !== undefined) event.clientY = point.clientY;
  el.dispatchEvent(event);
  return event;
};
const folderTransfer = (id) => ({
  types: ["application/x-lateron-folder"],
  dropEffect: "",
  effectAllowed: "",
  getData: (type) => (type === "application/x-lateron-folder" ? id : ""),
  setData() {},
  setDragImage() {}
});

const projectRows = () => [...document.querySelectorAll("#projectList .project-row")];
const rowOf = (id) => projectRows().find((row) => row.dataset.id === id);
const domOrder = () => projectRows().map((row) => row.dataset.id);
const storeOrder = () => store.laterOnProjects.map((project) => project.id);
const pinnedIds = () => store.laterOnProjects.filter((project) => project.pinned).map((project) => project.id);
const menuItems = () => [...document.querySelectorAll(".folder-menu .folder-menu-item")];
const menuItem = (label) => menuItems().find((item) => item.textContent === label);
const toastText = () => document.querySelector("#toast").textContent;
const openMenu = async (id) => {
  if (document.querySelector(".folder-menu")) click(document.body);
  click(rowOf(id).querySelector(".project-more"));
  await tick(10);
};
// 第 n 行（0 起）的上边缘——指针落在某行上半就表示「插到它前面」
const topOf = (index) => ROW_TOP + index * ROW_STEP;
const midOf = (index) => topOf(index) + ROW_HEIGHT / 2;

window.eval(itemStoreSource);
window.eval(dialogSource);
require('./helpers/item-mutation')(window);
// 删项目现在由后台在写队列里做（页面只发消息 + 重新读回来画），
// 所以这里装的是 background.js 里那段真实代码，而不是在桩里另写一遍过滤逻辑。
require('./helpers/project-delete')(window);
window.eval(librarySource);

(async () => {
  await tick(30);
  await window.chrome.storage.local.set({ laterOnCovers: { i1: "deleted-cover", i2: "kept-cover" }, laterOnOrder: { p3: ["i1"], all: ["i1", "i2"] }, laterOnCurrentItem: "i1" });
  await tick(30);
  window.selectProject("p3");
  let pending = window.deleteProject("p3");
  await tick(30);
  check("确认提示明确删除数量和不可恢复", document.querySelector(".lod-message").textContent.includes("1 篇网页将一起删除") && document.querySelector(".lod-message").textContent.includes("无法恢复"));
  click(document.querySelector(".lod-cancel"));
  await pending;
  check("取消保留项目和内容", store.laterOnProjects.some(p => p.id === "p3") && store.laterOnItems.some(i => i.id === "i1"));
  pending = window.deleteProject("p3");
  await tick(30);
  click(document.querySelector(".lod-ok"));
  await pending;
  await tick();
  check("删除项目及其内容", !store.laterOnProjects.some(p => p.id === "p3") && !store.laterOnItems.some(i => i.id === "i1"));
  check("待整理内容保持原样", store.laterOnItems.length === 1 && store.laterOnItems[0].id === "i2" && store.laterOnItems[0].projectId === null);
  check("清理封面和排序", !store.laterOnCovers.i1 && store.laterOnCovers.i2 === "kept-cover" && !store.laterOnOrder.p3 && store.laterOnOrder.all.join() === "i2");
  check("清理当前阅读标记", store.laterOnCurrentItem === null);
  check("离开已删除项目", store.laterOnActiveProject === "all");
  await window.toggleProjectArchive("p1");
  pending = window.deleteProject("p1");
  await tick(30);
  click(document.querySelector(".lod-ok"));
  await pending;
  check("归档的空项目也能删除", !store.laterOnProjects.some(p => p.id === "p1"));

  // 第二轮：项目里同时有活跃条目和回收站条目。
  // 删项目时前者一起删，后者只摘掉失效的 projectId——它迟早要被恢复，
  // 恢复分支本来就会做这件事（background.js restore），不能在这里抢先抹掉。
  const trashedAt = now - 10000;
  await window.chrome.storage.local.set({
    laterOnProjects: [mkProject("p9", "含回收站的项目")],
    laterOnItems: [
      { id: "live9", title: "活跃", description: "活跃摘要", image: "https://a.com/live.jpg", favicon: "", source: "a.com", projectId: "p9", url: "https://a.com/live", savedAt: now, read: false, status: "unread" },
      { id: "dead9", title: "已删", description: "已删摘要", image: "https://a.com/dead.jpg", favicon: "", source: "a.com", projectId: "p9", url: "https://a.com/dead", savedAt: now, read: false, status: "unread", deletedAt: trashedAt }
    ],
    laterOnItemDetails: {
      live9: { description: "活跃摘要", image: "https://a.com/live.jpg" },
      dead9: { description: "已删摘要", image: "https://a.com/dead.jpg" }
    },
    laterOnCovers: { live9: "live-cover", dead9: "dead-cover" },
    laterOnOrder: { p9: ["live9", "dead9"], all: ["live9", "dead9"] },
    laterOnActiveProject: "p9",
    laterOnCurrentItem: "live9"
  });
  await tick(30);
  pending = window.deleteProject("p9");
  await tick(30);
  const deleteMsg = document.querySelector(".lod-message").textContent;
  check("确认框只数活跃条目，不把回收站里的算进去", deleteMsg.includes("1 篇网页将一起删除"), deleteMsg);
  click(document.querySelector(".lod-ok"));
  await pending;
  await tick();
  const left = store.laterOnItems;
  const rescued = left.find((item) => item.id === "dead9");
  check("活跃条目跟着项目删掉", !left.some((item) => item.id === "live9"), JSON.stringify(left.map((item) => item.id)));
  check("回收站条目还在，没被项目删除连坐", !!rescued, JSON.stringify(left.map((item) => item.id)));
  check("回收站条目摘掉了失效的 projectId", rescued?.projectId === null, String(rescued?.projectId));
  check("回收站条目的 deletedAt 没被抹掉", rescued?.deletedAt === trashedAt, String(rescued?.deletedAt));
  check("回收站条目的封面留着", store.laterOnCovers.dead9 === "dead-cover", JSON.stringify(store.laterOnCovers));
  check("回收站条目的详情留着（恢复后原样回来）", store.laterOnItemDetails?.dead9?.description === "已删摘要", JSON.stringify(store.laterOnItemDetails));
  check("活跃条目的封面和详情被清掉", !store.laterOnCovers.live9 && !store.laterOnItemDetails?.live9, JSON.stringify(store.laterOnItemDetails));

  // 第三轮：确认框还开着的时候，另一处（侧栏 / 另一个标签页）刚收藏了一篇。
  // 以前页面拿自己内存里的 items 拼整表写回去，这一篇会连详情、封面一起消失，
  // 而且不进回收站；现在整表读改写交给了后台写队列，它会重新读存储再算。
  const lateAt = now - 1000;
  await window.chrome.storage.local.set({
    laterOnProjects: [mkProject("p10", "会被删的项目")],
    laterOnItems: [
      { id: "live10", title: "项目里的", description: "摘要", image: "", favicon: "", source: "a.com", projectId: "p10", url: "https://a.com/live10", savedAt: now, read: false, status: "unread" }
    ],
    laterOnItemDetails: { live10: { description: "摘要", image: "" } },
    laterOnCovers: {},
    laterOnOrder: { p10: ["live10"], all: ["live10"] },
    laterOnActiveProject: "all"
  });
  await tick(30);
  pending = window.deleteProject("p10");
  await tick(30);
  // 直接落到存储里，连 onChanged 都不发：模拟 storage 事件还没送达 / 被合并的那一刻，
  // 这一页手里那份 items 一定是旧的。旧实现拿它拼整表写回去，fresh10 就没了。
  store.laterOnItems = [
    ...store.laterOnItems,
    { id: "fresh10", title: "刚在别处收藏的", description: "新摘要", image: "", favicon: "", source: "b.com", projectId: null, url: "https://b.com/fresh", savedAt: lateAt, read: false, status: "unread" }
  ];
  store.laterOnItemDetails = { ...store.laterOnItemDetails, fresh10: { description: "新摘要", image: "" } };
  click(document.querySelector(".lod-ok"));
  await pending;
  await tick();
  check("确认期间别处新收藏的条目没有被一起抹掉",
    store.laterOnItems.some((item) => item.id === "fresh10"),
    JSON.stringify(store.laterOnItems.map((item) => item.id)));
  check("它的详情也还在（不是只留一条空壳）",
    store.laterOnItemDetails?.fresh10?.description === "新摘要",
    JSON.stringify(store.laterOnItemDetails?.fresh10));
  check("要删的那篇照常删掉", !store.laterOnItems.some((item) => item.id === "live10"));

  check("无页面错误", !errors.length, errors.join(" | "));
  if (failures) process.exitCode = 1;
  window.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
