const STORAGE_KEY = "laterOnItems";
// 摘要与封面按 id 单独一个键存（见 item-store.js）；索引里只有轻量字段。
// 兜底那半边是给「只 eval 了本文件」的测试环境用的：退化成不拆分，而不是直接报错。
const ItemStore = window.LaterOnItemStore || {
  DETAILS_KEY: "laterOnItemDetails",
  DETAIL_FIELDS: [],
  splitItem(item) { return { index: item, detail: null }; },
  indexOf(list) { return list; },
  detailsOf() { return {}; },
  hydrateItem(item) { return item; },
  hydrate(index) { return Array.isArray(index) ? index : []; },
  writePatch(list) { return { laterOnItems: list }; },
  async load(local) {
    // 按数组读：测试桩都按「一次要几个键」实现，传字符串会读空。
    const stored = await local.get(["laterOnItems", "laterOnItemDetails"]);
    const index = Array.isArray(stored?.laterOnItems) ? stored.laterOnItems : [];
    return { index, details: {}, items: index };
  }
};
const PROJECTS_KEY = "laterOnProjects";
const ACTIVE_PROJECT_KEY = "laterOnActiveProject";
const SETTINGS_KEY = "laterOnSettings";
// 全屏与侧栏共享的「当前正在读哪篇」标记：任意一方点开文章都写它，
// 另一方据此高亮 + 滚动定位，保证两个视图的阅读位置一致。
const CURRENT_ITEM_KEY = "laterOnCurrentItem";
// 全屏与侧栏共享的「当前筛到哪一档」（全部 / 未读 / 已读）：
// 一边切换筛选，另一边跟着切——不用两边各点一次。
const FILTER_KEY = "laterOnFilter";
const FILTER_CHOSEN_KEY = "laterOnFilterChosen";
const DEFAULT_FILTER = "unread";
// 「自定义顺序」：用户在一个项目里拖出来的阅读顺序。
// 结构是 { 范围: [收藏 id, ...] }，范围是 "all" / "unfiled" / 某个项目 id——
// 每个项目各自记一份，互不干扰。
const ORDER_KEY = "laterOnOrder";
// 用户自己上传的封面（体积大）：单独放一个键，不和收藏列表混在一个数组里。
// 否则每次读写列表都要「连图一起搬」，数据攒多了哪个页面打开都会卡很久。
const COVERS_KEY = "laterOnCovers";
// 图钉图标：菜单里的「置顶 / 取消置顶」和列表上的置顶角标共用这一个形状。
// 路径是「实心」画法（Material 的 push_pin），因为角标只有十几像素——
// 描边款在这个尺寸下会糊成一团黑，根本看不出是图钉。用实心 + currentColor 填充，
// 小到 11px 也还认得出「钉子 + 针」的轮廓。
// ⚠️ 放在文件最上面的常量区：renderProjects() 在页面初始化时就会用到它，
// 声明在下面会踩到 const 的暂时性死区，整个页面直接白屏。
const PIN_FILL_PATH = "M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z";
let items = [];
let projects = [];
let filter = DEFAULT_FILTER;
let query = "";
// 搜索范围：「all」= 全局搜索（默认，也是这一页一直以来的行为）；「unfiled」= 只搜等待整理。
// 搜索词本身是临时的，范围开关也一样临时——每次打开页面都回到「全部」，
// 免得昨天为了整理把范围收窄了，今天搜东西莫名其妙只搜到一个角落。
let searchScope = "all";
let sort = "newest";
let orders = {};
let activeProject = "all";
// 首页用品牌 slogan；用户明确进入某个导航范围后，标签页改成对应范围名称。
let pageTitleMode = "home";
let autoMarkRead = true;
// 删除收藏时，是否顺带关掉浏览器里还开着的同一网页的标签页（设置页里手动开，默认关）。
let closeTabsOnDelete = false;
// 视图：全部项目 = 图板（一个类目一张），待整理 / 某个项目 = 卡片列表。
// 不再提供手动切换——图板只在「全部项目」总览下有意义，钻进某个项目就是卡片。
let settings = {};          // 当前设置（主题等）：卡片上弹浮层时要跟它对齐配色
let libraryTabId = null;
let libraryWindowId = null;
const cardMap = new Map();
// 完整收藏库也可能累积到上千条。第一屏同步画 48 张（桌面宽屏也足够覆盖数屏），
// 其余分批排进空闲时间，避免一次 render() 长时间占住主线程。
const LIBRARY_RENDER_BATCH = 48;
// 一页多少张。以前是「分批画，但最终全画出来」：700 条时 DOM 里躺着 700 张卡、
// 一万八千多个节点，翻到中间再改一条，浏览器仍要为整棵子树做样式计算。
// 现在改成真正的分页：只铺这一页，翻到底（或点「加载更多」）再续一页。
const LIBRARY_PAGE_SIZE = 48;
// 当前筛选 + 排序之后的**完整**结果（几千条也只是数组，不生成 DOM）。
// 排序、全选、批量打开都按它算——不能按已经铺出来的卡片算，否则「已选 40 篇」
// 和屏幕上的 48 张对不上，翻过一页之后「全选」还会变成「取消全选」。
let visibleItems = [];
// 允许铺成卡片的数量上限（翻到第几页）。它只是一块「泄压阀」，数据本身没被截断。
let renderLimit = LIBRARY_PAGE_SIZE;
// 决定「眼前是哪一批东西、按什么顺序」的签名：项目 / 搜索词 / 阅读筛选 / 排序 / 搜索范围。
// 只有它变了才把分页打回第一页；单纯的数据更新（标已读、改标题）保留用户已经翻到的位置，
// 否则每点一次「标为已读」，列表就弹回顶部，人得重新往下翻。
let visibleScopeKey = "";
let libraryRenderToken = 0;
let dragPreview = null;
// 当前这次拖拽的全部状态（null = 现在没在拖）。卡片视图和图板视图共用同一套逻辑，
// 区别只有「拖的是什么、松手后写到哪儿」，都记在这个对象里：
//   container / selector / idAttr —— 在哪个容器里拖哪些元素、元素的 id 记在哪个 data 属性上
//   id —— 正在拖的这个的 id
//   layout —— 拖动开始那一刻拍的布局快照（整段拖动都用它，绝不重新读真实位置）
//   slot —— 当前算出的插入位置（用来判断要不要重排，避免抖动）
let drag = null;
let dragHomeFrame = null;   // 原位置留下的那个空虚线框（绝对定位浮层，不占格子）
// 多选整组拖拽：一次拖走的是一叠卡片。null = 普通单张拖拽。
// id 同时塞进 dataTransfer 的自定义类型里（同页面内用内存这份就够，那份是给将来跨 frame 留的）。
let groupDragIds = null;
const ITEM_GROUP_DRAG_TYPE = "application/x-lateron-items";
let selectMode = false;
const selectedIds = new Set();
let renamingId = null;        // 正在改名的项目 id（null = 当前没有在改名）
let renameDraft = "";         // 改名输入框里的内容，重渲染时不会丢
let renameFocusPending = false;
let folderMenu = null;        // 项目的「更多 / 右键」菜单
let folderDragId = null;      // 正在拖拽排序的项目 id（null = 当前没在拖）
let currentItemId = null;     // 当前正在读的文章 id（来自 CURRENT_ITEM_KEY，两个视图共享）
// 从侧栏展开全屏时，等目标卡片真正分批渲染出来后再滚过去；普通打开首页不定位。
let initialLocateItemId = null;
let covers = {};              // 用户上传的封面：{ 收藏 id: dataURL }（与 COVERS_KEY 对应）
let folderDragPreview = null; // 跟着光标走的拖拽影像（行本身是透明的，要做一份实体化的）
let folderDropLine = null;    // 列表里那条「会插到这里」的指示线
let folderDragBlocked = false; // 这次按下是从「改名输入框 / ⋯ 按钮」上开始的，不能当拖拽

const grid = document.querySelector("#cardGrid");
const boardGrid = document.querySelector("#boardGrid");
const empty = document.querySelector("#emptyState");
const countText = document.querySelector("#countText");
const template = document.querySelector("#cardTemplate");
const boardTemplate = document.querySelector("#boardTemplate");
const searchInput = document.querySelector("#searchInput");
const searchBox = document.querySelector("#searchBox");
const sortSelect = document.querySelector("#sortSelect");
const toast = document.querySelector("#toast");
const tr = (key, vars) => {
  if (window.LaterOnI18n?.t) return window.LaterOnI18n.t(key, vars);
  const fallback = {
    deleteProject: "删除项目", deleteProjectTitle: "删除项目「{name}」？", deleteProjectItems: "项目及其中的 {n} 篇网页将一起删除，删除后无法恢复。", deleteEmptyProject: "这个项目里还没有网页，删除后无法恢复。", projectDeletedWithItems: "已删除项目「{name}」及其中的 {n} 篇网页", projectDeleted: "已删除项目「{name}」",
    archive: "归档", archiveProject: "归档项目", restoreProject: "恢复项目", projectArchived: "项目及内容已归档，可在归档中恢复", projectRestored: "项目及内容已恢复",
    noInbox: "还没有要整理的", searchCount: "在全部网页里找到 {count} 篇 · {unfinished} 篇没看完",
    searchScopeAria: "搜索范围", searchScopeAll: "全部", searchScopeInbox: "等待整理",
    search: "搜索网页", searchInboxPlaceholder: "搜索等待整理",
    searchCountInbox: "在等待整理里找到 {count} 篇 · {unfinished} 篇没看完",
    noInboxMatches: "等待整理里没有匹配的网页",
    noInboxMatchesHint: "换个关键词，或把范围切到「全部」在全部网页里找。",
    scopedCount: "{count} 篇网页 · {unfinished} 篇没看完", noMatches: "没有找到匹配的网页",
    noMatchesHint: "换个关键词，或切换顶部的阅读状态筛选。", quiet: "这里还很安静",
    tabsWillClose: "会一起关掉 {n} 个打开的标签页",
    tabsKeepSameTitle: "另有 {n} 个标签页只是标题相同，可能不是这一篇，不会关闭",
    tabsWillCloseSameTitle: "另有 {n} 个标签页只是标题相同，也会一起关闭",
    noticeMore: "还有 {n} 个…",
    titleAtSaveLine: "收藏时：{title}",
    itemDeletedAndClosed: "已删除网页，并关闭了 {n} 个标签页",
    bulkDeletedAndClosed: "已删除 {n} 篇，并关闭了 {closed} 个标签页",
    closeProjectTabs: "关闭已打开",
    closeProjectTabsHint: "关闭这个项目里已打开的标签页，收藏不会被删除",
    closeTabsMenu: "关闭已打开的标签页",
    closeTabsTitle: "关闭「{name}」里已打开的 {n} 个标签页？",
    closeTabsMessage: "只关闭浏览器里的标签页，这个项目里的收藏一条都不会删。",
    closeTabsConfirm: "关闭标签页",
    closeTabsDone: "已关闭 {n} 个标签页，收藏都还在",
    closeTabsNone: "「{name}」里没有已打开的标签页",
    closeTabsNoItems: "「{name}」里还没有收藏",
    loadMore: "加载更多（还有 {n} 篇）",
    loadMoreProgress: "已显示 {shown} / {total} 篇",
    quietHint: "打开一个有价值的网页，点击浏览器工具栏中的 LaterOn 图标即可添加。",
    noBoard: "没有匹配的类目", noBoardHint: "换个关键词，或切换顶部的阅读状态筛选。",
    boardCount: "{groups} 个项目 · 共 {total} 篇网页 · {unfinished} 篇没看完", notFinished: "没看完",
    slogan: "有价值的网页，留给 LaterOn。", inbox: "等待整理", allProjectsOverview: "全部项目",
    openInNewWindow: "在新窗口打开", openingNewWindow: "正在新窗口打开 {n} 篇…",
    openedNewWindow: "已在新窗口打开 {n} 篇", newWindowOpenFailed: "新窗口打开失败，请重试",
    noValidPages: "选中的内容里没有可打开的网页",
    customSortEnabled: "已切到“自定义顺序”，这次排序已保存",
    mainlyFrom: "主要来自 {sources}", updatedAt: "{time}更新",
    coverPicksHint: "点一下加入、点 × 取消，最多 3 张；第 1 张占左边大格，拖动缩略图可以调顺序。",
    noCoverPicked: "还没挑——现在按项目里的网页自动拼封面。",
    coverPickLimitError: "封面最多用 {n} 张，先点 × 取消一张。",
    coverPicksFull: "已经挑满 {n} 张，想换别的先点 × 取消一张。",
    customCoverActive: "上面那张自定义封面正生效，移除它才会用下面挑的这几张。",
    batchHeader: "{time} · {count} 篇", batchDate: "{y}年{m}月{day}日 {hm}", batchTimeUnknown: "更早",
    batchLegacy: "更早收藏 · {count} 篇", batchIdentify: "从已打开的窗口识别",
    batchIdentifyDone: "已识别 {n} 篇归入一批 · {miss} 篇没在打开的窗口里找到",
    batchIdentifyNone: "打开的窗口里没有能对上的标签页，先开那些网页再试",
    batchHeadHint: "点击只看这一批，再点一次显示全部", batchFilteredCount: "已按批次筛选 · {count} 篇",
    itemMoveBatch: "移动到批次…", batchMoveNone: "等待整理里没有其他批次",
    projectUpdateCollage: "封面组合", projectChangesSaved: "{changes}已保存"
  };
  return String(fallback[key] || key).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? `{${k}}`);
};

function itemIsArchived(item) {
  return projects.some((project) => project.id === item.projectId && project.archived);
}

function syncDocumentTitle() {
  let pageName = "";
  if (pageTitleMode === "home") {
    pageName = tr("slogan");
  } else if (activeProject === "unfiled") {
    pageName = tr("inbox");
  } else if (activeProject === "archive") {
    pageName = tr("archive");
  } else if (activeProject === "trash") {
    pageName = tr("trash");
  } else if (activeProject === "all") {
    pageName = tr("allProjectsOverview");
  } else {
    pageName = projects.find((project) => project.id === activeProject)?.name || tr("allProjectsOverview");
  }
  document.title = `LaterOn - ${pageName}`;
}

// 在全屏收藏库里按 Alt+1 / Alt+2 时，后台不能对这个扩展页面执行网页收藏或翻译。
// 直接复用本页 toast 解释原因，避免用户只看到工具栏图标上的「!」却不知道发生了什么。
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "SHOW_LIBRARY_NOTICE") return;
  if (message.tabId != null && libraryTabId != null && message.tabId !== libraryTabId) return;
  showToast(message.message || tr("openRegularPage"), 3200, "pill");
  sendResponse({ shown: true });
});

// ── 添加进度 ─────────────────────────────────────────────────
// 后台在抓取 / 保存时广播 SAVE_PROGRESS（见 background.js 的 beginSaveProgress）。
// 抓一篇最长等 3 秒，整窗收藏十几篇就是几十秒；这段时间全屏界面原来毫无动静，
// 只有网页右上角会冒药丸——人盯着收藏库，只会觉得「按了没反应」。
// 侧栏里是同一套逻辑（那边画一行状态），改的时候两边一起改。
const saveProgressEl = document.querySelector("#saveProgress");
const saveProgressFill = document.querySelector("#saveProgressFill");
const saveProgressText = document.querySelector("#saveProgressText");
const saveProgressTime = document.querySelector("#saveProgressTime");
let saveProgressState = null;
let saveProgressTicker = null;
// 收到过的最大批次号。即使这一批已经收尾（state 清空），更早那一批的迟到消息也不能再弹一遍。
let saveProgressLastId = 0;

function shortProgressTitle(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > 26 ? `${clean.slice(0, 26)}…` : clean;
}

function saveProgressLabel(progress) {
  const total = Math.max(1, Number(progress.total) || 1);
  const current = Math.min(total, (Number(progress.done) || 0) + 1);
  if (progress.phase === "save") {
    return total > 1 ? tr("saveProgressSaveMany", { done: current, total }) : tr("saveProgressSaveOne");
  }
  return total > 1 ? tr("saveProgressExtractMany", { done: current, total }) : tr("saveProgressExtractOne");
}

function saveProgressResultText(total, result) {
  if (!result || result.ok === false) return tr("saveProgressFailed");
  const added = Number(result.added) || 0;
  if (total > 1) {
    return added > 0 ? tr("saveProgressAddedMany", { n: added }) : tr("saveProgressDuplicateMany", { n: total });
  }
  const title = shortProgressTitle(result.title);
  if (added > 0) return title ? tr("saveProgressAdded", { title }) : tr("saveProgressAddedMany", { n: 1 });
  return title ? tr("saveProgressDuplicate", { title }) : tr("saveProgressDuplicateMany", { n: 1 });
}

// 进度条走多少：一整篇里「读网页」算一小段、「写库」算一大段。
// 不要按 done/total 直接算——单篇收藏时那样会一直停在 0%，看着像没开始。
function saveProgressPercent(progress) {
  const total = Math.max(1, Number(progress.total) || 1);
  const done = Math.min(total, Number(progress.done) || 0);
  const partial = progress.phase === "save" ? 0.75 : 0.15;
  return Math.max(4, Math.min(100, Math.round(((done + partial) / total) * 100)));
}

function syncSaveProgressTicker() {
  clearInterval(saveProgressTicker);
  saveProgressTicker = null;
  if (!saveProgressState) { saveProgressTime.textContent = ""; return; }
  const startedAt = Number(saveProgressState.startedAt) || Date.now();
  const paint = () => {
    const elapsed = Date.now() - startedAt;
    // 兜底：service worker 被浏览器回收时不会有收尾消息，进度条不能一直挂在上面。
    if (elapsed > 180000) { hideSaveProgress(); return; }
    const seconds = Math.floor(elapsed / 1000);
    saveProgressTime.textContent = seconds >= 1 ? `${seconds}s` : "";
  };
  paint();
  saveProgressTicker = setInterval(paint, 1000);
}

function hideSaveProgress() {
  saveProgressState = null;
  clearInterval(saveProgressTicker);
  saveProgressTicker = null;
  saveProgressEl.hidden = true;
  saveProgressEl.classList.remove("is-done");
}

function renderSaveProgress(progress) {
  if (!progress) { hideSaveProgress(); return; }
  const id = Number(progress.id) || 0;
  if (id < saveProgressLastId) return;   // 更早那一批的迟到消息，忽略
  saveProgressLastId = id;

  saveProgressEl.hidden = false;
  const total = Math.max(1, Number(progress.total) || 1);

  if (progress.phase === "done") {
    const text = saveProgressResultText(total, progress.result);
    // 结果交给页面自己的 toast（和「已移动到…」那些一致），比一个小胶囊好认得多。
    hideSaveProgress();
    showToast(text, 2600);
    return;
  }

  saveProgressState = progress;
  saveProgressEl.classList.remove("is-done");
  saveProgressFill.style.width = `${saveProgressPercent(progress)}%`;
  const label = saveProgressLabel(progress);
  const title = total > 1 ? shortProgressTitle(progress.label) : "";
  saveProgressText.textContent = title ? `${label} · ${title}` : label;
  syncSaveProgressTicker();
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "SAVE_PROGRESS") return;
  renderSaveProgress(message.progress);
});

// 收藏库可能是「收藏已经跑起来」之后才打开的（快捷键和网页药丸都不等人）：
// 先问一句现在有没有进度，有就接上，别等下一次广播才出现。
function askSaveProgress() {
  try {
    const sent = chrome.runtime.sendMessage({ type: "GET_SAVE_PROGRESS" });
    if (!sent || typeof sent.then !== "function") return;
    sent.then((response) => { if (response?.ok && response.progress) renderSaveProgress(response.progress); }).catch(() => {});
  } catch {
    // 后台还是老版本 / 测试环境里根本没这条消息：没有进度可接，正常。
  }
}
askSaveProgress();

// 版本提示（有新版本 / 待确认的数据迁移）。三个界面共用 update-ui.js，
// 这样「忽略这个版本」在哪个界面点都一样生效。
globalThis.LaterOnUpdateUI?.mount("#updateStrip");

init();

function normalizeItems(list) {
  // 旧收藏只有 read 布尔、没有 status：按 read 推导成三档之一，兼容已有数据。
  // 顺带补 doneAt（标为已读的时刻，自动清除按它起算）：本版本之前就标好的老收藏
  // 没有这个时间，这里补成「现在」，从今天开始计 30 天，不会一升级就全被清掉。
  return (list || []).map((it) => {
    if (!it) return it;
    const status = it.status || (it.read ? "done" : "unread");
    const doneAt = status === "done" ? (Number(it.doneAt) || Date.now()) : null;
    return { ...it, status, doneAt };
  });
}

// ── 增量更新 ────────────────────────────────────────────────
// 700 条时，点一下「标为已读」只该动 1 张卡片，而不是重写 345KB 再重绘 700 张。
// 后台 mutateItems 每次都会 set 整个 STORAGE_KEY 数组，所以这里按 oldValue/newValue
// 逐条比对，得出真正变化的 id；只有「不影响集合与排序」的字段变化才走增量，
// 否则（增删、改 status / projectId / savedAt / source）回退全量 render。

// 这些字段一变，条目可能在当前筛选里出现/消失，或排序位置改变 → 必须全量。
// deletedAt 也在内：软删除/恢复不改变数组长度，落到这里会被当成「纯展示字段变化」，
// 只更新卡片内容、不重算列表——另一视图里那张卡会继续赖着不走，还能被拖拽、标已读。
const COLLECTION_AFFECTING_FIELDS = ["status", "projectId", "savedAt", "source", "read", "deletedAt"];

// 比较两份数组，返回：
//   { safe: true, changedIds: Set }   —— 可以只更新这些卡片
//   { safe: false }                    —— 有增删或集合影响字段变化，走全量
function diffItemsForIncremental(oldList, newList) {
  if (!Array.isArray(oldList) || !Array.isArray(newList)) return { safe: false };
  if (oldList.length !== newList.length) return { safe: false };
  const changedIds = new Set();
  const newById = new Map(newList.map((item) => [item.id, item]));
  for (const oldItem of oldList) {
    if (!oldItem || oldItem.id == null) return { safe: false };
    const next = newById.get(oldItem.id);
    if (!next) return { safe: false }; // 有删除
    for (const key of COLLECTION_AFFECTING_FIELDS) {
      if (oldItem[key] !== next[key]) return { safe: false };
    }
    // 其余字段逐项比，找出真正变了哪些（含纯展示字段）。
    let changed = false;
    for (const key of new Set([...Object.keys(oldItem), ...Object.keys(next)])) {
      if (oldItem[key] !== next[key]) { changed = true; break; }
    }
    if (changed) changedIds.add(oldItem.id);
  }
  // 顺序也参与判断：卡片的先后由 visible.sort() 决定，而增量分支不重排 DOM。
  // 万一后台某次改写换了数组顺序（导入、同步、手工修数据），只更新卡片内容会让
  // 界面停在旧顺序上，看着像「排序没生效」。这种情况直接退回全量，代价很小。
  for (let index = 0; index < oldList.length; index += 1) {
    if (oldList[index].id !== newList[index].id) return { safe: false };
  }
  return { safe: true, changedIds };
}

// ── 封面取值 / 搬家 / 写回 ──────────────────────────────────
// item.image 里存的可能是三种东西：
//   ① 远程图片网址（自动抓取的）——直接用
//   ② local://<收藏id> —— 用户上传的封面，本体在 COVERS_KEY 那个键里，按 id 取
//   ③ data: 开头的老数据（封面搬家功能上线前存的）——兼容直接用
function resolveImage(item) {
  const image = item?.image;
  if (typeof image !== "string" || !image) return "";
  if (image.startsWith("local://")) return covers[image.slice(8)] || "";
  return image;
}

// 一次性搬家：把还躺在收藏列表里的 base64 封面挪到单独的键里。
// 搬完列表数据回归「纯文字」，哪个页面打开都快。已搬过（没有 data: 封面）就什么都不做。
async function migrateLegacyCovers(rawItems) {
  if (!Array.isArray(rawItems)) return null;
  const moved = {};
  let changed = false;
  const next = rawItems.map((it) => {
    if (it && it.id && typeof it.image === "string" && it.image.startsWith("data:")) {
      moved[it.id] = it.image;
      changed = true;
      return { ...it, image: `local://${it.id}` };
    }
    return it;
  });
  if (!changed) return null;
  try {
    const stored = await chrome.storage.local.get([COVERS_KEY, ItemStore.DETAILS_KEY]);
    const merged = { ...(stored[COVERS_KEY] || {}), ...moved };
    covers = merged;
    // writePatch 会把改过的 image、以及其它条目已有的摘要一起拼好。
    await chrome.storage.local.set({ ...ItemStore.writePatch(next, stored[ItemStore.DETAILS_KEY]), [COVERS_KEY]: merged });
  } catch { /* 搬不动就先用老数据，不影响显示 */ }
  return next;
}

// 用户上传的封面增删后，把 COVERS_KEY 整体写回存储。
// 三档：未读 / 在读 / 已读（已完成）。点一下「标为已读」按钮 = 标记完成，再点取消；
// 「在读」由点开文章自动进入——这样「点过但没读完」不再被算作已读。
function nextStatus(status) {
  return status === "done" ? "unread" : "done";
}
// 标记按钮上的文字：已完成时提示「标为未读」，其余提示「标为已读」。
function readToggleLabel(status) {
  return status === "done" ? tr("unreadButton") : tr("readButton");
}

// 筛选只认这三档。第一次打开还没有偏好，或存入了异常值时，默认展示「未读」；
// 用户手动切换后会写进 FILTER_KEY，以后恢复上次选择。
const FILTER_VALUES = new Set(["all", "unread", "done"]);
function normalizeFilter(value) {
  return FILTER_VALUES.has(value) ? value : DEFAULT_FILTER;
}

// 搜索是临时查看状态；切换项目或移动收藏后离开搜索结果，避免旧关键词继续过滤新页面。
function clearSearch() {
  clearTimeout(searchTimer);
  if (searchInput?.value) searchInput.value = "";
  query = "";
}

// ── 搜索范围（全部 / 等待整理）──────────────────────────────
// 全局搜索是刻意的默认：人在某个项目里搜一个明明存在的标题却什么都没搜到，
// 会以为这篇收藏丢了。但整理「等待整理」时正好相反——想看的是「这条在不在待整理里」，
// 全库结果会混进已经归好类的条目。所以给同一个搜索框加一个范围开关，
// 默认档不变（全部），要看子集就自己拨过去。
const SEARCH_SCOPES = new Set(["all", "unfiled"]);

// 当前这次搜索是否只覆盖「等待整理」。没有搜索词时无所谓范围，一律返回 false。
function searchingInboxOnly() {
  return !!query && searchScope === "unfiled";
}

// 把开关的外观、输入框占位文字和「本次是在子集里搜」的边框同步成当前范围。
function syncSearchScopeUI() {
  const scoped = searchScope === "unfiled";
  searchBox?.classList.toggle("is-scoped", scoped);
  document.querySelectorAll(".scope-option").forEach((button) => {
    const on = button.dataset.scope === searchScope;
    button.classList.toggle("active", on);
    button.setAttribute("aria-pressed", String(on));
  });
  // 占位文字跟着范围走：范围一收窄，输入框自己就说清楚在搜哪儿。
  if (searchInput) searchInput.placeholder = tr(scoped ? "searchInboxPlaceholder" : "search");
}

// 拨开关：立刻按新范围重算结果（关键词还在，只是找的地方变了），并把光标送回输入框，
// 拨完就能接着打字。
function setSearchScope(value) {
  const next = SEARCH_SCOPES.has(value) ? value : "all";
  if (next === searchScope) return;
  searchScope = next;
  syncSearchScopeUI();
  render();
  searchInput?.focus();
}

// 离开这一屏时把范围收回默认档：留着一个「只搜未归类」的开关去别的项目里搜，
// 比搜不到东西更容易让人困惑。不触发渲染，调用方本来就会重画。
function resetSearchScope() {
  if (searchScope === "all") return;
  searchScope = "all";
  syncSearchScopeUI();
}

document.querySelectorAll(".scope-option").forEach((button) => {
  button.addEventListener("click", () => setSearchScope(button.dataset.scope));
});

// 这个框原来是个 <label>，点图标和留白都会把光标送进输入框；换成 div 之后
// 得自己把这条补回来（否则点放大镜图标没反应，像是坏了）。
searchBox?.addEventListener("click", (event) => {
  if (event.target.closest(".scope-option")) return;
  searchInput?.focus();
});

// 把三个筛选按钮的高亮同步成当前的 filter。
// 之前只有「点按钮」时才改高亮，另一边改了存储这边就对不上了，所以抽出来单独调。
function syncFilterButtons() {
  document.querySelectorAll(".nav-item").forEach((button) => {
    button.classList.toggle("active", button.dataset.filter === filter);
  });
}
// 切换筛选：先本地生效，再写进共享存储，让另一个视图跟着切。
async function setFilter(value) {
  const next = normalizeFilter(value);
  if (next === filter) { syncFilterButtons(); return; }
  filter = next;
  syncFilterButtons();
  render();
  try { await chrome.storage.local.set({ [FILTER_KEY]: filter, [FILTER_CHOSEN_KEY]: true }); } catch { /* 存不下就算了，本地筛选照常用 */ }
}

async function init() {
  await window.LaterOnI18n?.getLanguage();
  window.LaterOnI18n?.applyStatic();
  const [result, loaded, activeTabs] = await Promise.all([
    chrome.storage.local.get([PROJECTS_KEY, ACTIVE_PROJECT_KEY, SETTINGS_KEY, CURRENT_ITEM_KEY, FILTER_KEY, FILTER_CHOSEN_KEY, ORDER_KEY, COVERS_KEY]),
    // 索引 + 每条的摘要/封面（后者按 id 分开存，这里一次读完）。
    ItemStore.load(chrome.storage.local),
    chrome.tabs.query({ active: true, currentWindow: true })
  ]);
  covers = result[COVERS_KEY] || {};
  // 老版本把封面整块塞在条目里，先搬出去；搬完给的是完整条目。
  const migrated = await migrateLegacyCovers(loaded.items);
  const rawItems = migrated || loaded.items;
  items = normalizeItems(rawItems);
  // 补齐的 doneAt 要写回存储，否则下次打开又变回「没有时间」，永远不会被清除。
  // 写回必须连详情表一起：索引里已经不存摘要 / 封面，剥掉的值要在同一次 set 里落进详情表，
  // 否则「这次补 doneAt」会把老数据里还没搬家的摘要顺手删掉。
  if (items.some((item, i) => item.doneAt && !Number(rawItems[i]?.doneAt))) {
    chrome.storage.local.set(ItemStore.writePatch(items, loaded.details)).catch(() => {});
  }
  projects = sortPinnedFirst(result[PROJECTS_KEY] || []);
  // 首屏卡片建出来时自己就会把下拉填对，初始化这次 render 不必再全量重建一遍下拉
  // （700 张卡 = 700 次 replaceChildren）。指纹对齐后，refreshCardProjectOptions
  // 只在项目真的新建/改名/归档/删除时才动手。
  projectOptionsSignature = projectsFingerprint();
  orders = result[ORDER_KEY] || {};
  const launchParams = new URLSearchParams(window.location.search);
  const launchedFromSidepanel = launchParams.get("from") === "sidepanel";
  // 普通打开仍落在“全部项目”首页；只有用户从侧栏主动展开时，才延续侧栏的项目现场。
  activeProject = launchedFromSidepanel
    ? normalizeProject(launchParams.get("project") || result[ACTIVE_PROJECT_KEY])
    : "all";
  pageTitleMode = launchedFromSidepanel ? "section" : "home";
  currentItemId = result[CURRENT_ITEM_KEY] || null;
  const userSettings = result[SETTINGS_KEY] || {};
  // 卡片上的「选项目」浮层要跟这里的主题走；只把 defaultSort 等取出来、不保存整份
  // settings，浮层就会永远收到 "system"，忽略用户显式选的浅色 / 深色。
  settings = userSettings;
  sort = userSettings.defaultSort || "newest";
  sortSelect.value = sort;
  autoMarkRead = userSettings.autoMarkRead !== false;
  closeTabsOnDelete = userSettings.closeTabsOnDelete === true;
  // 旧版本会在回首页时写入 all，但那不是用户的筛选偏好；升级后首次打开回到未读。
  filter = launchedFromSidepanel
    ? normalizeFilter(launchParams.get("filter") || result[FILTER_KEY])
    : (result[FILTER_CHOSEN_KEY] ? normalizeFilter(result[FILTER_KEY]) : DEFAULT_FILTER);
  // 地址栏输入 `lo 关键词` 后，默认回车会把用户带到这页并附上搜索词。
  // 此入口明确是在找收藏，所以临时查看全部阅读状态，不把这个选择写回用户的日常筛选偏好。
  const launchQuery = String(launchParams.get("q") || "").trim();
  if (launchQuery) {
    query = launchQuery.toLowerCase();
    searchInput.value = launchQuery;
    if (launchParams.get("from") === "omnibox") filter = "all";
    pageTitleMode = "section";
  }
  syncFilterButtons();
  // 语言已就绪，这时候把范围开关的文案/占位文字对齐到当前语言与默认档（全部）。
  syncSearchScopeUI();
  // focus 只接受当前共享的正在读条目，防止陈旧链接把另一篇卡片误当成当前文章。
  const requestedFocus = launchParams.get("focus");
  initialLocateItemId = launchedFromSidepanel && requestedFocus === currentItemId ? currentItemId : null;
  libraryTabId = activeTabs[0]?.id || null;
  libraryWindowId = activeTabs[0]?.windowId || null;
  render();
  renderProjects();
}

// 存储里的索引变了（标已读、改标题、挪项目、增删条目…）。
// 索引里没有摘要与封面，得先按 id 把内存里的那份接回去；只有「这次新出现的 id」
// 才去读详情键 —— 常规操作（标已读、拖顺序）因此不用多读任何东西。
let indexChangeToken = 0;
async function applyIndexChange(nextIndex) {
  const token = ++indexChangeToken;
  const previous = new Map(items.map((item) => [item.id, item]));
  const missing = [];
  const merged = normalizeItems(nextIndex).map((entry) => {
    // 老数据把摘要/封面存在索引条目里，直接就能用。
    if (!entry || entry.description !== undefined || entry.image !== undefined) return entry;
    const old = previous.get(entry.id);
    if (!old) {
      if (entry.id) missing.push(entry.id);
      return entry;
    }
    return { ...entry, description: old.description, image: old.image };
  });
  if (missing.length) {
    try {
      const stored = await chrome.storage.local.get(ItemStore.DETAILS_KEY);
      const details = (stored && stored[ItemStore.DETAILS_KEY]) || {};
      const wanted = new Set(missing);
      for (let i = 0; i < merged.length; i += 1) {
        if (!wanted.has(merged[i]?.id)) continue;
        merged[i] = ItemStore.hydrateItem(merged[i], details[merged[i].id]);
      }
    } catch { /* 读不到就先这样，下一次变更还会再补 */ }
  }
  // 期间又来了更新的变更：让它去落，别用旧快照覆盖。
  if (token !== indexChangeToken) return;
  // 增量：只有「纯展示字段」变了（改标题/摘要/封面/换 favicon）且没增删，
  // 才只更新受影响的卡片；否则（标已读、挪项目、增删、换排序字段）走全量。
  const diff = diffItemsForIncremental(items, merged);
  items = merged;
  if (diff.safe && diff.changedIds.size > 0) {
    // 集合、顺序、计数都没变，只把这几张卡的内容刷新即可。
    for (const id of diff.changedIds) {
      const card = cardMap.get(id);
      if (card) {
        const item = items.find((entry) => entry.id === id);
        if (item) updateCard(card, item);
      }
    }
  } else {
    render();
  }
  renderProjects();
}

// 详情表变了（改摘要、换封面）：索引没动，就地把内存里那几条补上再重画。
function applyDetailChanges(detailMap) {
  if (!detailMap || typeof detailMap !== "object") return;
  let touched = false;
  for (let i = 0; i < items.length; i += 1) {
    const detail = detailMap[items[i].id];
    if (!detail) continue;
    items[i] = ItemStore.hydrateItem(items[i], detail);
    touched = true;
  }
  if (touched) render();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEY]) {
    applyIndexChange(changes[STORAGE_KEY].newValue || []);
  }
  if (area === "local" && changes[ItemStore.DETAILS_KEY]) {
    applyDetailChanges(changes[ItemStore.DETAILS_KEY].newValue);
  }
  if (area === "local" && changes[COVERS_KEY]) {
    covers = changes[COVERS_KEY].newValue || {};
    render();
  }
  if (area === "local" && changes[PROJECTS_KEY]) {
    projects = sortPinnedFirst(changes[PROJECTS_KEY].newValue || []);
    render();
    renderProjects();
  }
  if (area === "local" && changes[ACTIVE_PROJECT_KEY]) {
    const nextProject = normalizeProject(changes[ACTIVE_PROJECT_KEY].newValue);
    // 自己点击导航时本地状态已经先更新；别让随后到达的 storage 回声把首页标题
    // 从 slogan 又改回「全部项目」。只有另一个视图真正切换了范围才接管。
    if (nextProject !== activeProject) {
      activeProject = nextProject;
      pageTitleMode = "section";
      // 换项目要收回搜索词和「只搜待整理」的范围：带着旧关键词进新项目，
      // 结果多半是空的，屏幕上却没有任何东西解释为什么。侧栏一直这么做，这里对齐。
      clearSearch();
      resetSearchScope();
      renderProjects();
      render();
    }
  }
  if (area === "local" && changes[SETTINGS_KEY]) {
    const s = changes[SETTINGS_KEY].newValue || {};
    settings = s;
    if (s.defaultSort && s.defaultSort !== sort) { sort = s.defaultSort; sortSelect.value = sort; render(); }
    if (typeof s.autoMarkRead === "boolean") autoMarkRead = s.autoMarkRead;
    // 设置页可能就在另一个标签页里开着，开关一拨这边立刻跟上，不用刷新。
    if (typeof s.closeTabsOnDelete === "boolean") closeTabsOnDelete = s.closeTabsOnDelete;
    // 切语言时设置页只 reload 它自己；已经开着的收藏库要自己重新取词条并重绘，
    // 否则静态文案和动态提示会一直停在旧语言，直到手动刷新。
    const previousLanguage = changes[SETTINGS_KEY].oldValue?.language;
    if (s.language && s.language !== previousLanguage) {
      Promise.resolve(window.LaterOnI18n?.getLanguage?.()).then(() => {
        window.LaterOnI18n?.applyStatic?.();
        render();
        renderProjects();
      });
    }
  }
  if (area === "local" && changes[CURRENT_ITEM_KEY]) {
    currentItemId = changes[CURRENT_ITEM_KEY].newValue || null;
    // 那一篇可能还在后面几页没铺出来——先把它所在的那一段铺出来，再高亮 + 滚过去。
    if (revealItem(currentItemId)) locateCard(currentItemId);
    applyCurrentHighlight();
  }
  if (area === "local" && changes[ORDER_KEY]) {
    orders = changes[ORDER_KEY].newValue || {};
    render();
  }
  if (area === "local" && changes[FILTER_KEY]) {
    // 侧栏那边切了筛选 → 这边跟着切（反过来同理）。自己写的值不会变，自然被这个判断挡掉。
    const next = normalizeFilter(changes[FILTER_KEY].newValue);
    if (next !== filter) { filter = next; syncFilterButtons(); render(); }
  }
});

document.querySelectorAll(".project-nav").forEach((button) => {
  button.addEventListener("click", () => selectProject(button.dataset.project));
  enableDropTarget(button);
});

document.querySelector("#openArchive")?.addEventListener("click", () => selectProject("archive"));
document.querySelector("#openTrash")?.addEventListener("click", () => selectProject("trash"));

const projectsSection = document.querySelector(".projects-section");

function syncProjectsVisibility() {
  // 项目列表始终可见：现在它已经通过缩进和更小的行高明确从属于「全部项目」，
  // 首页不会再被误认成重复入口，同时任何视图下都能直接切换或拖拽归类。
  projectsSection?.classList.add("is-visible");
}

document.querySelector("#openSettings")?.addEventListener("click", async (event) => {
  const url = chrome.runtime.getURL("settings.html");
  // 默认就在「当前这个标签页」里切到设置页，点设置页的「返回」正好回到刚才的收藏墙。
  // 按住 ⌘ / Ctrl / Shift 点，仍按老习惯在新标签页打开。
  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    chrome.tabs.create({ url });
    return;
  }
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id) await chrome.tabs.update(tab.id, { url });
  else chrome.tabs.create({ url });
});

async function createProject(nameValue) {
  const name = String(nameValue || "").trim();
  if (!name) return;
  // 同名就不重复建，直接跳到那个项目。
  const existing = projects.find((project) => project.name === name);
  if (existing) {
    selectProject(existing.id);
    showToast(tr("projectExists", { name }));
    return;
  }
  const project = { id: crypto.randomUUID(), name, createdAt: Date.now() };
  projects = [...projects, project];
  try {
    await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
  } catch {
    projects = projects.filter((entry) => entry.id !== project.id);
    showToast(tr("createProjectFailed"));
    return;
  }
  selectProject(project.id);
  showToast(tr("projectCreated", { name }));
}

async function promptCreateProject() {
  const result = await LaterOnDialog.prompt({
    title: tr("newProject"),
    message: tr("newProjectHint"),
    fields: [{ name: "name", label: tr("projectNameLabel"), placeholder: tr("projectNamePlaceholder"), maxLength: 28 }],
    confirmText: tr("create")
  });
  if (result?.ok) await createProject(result.values?.name);
}

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", () => setFilter(button.dataset.filter));
});

let searchTimer = null;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { query = searchInput.value.trim().toLowerCase(); render(); }, 120);
});

// 点左上角的 LaterOn 标识 = 回「全屏首页」。
// 首页 = 这一页刚打开时的那一屏：全部项目（图板总览）+ 筛选回到「未读」+ 没有搜索词 + 滚到顶。
// 之所以要一次性复位这么多：钻进某个项目或筛到「未读」之后，用户对「怎么退回去」是没有把握的，
// 点品牌标识就是那个万能的后退——不用去猜自己刚才点过什么。
function goHome() {
  clearSearch();
  setFilter("unread");
  selectProject("all", { asHome: true });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelector("#homeBrand")?.addEventListener("click", (event) => {
  // 它是个 <a href="#">：默认行为只是往地址栏塞个 #、页面闪一下，这里全权接管。
  event.preventDefault();
  goHome();
});

// 事件委托：整页只挂一个监听器，避免给每张卡片单独绑监听。
grid.addEventListener("click", (event) => {
  const card = event.target.closest(".card");
  if (!card) return;
  const item = items.find((entry) => entry.id === card.dataset.id);
  if (!item) return;
  if (selectMode) {
    // 多选时卡片上的标题 / 封面还是真链接，不拦住默认行为的话，
    // 选中的同时浏览器会顺手把文章打开（点了就跑的现状就是这么来的）。
    // 顺带也拦下了左上角圆点里那个隐藏勾选框的「连带翻转」，避免一次点击翻两次。
    event.preventDefault();
    // 圆点自己接待：browser 的 label 行为在不同环境下表现不一致，靠它翻转很容易落空。
    toggleSelect(item.id, card);
    return;
  }
  if (event.target.closest(".read-toggle")) updateItem(item.id, { status: nextStatus(item.status) });
  else if (event.target.closest(".delete")) deleteItem(item.id);
  else if (event.target.closest(".edit")) editItem(item);
  else if (event.target.closest(".title-link, .cover-link")) openItem(event, item);
  // 来源、摘要和卡片留白也是用户自然会点的区域。卡片本身又能拖拽，
  // 如果这些位置只显示操作光标却没有反应，就会形成误导性死区。
  // 排除所有真正的交互控件后，其余卡片区域统一按“打开文章”处理。
  else if (!event.target.closest("button, select, input, label, a")) openItem(event, item);
});
grid.addEventListener("change", (event) => {
  if (selectMode) {
    const check = event.target.closest(".select-check");
    if (check) {
      const card = event.target.closest(".card");
      const item = items.find((entry) => entry.id === card.dataset.id);
      if (item) toggleSelect(item.id, card, check.checked);
    }
    return;
  }
  const select = event.target.closest(".project-select");
  if (!select) return;
  const card = event.target.closest(".card");
  const item = items.find((entry) => entry.id === card.dataset.id);
  if (item) {
    clearSearch();
    updateItem(item.id, { projectId: select.value || null });
  }
});
// 卡片上右键 = 这一篇的菜单（打开 / 标记已读 / 编辑 / 移动 / 多选 / 删除）。
// 和多选模式不冲突：多选时右键照样出菜单，只是「多选」那一项变成「取消选择」。
grid.addEventListener("contextmenu", (event) => {
  const card = event.target.closest(".card");
  if (!card) return;
  const item = items.find((entry) => entry.id === card.dataset.id);
  if (!item) return;
  // 不拦掉默认行为的话，浏览器会把自己的原生菜单叠在我们那个上面。
  event.preventDefault();
  openItemMenu(item.id, event.clientX, event.clientY);
});

// ── 卡片上的「所属项目」：点一下弹出选项目浮层（和网页收藏时同一个窗口）────
// 原生 <select> 的下拉我们不让它弹（mousedown 就拦掉），改成贴着这个按钮弹浮层。
// 浮层里选中/新建项目后，直接改这篇的 projectId，不用再走原生下拉。
const pickerReady = () => typeof window.openFolderPicker === "function";
grid.addEventListener("mousedown", (event) => {
  if (!pickerReady()) return; // 共享模块没加载就退回原生下拉
  const select = event.target.closest(".project-select");
  if (select) event.preventDefault();
});
grid.addEventListener("click", (event) => {
  const select = event.target.closest(".project-select");
  if (!select || !pickerReady()) return;
  event.preventDefault();
  const card = select.closest(".card");
  const item = items.find((entry) => entry.id === card.dataset.id);
  if (item) openCardProjectPicker(card, item, select);
});
grid.addEventListener("keydown", (event) => {
  const select = event.target.closest(".project-select");
  if (!select || !pickerReady()) return;
  // 键盘聚焦到下拉时，回车 / 空格 / 方向键也改为打开浮层（而不是原生下拉）。
  if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const card = select.closest(".card");
    const item = items.find((entry) => entry.id === card.dataset.id);
    if (item) openCardProjectPicker(card, item, select);
  }
});
// ── 拖拽排序（卡片视图和图板视图共用同一套）─────────────────
// 把一个元素拖到另一个元素上：插到它前面（光标落在左半边）或后面（右半边），
// 松手就把这个顺序存下来。
//
// ⚠️ 关键：拖动过程中**绝对不能改 DOM、也不能重新读元素位置**。
// 老做法是「在落点插入一个占格的空位 + 把被拖的元素 display:none」，
// 这会立刻让所有元素重新排布；下一次 dragover 再按新位置判定，
// 鼠标底下就换成了另一个 → 又插一次 → 两个来回互换，看着就是疯狂跳动
// （叠加 FLIP 动画后更糟：动画期间 getBoundingClientRect 读到的是中间值）。
// 现在改成：布局只在拖动开始时拍一次快照，之后判定用快照、让位用 transform。
//
// 一叠卡片的拖影：最上面一张是真的卡片克隆，下面两层错开的空壳表示「还有好几张」，
// 右上角一个 +N。浏览器只允许挂一个 drag image，所以「聚拢」这件事只能画在同一个浮层里。
// 尺寸必须和原卡片一模一样：setDragImage 按这个盒子的坐标算热点，尺寸变了光标就偏。
function buildGroupDragPreview(el, bounds, count) {
  const wrap = document.createElement("div");
  wrap.className = "drag-preview drag-group-preview";
  wrap.style.width = `${bounds.width}px`;
  wrap.style.height = `${bounds.height}px`;
  const back = document.createElement("span");
  back.className = "drag-group-sheet is-back";
  const mid = document.createElement("span");
  mid.className = "drag-group-sheet is-mid";
  const top = el.cloneNode(true);
  top.removeAttribute("draggable");
  // .selected 会把勾选态一起克隆进来；.dragging 会把内容藏掉。这里都要清掉。
  top.classList.remove("dragging", "selected");
  top.classList.add("drag-group-top");
  const badge = document.createElement("span");
  badge.className = "drag-group-count";
  badge.textContent = `+${Math.max(0, count - 1)}`;
  wrap.append(back, mid, top, badge);
  document.body.append(wrap);
  return wrap;
}

// 参数：container 在哪个容器里拖 / selector 被拖的元素 / idAttr 元素上记 id 的
// data 属性名（"id" → data-id、"project" → data-project）/ commit 松手时怎么存。
// supportsMulti：拖「已选中的一张」时是整组拖，还是照旧退出多选（图板没有多选）。
function enableReorder({ container, selector, idAttr, commit, dragImageHotspotX = null, supportsMulti = false }) {
  container.addEventListener("dragstart", (event) => {
    const el = event.target.closest(selector);
    if (!el) return;
    // 从按钮 / 下拉上按下的是想点它，不是想拖整块（图板上那个改简介的铅笔就是）。
    // 这一条要排在「离开多选」前面，否则点一下卡片上的按钮就把选择清空了。
    if (event.target.closest("button, select")) { event.preventDefault(); return; }
    const id = el.dataset[idAttr];
    if (!id) return;
    // 多选状态下拖「已选中的一张」= 把这一叠整体拖走（拖到项目行就整组搬过去）；
    // 拖一张没选中的，才是「我要单独挪这一张」，那时候退出多选。
    const asGroup = supportsMulti && selectMode && selectedIds.size > 1 && selectedIds.has(id);
    if (selectMode && !asGroup) setSelectMode(false);
    groupDragIds = asGroup ? [...selectedIds] : null;
    drag = { container, selector, idAttr, id, layout: null, slot: null, group: asGroup };
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
      if (asGroup) event.dataTransfer.setData(ITEM_GROUP_DRAG_TYPE, JSON.stringify(groupDragIds));
    }
    const bounds = el.getBoundingClientRect();
    dragPreview = asGroup
      ? buildGroupDragPreview(el, bounds, groupDragIds.length)
      : el.cloneNode(true);
    if (!asGroup) {
      dragPreview.removeAttribute("draggable");
      dragPreview.classList.remove("dragging");
      dragPreview.classList.add("drag-preview");
      dragPreview.style.width = `${bounds.width}px`;
      dragPreview.style.height = `${bounds.height}px`;
      document.body.append(dragPreview);
    }
    const grabbedOffsetX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
    // 收藏卡片拖向左侧项目时，用卡片左边缘作为横向触发基准：拖影的光标热点
    // 固定在左边缘附近后，左边缘刚碰到项目行，真实指针也就进入了放置区。
    // 纵向仍保留用户原本抓住的位置，避免目标项目上下错位。
    const offsetX = Number.isFinite(dragImageHotspotX)
      ? Math.max(0, Math.min(bounds.width, dragImageHotspotX))
      : grabbedOffsetX;
    const offsetY = Math.max(0, Math.min(bounds.height, event.clientY - bounds.top));
    event.dataTransfer?.setDragImage?.(dragPreview, offsetX, offsetY);
    // 快照要在 setDragImage 之后拍，并且此时元素还没加 .dragging（那个类会改变外观）。
    // 组拖拽不拍快照：一叠卡片没有「插到第几个」这回事，拍下来反而会让 dragover 去写
    // inline transform，把下面那条「整组缩小淡出」的 CSS 效果顶掉。
    if (!asGroup) {
      drag.layout = snapshotLayout(container, selector, idAttr);
      showDragHomeFrame();
    } else {
      container.classList.add("is-group-dragging");
    }
    container.classList.add("is-reordering");
    requestAnimationFrame(() => el.classList.add("dragging"));
  });
  container.addEventListener("dragend", () => {
    document.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
    dragPreview?.remove();
    dragPreview = null;
    // 先收再清：clearReorderPreview 要靠 drag 去找容器和快照，
    // 所以「置空」必须排在它后面（拖到别处或按 Esc 取消不会触发 drop，这里兜底）。
    clearReorderPreview();
    drag = null;
    groupDragIds = null;
    container.classList.remove("is-group-dragging");
    clearDropHighlights();
  });
  container.addEventListener("dragover", (event) => {
    if (!drag || drag.container !== container || !drag.layout) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const index = insertionIndexAt(
      (Number.isFinite(event.clientX) ? event.clientX : 0) + window.scrollX,
      (Number.isFinite(event.clientY) ? event.clientY : 0) + window.scrollY
    );
    if (index === drag.slot) return;   // 位置没变就什么都不做，这是不抖动的第一道保险
    drag.slot = index;
    applyReorderPreview(index);
  });
  container.addEventListener("drop", (event) => {
    if (!drag || drag.container !== container) return;
    event.preventDefault();
    // 一叠卡片丢回列表中间没有明确落点（插到第几个？），所以不重排；
    // 它真正要落的地方是左侧项目行，那由 enableDropTarget 处理。
    if (drag.group) return;
    // 直接用最后一次算好的位置：松手时光标可能正好停在缝隙里，重新判定反而容易算偏。
    const index = drag.slot ?? insertionIndexAt(
      (Number.isFinite(event.clientX) ? event.clientX : 0) + window.scrollX,
      (Number.isFinite(event.clientY) ? event.clientY : 0) + window.scrollY
    );
    commit(index).catch(() => {});
  });
}

// 卡片：拖一张卡片到另一个位置 → 换阅读顺序（每个项目各存一份，互不影响）。
enableReorder({ container: grid, selector: ".card", idAttr: "id", commit: commitCardOrder, dragImageHotspotX: 8, supportsMulti: true });
// 图板：拖一块图板 → 换这个类目在图板墙上的位置。和拖卡片是同一套手感。
enableReorder({ container: boardGrid, selector: ".board-card", idAttr: "project", commit: commitBoardOrder });

// 拖动开始时拍一张布局快照：记下每个元素当时占的是第几个格子、格子在哪。
// 坐标存成文档坐标（加上滚动量），这样拖动中页面万一滚动了也不会算歪。
function snapshotLayout(container, selector, idAttr) {
  const elements = [...container.querySelectorAll(selector)];
  return {
    ids: elements.map((el) => el.dataset[idAttr]),
    rects: elements.map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        left: rect.left + window.scrollX, top: rect.top + window.scrollY,
        right: rect.right + window.scrollX, bottom: rect.bottom + window.scrollY,
        width: rect.width, height: rect.height
      };
    })
  };
}

// 原位置留下的空虚线框：一块被拖走后，它原来的格子不应该空得没影，
// 而是显示一个虚线框占住「这里是它的老家」。
// 实现成绝对定位的浮层（不占网格格子）→ 不会让任何元素重新排布，
// 也就不会重新引发「插占格元素 → 位置全变 → 判定错乱」的抖动问题。
// 位置取自拖动开始时的快照（老家的格子全程不动），所以只需要算一次。
function showDragHomeFrame() {
  if (!drag?.layout) return;
  const fromIdx = drag.layout.ids.indexOf(drag.id);
  if (fromIdx === -1) return;
  const rect = drag.layout.rects[fromIdx];
  const container = drag.container;
  const box = container.getBoundingClientRect();
  if (!dragHomeFrame) {
    dragHomeFrame = document.createElement("div");
    dragHomeFrame.className = "drag-home-frame";
    dragHomeFrame.setAttribute("aria-hidden", "true");
  }
  container.append(dragHomeFrame);
  // 快照是文档坐标，浮层相对容器定位：先减掉滚动量换回视口坐标，再减掉容器自己的偏移。
  dragHomeFrame.style.width = `${rect.width}px`;
  dragHomeFrame.style.height = `${rect.height}px`;
  dragHomeFrame.style.left = `${rect.left - window.scrollX - box.left}px`;
  dragHomeFrame.style.top = `${rect.top - window.scrollY - box.top}px`;
}

function clearDragHomeFrame() {
  dragHomeFrame?.remove();
  dragHomeFrame = null;
}

// 光标现在的位置，应该插到第几个「不含被拖那个」的元素前面（0 = 最前面）。
// 判定用的是拖动开始时的快照坐标，所以元素怎么让开都不会反过来影响判定。
function insertionIndexAt(x, y) {
  if (!drag?.layout) return 0;
  const { ids, rects } = drag.layout;
  const fromIdx = ids.indexOf(drag.id);
  for (let k = 0; k < ids.length; k += 1) {
    if (k === fromIdx) continue;          // 自己原来那个格子不算目标
    const rect = rects[k];
    if (y >= rect.top && y <= rect.bottom && x >= rect.left && x <= rect.right) {
      // 落在左半边 = 插到它前面；右半边 = 插到它后面。
      const restIndex = k < fromIdx ? k : k - 1;
      return x >= rect.left + rect.width / 2 ? restIndex + 1 : restIndex;
    }
  }
  // 没压在任何元素上（格子之间的缝隙）：维持上一次的结果。
  // 这是不抖动的第二道保险——否则光标一进缝隙，所有元素就会让开又挤回来。
  if (drag.slot !== null) return drag.slot;
  return rects.length && y < rects[0].top ? 0 : ids.length - 1;
}

// 让位：不动 DOM，只把每个元素平移到「插进去之后它该在的格子」。
// .card / .board-card 本身都带 transform 过渡，所以这一步看起来就是其它元素平滑地
// 让开一格，被拖的那个也会滑到落点。松手会落在哪，拖的时候看得清清楚楚。
function applyReorderPreview(index) {
  if (!drag?.layout) return;
  const { ids, rects } = drag.layout;
  const fromIdx = ids.indexOf(drag.id);
  if (fromIdx === -1) return;
  for (let i = 0; i < ids.length; i += 1) {
    const el = drag.container.querySelector(`[data-${drag.idAttr}="${cssEscape(ids[i])}"]`);
    if (!el) continue;
    // 第 i 个元素原来就占第 i 个格子，算出插完后它该去哪个格子。
    let target;
    if (i === fromIdx) {
      target = index;                     // 被拖的那个：直接滑到落点
    } else {
      const restIndex = i < fromIdx ? i : i - 1;
      target = restIndex < index ? restIndex : restIndex + 1;
    }
    const dx = rects[target].left - rects[i].left;
    const dy = rects[target].top - rects[i].top;
    el.style.transform = `translate(${dx}px, ${dy}px)`;
  }
}

// 收起让位效果：把预览用的 transform 全部抹掉，并收掉老家的虚线框。
function clearReorderPreview() {
  if (drag?.layout) {
    for (const id of drag.layout.ids) {
      const el = drag.container.querySelector(`[data-${drag.idAttr}="${cssEscape(id)}"]`);
      if (el) el.style.transform = "";
    }
  }
  // 快照也一起丢掉：松手后如果又来一次 dragover（drop 和 dragend 之间有可能），
  // 没有快照它就会直接返回，不会拿旧坐标去动已经重排好的 DOM。
  if (drag) { drag.slot = null; drag.layout = null; }
  clearDragHomeFrame();
  drag?.container.classList.remove("is-reordering");
}

// 把拖拽结果写成新的顺序存起来。
// 注意存的是「这个范围里所有收藏」的顺序，不只是眼前筛出来的这几张——
// 否则在「未读」筛选下拖一次，被筛掉的「已读」就会丢掉自己的位置。
async function commitCardOrder(dropIndex) {
  const draggedId = drag?.id;
  if (!draggedId || dropIndex == null) return;
  const scoped = items.filter((item) => !item.deletedAt && (activeProject === "all" || (activeProject === "unfiled" ? !item.projectId : item.projectId === activeProject)));
  // 屏幕上现在这个顺序里，被拖的这张应该排到谁前面（null = 排最后）。
  // 位置按「这次筛选出来的全部条目」算，不是按已经铺出来的卡片算：
  // 分页之后 grid 里只有一页，拿 DOM 当基准的话，「拖到这一页末尾」会被当成
  // 「拖到所有条目的最后」，一篇本来在中间的文章就被扔到列表末尾去了。
  const visibleIds = visibleItems.map((item) => item.id).filter((id) => id !== draggedId);
  const anchorId = visibleIds[dropIndex] ?? null;

  const full = scopeOrder(scoped).filter((id) => id !== draggedId);
  const at = anchorId ? full.indexOf(anchorId) : -1;
  const nextOrder = at === -1
    ? [...full, draggedId]
    : [...full.slice(0, at), draggedId, ...full.slice(at)];

  const nextOrders = { ...orders, [orderScope()]: nextOrder };
  const previousOrders = orders;
  orders = nextOrders;
  let orderSavedOk = true;
  try {
    await chrome.storage.local.set({ [ORDER_KEY]: nextOrders });
  } catch {
    // 写不进去就把内存拨回去：不回滚，界面上的新顺序是一条重开就弹回原位的假顺序。
    // 下面的收尾也会照常说「顺序已保存」——谎报成功比失败本身更糟。
    orderSavedOk = false;
    orders = previousOrders;
    showToast(tr("operationFailed"));
  }

  // 无论存没存上都要收起让位效果（失败时不收，拖拽就卡死在让位状态）。顺序很讲究：先关掉过渡，再抹掉预览用的 transform，
  // 然后 render() 按新顺序排好——三步在同一帧内完成，所以卡片直接从「让开的样子」
  // 落到最终位置，不会先弹回原位再跳过去（那一下就是以前看起来「乱跳」的观感）。
  grid.classList.add("no-transition");
  clearReorderPreview();
  // 原来不是「自定义顺序」的话，拖这一次就说明你想自己排，顺手切过去并说一声。
  // 写失败的那次不算：排序方式保持原样，只重画回旧顺序。
  if (!orderSavedOk) {
    render();
  } else if (sort !== "custom") {
    sort = "custom";
    sortSelect.value = "custom";
    render();
    saveSortSetting();
    showToast(tr("customSortEnabled"));
  } else {
    render();
    showToast(tr("orderSaved"));
  }
  void grid.offsetHeight;   // 强制回流，让新位置立刻生效，再恢复过渡
  grid.classList.remove("no-transition");
}

// ── 图板排序 ────────────────────────────────────────────
// 图板的顺序 = 项目的顺序（存在 PROJECTS_KEY，和侧栏项目列表是同一份）。
// 这样只有一份真相：拖图板会同步改侧栏，在侧栏拖项目也会同步改图板。
// 注意：图板上只有项目，「待整理」不占一块（见 boardGroups）。
function boardOrderIds() {
  return projects.map((project) => project.id);
}

async function commitBoardOrder(dropIndex) {
  const draggedId = drag?.id;
  if (!draggedId || dropIndex == null) return;
  // 和卡片一样：拿屏幕上现在这个顺序里「要排在谁前面」当锚点，
  // 再换算回完整顺序里——搜索/筛选藏起来的那些类目才不会被挤走。
  const visibleIds = [...boardGrid.querySelectorAll(".board-card")]
    .map((card) => card.dataset.project)
    .filter((id) => id && id !== draggedId);
  const anchorId = visibleIds[dropIndex] ?? null;
  const full = boardOrderIds().filter((id) => id !== draggedId);
  const at = anchorId ? full.indexOf(anchorId) : -1;
  const next = at === -1 ? [...full, draggedId] : [...full.slice(0, at), draggedId, ...full.slice(at)];

  const nextProjects = next.map((id) => projects.find((project) => project.id === id)).filter(Boolean);
  for (const project of projects) if (!nextProjects.includes(project)) nextProjects.push(project);
  if (nextProjects.every((project, i) => project.id === projects[i]?.id)) return;   // 位置没变，不用写库

  const name = projects.find((project) => project.id === draggedId)?.name || tr("unnamedProject");
  boardGrid.classList.add("no-transition");
  clearReorderPreview();
  projects = nextProjects;
  await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
  render();
  renderProjects();   // 侧栏的项目列表跟着换，两边顺序始终一致
  showToast(tr("movedToPosition", { name, n: next.indexOf(draggedId) + 1 }));
  void boardGrid.offsetHeight;
  boardGrid.classList.remove("no-transition");
}

// ── 项目排序的接线（挂在列表上，行是每次渲染重建的）──────────
const projectListEl = document.querySelector("#projectList");
projectListEl.addEventListener("pointerdown", (event) => {
  // 记下这次按压是不是从「改名输入框 / ⋯ 按钮」上开始的，
  // 因为拖拽事件的 target 是整行，读不出内层元素。
  folderDragBlocked = !!event.target?.closest?.(".project-rename, .project-more");
});
projectListEl.addEventListener("dragover", (event) => {
  if (!folderDragId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  moveFolderDropLine(Number.isFinite(event.clientY) ? event.clientY : 0);
});
projectListEl.addEventListener("drop", (event) => {
  if (!folderDragId) return;
  event.preventDefault();
  commitFolderOrder().catch(() => {});
});
sortSelect.addEventListener("change", () => {
  sort = sortSelect.value;
  render();
  // 排序方式存进共享设置：侧栏照着同一份排，下次打开也还是这一档，
  // 不会出现「全屏自定义顺序、侧栏还是按时间」的错位。
  saveSortSetting();
});
async function saveSortSetting() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const settings = stored[SETTINGS_KEY] || {};
    if (settings.defaultSort === sort) return;
    await chrome.storage.local.set({ [SETTINGS_KEY]: { ...settings, defaultSort: sort } });
  } catch { /* 存不下就算了，本次会话的排序照常用 */ }
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (folderMenu) { closeFolderMenu(); return; }
    if (renamingId) { stopRename(); return; }
    if (selectMode) setSelectMode(false);
    return;
  }
  // F2 = 给正在查看的项目改名（和系统的文件管理器一致的习惯）。
  if (event.key === "F2" && !isTypingTarget(event.target) && projects.some((project) => project.id === activeProject)) {
    event.preventDefault();
    startRename(activeProject, projects.find((project) => project.id === activeProject).name);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault(); searchInput.focus();
  }
});

function isTypingTarget(element) {
  if (!element) return false;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable === true;
}

// 当前在看哪个范围：全部项目 / 待整理 / 某个项目。自定义顺序按范围各存一份。
function orderScope() {
  return activeProject || "all";
}

// 这个范围里所有收藏的「当前顺序」：先按存下来的自定义顺序，
// 没排过的新收藏（比如刚存的）接在后面，新的在前。
function scopeOrder(scopedItems) {
  const saved = Array.isArray(orders[orderScope()]) ? orders[orderScope()] : [];
  const known = saved.filter((id) => scopedItems.some((item) => item.id === id));
  const rest = scopedItems
    .filter((item) => !known.includes(item.id))
    .sort((a, b) => b.savedAt - a.savedAt)
    .map((item) => item.id);
  return [...known, ...rest];
}

// 排序规则：仍是「最新收藏 / 最早收藏 / 按来源」时照旧；
// 选了「自定义顺序」就按用户拖出来的先后排（没排过的按收藏时间倒序排在末尾附近）。
function customOrderComparator(scopedItems) {
  if (sort !== "custom") {
    return (a, b) => sort === "oldest" ? a.savedAt - b.savedAt
      : sort === "source" ? a.source.localeCompare(b.source)
      : b.savedAt - a.savedAt;
  }
  const rank = new Map(scopeOrder(scopedItems).map((id, index) => [id, index]));
  return (a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return b.savedAt - a.savedAt;
  };
}

function render() {
  // 软删除后条目仍留在 items 里（只打了 deletedAt），旧判断「id 还在数组里」就没用了。
  // 切出回收站时先前多选的 id 必须清掉，否则批量「标已读 / 移到项目」会改到已删条目。
  let selectionChanged = false;
  for (const id of selectedIds) {
    const entry = items.find((candidate) => candidate.id === id);
    if (!entry || (activeProject === "trash") !== !!entry.deletedAt) {
      selectedIds.delete(id);
      selectionChanged = true;
    }
  }
  if (selectionChanged) updateSelectionUI();
  syncViewUI();
  if (isBoardView()) { renderBoards(); return; }
  renderCardsView();
}

function renderCardsView() {
  boardGrid.replaceChildren();
  // 搜索默认是全局的：搜索框里有字时一律在「全部收藏」里找，不受当前所在项目限制。
  // （以前是在当前项目的范围里找，人在某个项目里搜一个明明存在的标题会一无所获，
  //   还以为这篇收藏丢了。）「未读 / 已读」那一档仍然生效——它是用户自己拨过去的开关，
  // 不该被搜索悄悄改掉；没结果时的提示里也说了可以切它。
  // 例外是范围开关拨到了「等待整理」：这时候搜索本来就是要看子集，
  // 只收没归类的条目，跟当前停在哪个项目无关。
  const inboxOnly = searchingInboxOnly();
  // 回收站是一个独立的池子：只列已删的，不看项目与归档。
  const trashMode = activeProject === "trash";
  const scopedItems = items.filter((item) => {
    if (trashMode) return !!item.deletedAt;
    // 进了回收站的条目在其它任何视图里都不出现（包括搜索、全部项目、看板）。
    if (item.deletedAt) return false;
    if (inboxOnly) return !item.projectId;
    if (activeProject === "archive") return itemIsArchived(item);
    if (itemIsArchived(item) && activeProject !== item.projectId) return false;
    return !!query || activeProject === "all" || (activeProject === "unfiled" ? !item.projectId : item.projectId === activeProject);
  });
  let visible = scopedItems.filter((item) => {
    // 「未读」= 还没读完（未读 + 在读）；「已读」= 手动标完成的那批。
    // 这样点开文章（自动进「在读」）不会让它从「未读」里消失——没读完就还算没读。
    const matchesFilter = filter === "all" || (filter === "done" ? item.status === "done" : item.status !== "done");
    // 搜索也要能命中「收藏时的原标题」：标题被网站改掉以后，
    // 用户记住的往往还是当初看到的那一条。
    const haystack = `${item.title} ${item.titleAtSave || ""} ${item.description} ${item.source} ${item.url}`.toLowerCase();
    return matchesFilter && (!query || haystack.includes(query));
  });
  // 回收站按「删得多近」排：刚删的在最上面，撤销起来最顺手。
  if (trashMode) visible.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  else visible.sort(customOrderComparator(scopedItems));
  // 点组头只看这一批（再点同一个组头解除）。搜索与其它项目视图不分组，
  // 筛选在那儿没有意义，顺手清掉，免得切回来时还挂着旧筛选。
  if (activeBatchId !== null && (query || activeProject !== "unfiled")) activeBatchId = null;
  if (activeBatchId !== null) {
    visible = visible.filter((item) => (item.batchId || "") === activeBatchId);
    // 该批条目全没了（都读了 / 删了 / 被挪走）：筛选自动解除，别留下空列表。
    if (!visible.length) activeBatchId = null;
  }
  // 计数要说清是「在哪找的」：搜索时报命中数，并写明是在全部收藏里、还是只在等待整理里找的
  // ——否则人在某个项目里会以为顶上那个数字还是这个项目的；收窄了范围更会以为全库都翻过了。
  if (trashMode) {
    countText.textContent = tr("trashCount", { count: visible.length });
  } else if (activeBatchId !== null) {
    countText.textContent = tr("batchFilteredCount", { count: visible.length });
  } else {
    countText.textContent = query
      ? tr(inboxOnly ? "searchCountInbox" : "searchCount", { count: visible.length, unfinished: visible.filter((item) => item.status !== "done").length })
      : tr("scopedCount", { count: scopedItems.length, unfinished: scopedItems.filter((item) => item.status !== "done").length });
  }

  // 换了项目 / 搜索词 / 阅读筛选 / 排序 / 搜索范围 / 批次筛选 = 换了一批东西，分页回到第一页；
  // 只是条目内容或数量变了（标已读、改标题、别的设备同步过来），保留已经翻到的那一页——
  // 否则用户在第三页标一下已读，整页就跳回顶部了。
  const scopeKey = [activeProject, query, filter, sort, searchScope, activeBatchId].join("\u0001");
  if (scopeKey !== visibleScopeKey) {
    visibleScopeKey = scopeKey;
    renderLimit = LIBRARY_PAGE_SIZE;
  }
  visibleItems = visible;
  // 从侧栏「展开」进来要滚到正在读的那一篇：它在第几页，就把那一页也铺出来，
  // 否则 locateCard 找不到卡片，用户只会看到一个没有目标、也不知道还能往下翻的列表。
  if (initialLocateItemId) {
    const targetIndex = visible.findIndex((item) => item.id === initialLocateItemId);
    if (targetIndex >= renderLimit) renderLimit = targetIndex + 1;
  }
  renderLimit = Math.min(Math.max(renderLimit, LIBRARY_PAGE_SIZE), visible.length);

  // 增量更新：只增删/重排发生变化的卡片，保留已有 DOM（不丢滚动、不重建监听）。
  // 比上限更靠后的卡片要一并卸掉：它们已经不在这一页里了，留着就是白占内存。
  const indexOfId = new Map(visible.map((item, index) => [item.id, index]));
  for (const [id, card] of cardMap) {
    const index = indexOfId.get(id);
    if (index === undefined || index >= renderLimit) { card.remove(); cardMap.delete(id); }
  }
  const token = ++libraryRenderToken;
  // 组头是旧顺序的界标：卡片要重排了就先全清，等这次铺完再按新顺序重插。
  // 留着旧组头跑增量对齐，卡片会被插到组头之间的错位处。
  clearBatchHeaders();
  batchHeadersDirty = true;
  renderCards(visible, 0, token);
  // 同步「正在读」高亮（不丢滚动：只增删/重排发生变化的卡片）。
  applyCurrentHighlight();

  // 空态文案只在这里定（syncViewUI 先跑、这里后跑，两处都写就必然有一处白写）。
  // 回收站是空的 ≠ 搜索没命中：前者说「回收站是空的」才不让人以为删掉的东西
  // 还藏在某个筛选后面，翻来翻去找。
  empty.hidden = visible.length > 0;
  if (!visible.length) {
    if (trashMode && !items.some((item) => item.deletedAt)) {
      empty.querySelector("h2").textContent = tr("trashEmptyTitle");
      empty.querySelector("p").textContent = tr("trashEmptyHint");
    } else if (items.length) {
      // 空结果分两种说法：全库搜不到，和「等待整理里没有但别处可能有」——
      // 后者如果把话说成前者，人就会重复去别的地方找，所以要点明可以切回「全部」。
      empty.querySelector("h2").textContent = tr(inboxOnly ? "noInboxMatches" : "noMatches");
      empty.querySelector("p").textContent = tr(inboxOnly ? "noInboxMatchesHint" : "noMatchesHint");
    } else {
      empty.querySelector("h2").textContent = tr("quiet");
      empty.querySelector("p").textContent = tr("quietHint");
    }
  }
}

// ── 图板视图 ──────────────────────────────────────────────
// 一个类目 = 一张图板：封面由这个类目里最新几篇收藏的封面拼成（一张大的 + 两张小的），
// 下面是类目名、简介和篇数。点进去就是原来的卡片列表。
// 图板 = 全部项目总览。待整理 / 某个项目都是卡片列表，没有图板可看。
// 搜索时也让位给卡片列表：搜索要找的是「文章」，不是「类目」——所以只要搜索框里有字，
// 即便是「全部项目」也直接铺出命中的卡片（见 renderCardsView 里的全局搜索）。
function isBoardView() {
  return (activeProject === "all" || activeProject === "archive") && !query;
}

// 哪些控件在当前视图下该出现：排序和批量选择只对卡片列表有意义，
// 图板视图（全部项目）下收起它们。
function syncViewUI() {
  const board = isBoardView();
  const trashMode = activeProject === "trash";
  grid.hidden = board;
  boardGrid.hidden = !board;
  // 图板视图没有分页那回事，别把「加载更多」留在页面底下。
  if (board) { const footer = document.querySelector("#loadMore"); if (footer) footer.hidden = true; }
  sortSelect.hidden = board;
  const selectButton = document.querySelector("#selectMode");
  if (selectButton) selectButton.hidden = board;
  // 「关闭已打开」只对单个项目（含等待整理）有意义：全部项目 / 归档 / 回收站都不是
  // 单个项目，在它们里面搜索时虽然会切成卡片视图，范围仍然是整库/整个归档，也不该出现。
  const closeButton = document.querySelector("#closeProjectTabs");
  if (closeButton) closeButton.hidden = board || activeProject === "all" || activeProject === "archive" || trashMode;
  // 「清空回收站」反过来，只在回收站里、并且**确实有东西可清**时才出现。
  // 空回收站上挂一个「清空」，点下去只会弹一个「确定清空空回收站吗」的框。
  const emptyButton = document.querySelector("#emptyTrash");
  if (emptyButton) emptyButton.hidden = !trashMode || !items.some((item) => item.deletedAt);
  // 空态文案不在这里写：renderCardsView 紧接着就会重画列表并定文案，
  // 两处都写只会互相覆盖（回收站空态曾被这里以外的写法盖成「没有找到匹配的网页」）。
  // 批量条里的动作随视图换：回收站里能做的只有「捞回来」和「真删掉」，
  // 标已读、移动项目、在新窗口打开在那儿都没有意义。
  for (const id of ["bulkRead", "bulkUnread", "bulkOpenWindow", "bulkProject", "bulkDelete"]) {
    const element = document.querySelector(`#${id}`);
    if (element) element.hidden = trashMode;
  }
  for (const id of ["bulkRestore", "bulkPurge"]) {
    const element = document.querySelector(`#${id}`);
    if (element) element.hidden = !trashMode;
  }
  if (board && selectMode) setSelectMode(false);
}

// 顶部「未读 / 已读」筛选（filter 是模块级变量，两个视图共用）
function matchesReadFilter(item) {
  return filter === "all" || (filter === "done" ? item.status === "done" : item.status !== "done");
}

// 类目分组：一个项目一块图板。
// 「待整理」（没归到任何项目的收藏）不占一块，也不在侧栏当筛选项——
// 那些收藏在「全部项目」的卡片视图里照样看得到，只是不再单独成一类。
// 顶部「未读 / 已读」筛选照样生效——只影响每组里算进来的篇数和封面。
function boardGroups() {
  const groups = projects.filter((project) => !!project.archived === (activeProject === "archive")).map((project) => ({
    id: project.id,
    name: project.name,
    note: project.note || "",
    cover: project.cover || "",
    // 用户在图板设置里自己挑的封面组合（收藏 id，按顺序，最多 3 个）。
    pick: Array.isArray(project.coverPick) ? project.coverPick : [],
    items: items.filter((item) => !item.deletedAt && item.projectId === project.id && matchesReadFilter(item)),
    // 这个项目里的全部收藏（不管筛选）。只给「自己挑的封面」用：
    // 那是用户明确指定的门面，不该因为切一下未读/已读就换一张脸。
    own: items.filter((item) => !item.deletedAt && item.projectId === project.id)
  }));
  // 按存下来的图板顺序排（拖过就有顺序，没拖过就是项目的创建顺序）。
  const byId = new Map(groups.map((group) => [group.id, group]));
  const ordered = [];
  for (const id of boardOrderIds()) {
    const group = byId.get(id);
    if (group) ordered.push(group);
  }
  for (const group of groups) if (!ordered.includes(group)) ordered.push(group);
  // 真正的空项目也要显示：这里叫“全部项目”，而且用户刚从末尾加号创建的项目
  // 返回首页后必须找得到。只有“本来有内容、但当前阅读筛选下一篇都不剩”的项目才隐藏。
  // 注意：搜索时根本不会走到这里——有搜索词时视图直接切到卡片列表（见 isBoardView），
  // 因为搜索要找的是「文章」，按类目名去筛图板是另一回事。
  return ordered.filter((group) => activeProject === "archive" || group.items.length > 0 || group.own.length === 0);
}

function renderBoards() {
  for (const [, card] of cardMap) card.remove();
  cardMap.clear();
  grid.replaceChildren();

  const groups = boardGroups();
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  const unfinished = groups.reduce((sum, group) => sum + group.items.filter((item) => item.status !== "done").length, 0);
  // 没归到项目里的收藏不占图板，但得让人知道还有这么多没归位，
  // 否则顶上的篇数和卡片视图对不上，会以为收藏丢了。
  const loose = items.filter((item) => !item.projectId && matchesReadFilter(item)).length;
  // 「全部项目」是项目总览，不把未归类收藏伪装成一个项目统计；
  // 待整理数量只在左侧待整理入口显示。
  countText.textContent = tr("boardCount", { groups: groups.length, total, unfinished });

  boardGrid.replaceChildren();
  for (const group of groups) boardGrid.append(createBoardCard(group));
  if (activeProject !== "archive") boardGrid.append(createProjectBoard());

  empty.hidden = groups.length > 0;
  if (!groups.length && items.length) {
    empty.querySelector("h2").textContent = tr("noBoard");
    empty.querySelector("p").textContent = tr("noBoardHint");
  } else if (!items.length) {
    empty.querySelector("h2").textContent = tr("quiet");
    empty.querySelector("p").textContent = tr("quietHint");
  }
}

function createProjectBoard() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "board-create";
  button.setAttribute("aria-label", tr("newProjectButton"));
  button.title = tr("newProjectButton");

  const plus = document.createElement("span");
  plus.className = "board-create-plus";
  plus.textContent = "+";
  plus.setAttribute("aria-hidden", "true");
  const label = document.createElement("strong");
  label.textContent = tr("newProject");
  button.append(plus, label);
  button.addEventListener("click", () => { promptCreateProject().catch(() => showToast(tr("createProjectFailed"))); });
  return button;
}

function createBoardCard(group) {
  const fragment = boardTemplate.content.cloneNode(true);
  const card = fragment.querySelector(".board-card");
  const cover = fragment.querySelector(".board-cover");
  card.dataset.project = group.id;
  // 整块图板可拖：拖它就能换这个类目在图板墙上的位置（和拖卡片同一套逻辑）。
  // 右上角那个改简介的铅笔是按钮，按下时不会触发拖拽。
  card.draggable = activeProject !== "archive";
  if (group.cover) {
    // 用户给这个类目设了自定义封面：整块铺满，不再拼多篇。
    cover.append(createBoardCellFromSrc(group.cover));
    cover.dataset.count = "1";
  } else {
    const picked = boardCoverItems(group);
    if (!picked.length) {
      // 这个类目还一篇收藏都没有：留一块空的封面板（只有底色，不放图标）。
      const cell = document.createElement("div");
      cell.className = "board-cell";
      cover.append(cell);
    } else {
      for (const item of picked) cover.append(createBoardCell(item));
    }
    // 拼图布局由张数决定：1 张铺满、2 张左右各半、3 张左边一张大的 + 右边上下两张。
    cover.dataset.count = String(Math.max(picked.length, 1));
  }

  const name = fragment.querySelector(".board-name");
  name.textContent = group.name;
  name.title = group.name;
  const note = boardNote(group);
  const noteEl = fragment.querySelector(".board-note");
  noteEl.textContent = note.text;
  noteEl.classList.toggle("is-auto", note.auto);
  noteEl.title = note.text;
  fragment.querySelector(".board-meta").textContent = boardMeta(group);
  return card;
}

// 拼封面用哪几篇：
//   ① 用户在「编辑项目」里自己挑过 → 就照他挑的顺序来（那是他指定的门面，
//      所以从「这个项目的全部收藏」里找，不受顶部未读/已读筛选影响）；
//   ② 没挑过，或者挑的那几篇被删了 / 挪走了 / 封面没了 → 自动：最新的优先，有封面的优先
//      （没封面的只用来补空位）。
function boardCoverItems(group) {
  const picked = (group.pick || [])
    .map((id) => (group.own || group.items).find((item) => item.id === id))
    .filter((item) => item && resolveImage(item));
  if (picked.length) return picked.slice(0, 3);
  const sorted = [...(group.own || group.items)].sort((a, b) => b.savedAt - a.savedAt);
  const withCover = sorted.filter((item) => resolveImage(item));
  const withoutCover = sorted.filter((item) => !resolveImage(item));
  return [...withCover, ...withoutCover].slice(0, 3);
}

function createBoardCell(item) {
  const cell = document.createElement("div");
  cell.className = "board-cell";
  const src = resolveImage(item);
  if (!src) return cell;
  const img = document.createElement("img");
  img.className = "board-img";
  img.referrerPolicy = "no-referrer";
  img.alt = "";
  img.loading = "lazy";
  img.addEventListener("error", () => {
    const fallback = nextCoverFallback(img.src);
    if (fallback) img.src = fallback;
    else img.remove();
  });
  img.src = src;
  cell.append(img);
  return cell;
}

// 给一个现成的图片地址（比如用户在「编辑项目」里上传的自定义封面）造一块封面单元。
function createBoardCellFromSrc(src) {
  const cell = document.createElement("div");
  cell.className = "board-cell";
  if (!src) return cell;
  const img = document.createElement("img");
  img.className = "board-img";
  img.alt = "";
  img.loading = "lazy";
  img.addEventListener("error", () => img.remove());
  img.src = src;
  cell.append(img);
  return cell;
}

// 简介：自己写过就用自己写的；没写过就按类目里的内容自动生成一句概览
// （主要来源 + 最近更新时间），这样每张图板下面都不会空着。
function boardNote(group) {
  const written = (group.note || "").trim();
  if (written) return { text: written, auto: false };
  const list = group.own || group.items;
  if (!list.length) return { text: tr("emptyBoardNote"), auto: true };
  const counts = new Map();
  for (const item of list) {
    const source = (item.source || "").trim();
    if (source) counts.set(source, (counts.get(source) || 0) + 1);
  }
  const topSources = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([source]) => source);
  const latest = Math.max(...list.map((item) => Number(item.savedAt) || 0));
  const parts = [];
  if (topSources.length) parts.push(tr("mainlyFrom", { sources: topSources.join(document.documentElement.lang === "en" ? ", " : "、") }));
  if (latest) parts.push(tr("updatedAt", { time: formatTime(latest) }));
  return { text: parts.join(" · ") || tr("itemCount", { n: list.length }), auto: true };
}

function boardMeta(group) {
  const list = group.own || group.items;
  const count = list.length;
  if (!count) return tr("emptyCollection");
  const unread = list.filter((item) => item.status !== "done").length;
  const english = document.documentElement.lang === "en";
  return unread ? (english ? `${count} saves · ${unread} ${tr("notFinished")}` : `${count} 篇 · ${unread} ${tr("notFinished")}`)
    : (english ? `${count} saves · ${tr("allRead")}` : `${count} 篇 · ${tr("allRead")}`);
}

boardGrid.addEventListener("click", (event) => {
  const card = event.target.closest(".board-card");
  if (!card) return;
  const projectId = card.dataset.project;
  if (event.target.closest(".board-edit")) { editBoard(projectId); return; }
  selectProject(projectId);   // 进这个类目看卡片列表
});

// 图板上右键 = 和侧栏里一样的项目菜单（重命名 / 编辑简介 / 删除）。
boardGrid.addEventListener("contextmenu", (event) => {
  const card = event.target.closest(".board-card");
  if (!card || card.dataset.project === "unfiled") return;
  event.preventDefault();
  openFolderMenu(card.dataset.project, event.clientX, event.clientY);
});

async function editBoard(projectId) {
  const project = projects.find((entry) => entry.id === projectId);
  if (!project) return;
  // 在图板上点铅笔 = 直接编辑这个项目的「名称 / 简介 / 封面」，
  // 比从前只能写一句简介更顺手。名称/封面留空就维持原样，简介留空则退回自动生成。
  //
  // 封面这里要显示「这个项目现在真正在用的那张」，而不是 project.cover（它常常是空的）：
  //   自己传过 → 显示传的那张；没传过 → 显示挑过的第一张 / 项目里第一篇的封面
  //   （侧栏缩略图也是这张）。显示的不是自定义封面时用 derived 标出来：
  //   那种封面没有「移除」的意义（移除后还是它），所以弹窗里禁用「移除封面」并说明来路。
  const storedCover = project.cover || "";
  const shownCover = projectCoverFor(projectId) || "";

  // 备选封面 = 这个项目里所有「能解析出图」的收藏，最新的排前面。
  // 只给有图的：没图的挑上去也拼不出东西。（最多列 48 张，够挑的了。）
  const candidates = items
    .filter((item) => !item.deletedAt && (item.projectId || "") === projectId && resolveImage(item))
    .sort((a, b) => (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0))
    .slice(0, 48)
    .map((item) => ({ id: item.id, src: resolveImage(item), title: item.title || item.url || "" }));
  // 已经挑过的（按顺序），顺手把已经不存在的收藏剔除——存储里别留着死 id。
  // 回收站里的也算「不在」：已删条目不该继续当项目门面，恢复回来它会重新入选。
  const pickAlive = (list) => (Array.isArray(list) ? list : []).filter((id) => items.some((item) => item.id === id && !item.deletedAt));
  const storedPick = pickAlive(project.coverPick);
  // 当前显示的那张到底是怎么来的，决定封面栏的说明文案。
  const source = storedCover ? "custom" : storedPick.length ? "picked" : shownCover ? "auto" : "none";
  const coverNotes = {
    custom: [tr("coverDefaultNote"), tr("coverRemoved")],
    picked: [tr("coverDefaultNote"), tr("coverReady")],
    auto: [tr("coverDefaultNote"), tr("coverReady")],
    none: [tr("coverDefaultNote"), tr("coverRemoved")]
  }[source];

  const result = await LaterOnDialog.prompt({
    title: tr("editProjectTitle", { name: project.name }),
    fields: [
      {
        name: "name",
        label: tr("projectNameLabel"),
        value: project.name,
        placeholder: tr("projectNamePlaceholder"),
        maxLength: 28
      },
      {
        name: "note",
        label: tr("projectNoteLabel"),
        value: project.note || "",
        placeholder: tr("projectNotePlaceholder"),
        multiline: true,
        rows: 3,
        maxLength: 200
      }
    ],
    cover: {
      name: "cover",
      label: tr("cover"),
      value: shownCover,
      derived: !storedCover,
      note: coverNotes[0],
      removedNote: coverNotes[1],
      // 封面组合：从项目里已抓到的封面里点选最多 3 张，拖拽决定顺序。
      // 传了 candidates 才会出现这一块（收藏条目的编辑弹窗不传，界面不变）。
      candidates,
      picks: storedPick,
      picksName: "coverPick",
      picksLabel: tr("coverPicks"),
      maxPicks: 3,
      picksNote: tr("coverPicksHint")
    },
    confirmText: tr("save")
  });
  if (!result?.ok) return;
  const nextName = (result.values?.name ?? "").trim();
  const nextNote = (result.values?.note ?? "").trim();
  const nextCover = (result.values?.cover ?? "") || "";
  const nameChanged = nextName && nextName !== project.name;
  const noteChanged = nextNote !== (project.note || "").trim();
  // 封面动没动，要跟「打开弹窗时看到的那张」比。关键是别把自动取的那张
  // 顺手写成项目自己的封面 —— 那样它就不再跟着项目里的新收藏变了。
  const coverChanged = nextCover !== shownCover && nextCover !== storedCover;
  // 封面组合：弹窗里给了备选就一定会带回一个数组（可能是空数组 = 全部取消）。
  // 没给备选（比如这个项目里还没有任何封面）时这份结果里没有这个键，那就维持原样。
  const nextPick = pickAlive(result.values?.coverPick ?? storedPick);
  const pickChanged = nextPick.join(",") !== storedPick.join(",");
  if (!nameChanged && !noteChanged && !coverChanged && !pickChanged) return;
  // 名字若清空就沿用原来的，避免类目变成空白。
  const finalName = nameChanged ? nextName : project.name;
  if (nameChanged && projects.some((entry) => entry.id !== projectId && entry.name === finalName)) {
    showToast(tr("duplicateProject"));
    return;
  }
  projects = projects.map((entry) => {
    if (entry.id !== projectId) return entry;
    const updated = {
      ...entry,
      name: finalName,
      note: nextNote,
      // 没动过封面就原样保留（含「没有自定义封面」这个状态）。
      ...(coverChanged ? { cover: nextCover } : {})
    };
    if (pickChanged) {
      // 全部取消 = 回到「按项目内容自动拼封面」，把字段删掉，别在存储里留个空壳。
      if (nextPick.length) updated.coverPick = nextPick;
      else delete updated.coverPick;
    }
    return updated;
  });
  await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
  render();
  // 提示按实际改了什么来写，不啰嗦。
  const changed = [
    nameChanged ? tr("projectUpdateName") : "",
    noteChanged ? tr("projectUpdateNote") : "",
    coverChanged ? tr("projectUpdateCover") : "",
    pickChanged ? tr("projectUpdateCollage") : ""
  ].filter(Boolean).join(" · ");
  showToast(nameChanged ? tr("projectUpdated", { name: finalName, changes: changed }) : tr("projectChangesSaved", { changes: changed }));
}

function nextLibraryRender(fn) {
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(fn, { timeout: 250 });
  else window.setTimeout(fn, 16);
}

// grid 里第 index 张卡片的当前节点。批次组头也是 grid 的子元素，但不占卡片
// 序号——卡片定位必须跳过它，否则增量对齐会把卡片插到组头的错位处。
function cardNodeAt(index) {
  let seen = 0;
  for (const node of grid.children) {
    if (node.classList && node.classList.contains("batch-head")) continue;
    if (seen === index) return node;
    seen += 1;
  }
  return null;
}

function renderCards(visible, start, token) {
  if (token !== libraryRenderToken) return;
  // 只画到「已经翻到的那一页」。visible 本身是完整的，截断发生在 DOM 这一层。
  const limit = Math.min(renderLimit, visible.length);
  if (start >= limit) { syncLoadMore(); applyCurrentHighlight(); return; }
  const end = Math.min(start + LIBRARY_RENDER_BATCH, limit);
  for (let index = start; index < end; index += 1) {
    const item = visible[index];
    let card = cardMap.get(item.id);
    if (!card) { card = createCard(item); cardMap.set(item.id, card); }
    else updateCard(card, item);
    const anchor = cardNodeAt(index);
    if (anchor !== card) grid.insertBefore(card, anchor);
  }
  if (initialLocateItemId && cardMap.has(initialLocateItemId)) {
    const targetId = initialLocateItemId;
    initialLocateItemId = null;
    requestAnimationFrame(() => locateCard(targetId));
  } else if (end >= limit) {
    // 当前筛选里没有这篇时尊重筛选，不强行跳档；同时结束这次定位任务。
    // （定位的那一篇在 renderCardsView() 里已经先把上限撑到它所在的位置，
    //   所以「翻到这一页还没找到」= 它确实不在这次的结果里。）
    initialLocateItemId = null;
  }
  if (end < limit) {
    nextLibraryRender(() => renderCards(visible, end, token));
    return;
  }
  // 只在整次渲染的最后一批结束时高亮一次，而不是每批都扫一遍全部卡片。
  applyCurrentHighlight();
  if (batchHeadersDirty) { batchHeadersDirty = false; syncBatchHeaders(visible); }
  syncLoadMore();
}

// ── 等待整理的批次分组 ─────────────────────────────────────
// 同一次收藏动作（单篇也算）落库时打同一个 batchId（见 background.js），
// 在「等待整理」里按批插组头：什么时间收的 · 这批还有几篇没归类。
// 没打 batchId 的是批次功能之前收的存量，归进「更早收藏」一组，
// 组头带「从已打开的窗口识别」——按当前所有窗口的标签网址把它们补成一批。
// 身份锚在批次上而不是 windowId 上：窗口关了、重启了都认得出。
let batchHeaderMap = new Map();
// 点组头只看这一批：null = 不筛选；"" = 筛选「更早收藏」；其余 = 该 batchId。
// 搜索 / 离开等待整理时自动清掉（筛选在那儿没有意义），见 renderCardsView。
let activeBatchId = null;
let batchHeadersDirty = false;

function clearBatchHeaders() {
  for (const head of batchHeaderMap.values()) head.remove();
  batchHeaderMap.clear();
}

// 「b-1765352100000-ab12cd34」→ 「2026年12月10日 14:30」。解析不出就用「更早」。
function formatBatchTime(batchId) {
  const ms = Number((/^b-(\d+)-/.exec(batchId || "") || [])[1]);
  if (!Number.isFinite(ms)) return tr("batchTimeUnknown");
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return tr("batchDate", { y: d.getFullYear(), m: d.getMonth() + 1, day: d.getDate(), hm: `${pad(d.getHours())}:${pad(d.getMinutes())}` });
}

function buildBatchHeader(label, legacy, batchKey = "") {
  const head = document.createElement("div");
  head.className = "batch-head";
  if (activeBatchId === batchKey) head.classList.add("is-active");
  head.dataset.batchKey = batchKey;
  // 组头本身就是「只看这一批」的开关：点进去，再点出来。
  head.title = tr("batchHeadHint");
  head.addEventListener("click", () => {
    activeBatchId = activeBatchId === batchKey ? null : batchKey;
    renderCardsView();
  });
  const text = document.createElement("span");
  text.className = "batch-head-label";
  text.textContent = label;
  head.appendChild(text);
  if (legacy) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "batch-identify";
    button.textContent = tr("batchIdentify");
    // 别让「识别」把组头的筛选也触发一遍。
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      identifyLegacyBatch();
    });
    head.appendChild(button);
  }
  return head;
}

function syncBatchHeaders(visible) {
  // 只在纯「等待整理」视图分组；搜索（包括收窄到等待整理的搜索）是找东西，
  // 结果按命中排，插组头只会添乱。
  const groupable = !query && activeProject === "unfiled";
  clearBatchHeaders();
  if (!groupable) return;
  // 计数用整批（当前等待整理里该 batchId 的全部条目），不是眼前这一段——
  // 同批被排序打散时，组头只出现在批次第一次出现的地方，数字仍说全批。
  const counts = new Map();
  for (const item of visible) {
    const key = item.batchId || "";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const seen = new Set();
  for (const item of visible) {
    const key = item.batchId || "";
    if (seen.has(key)) continue;
    seen.add(key);
    const legacy = !item.batchId;
    const count = counts.get(key);
    const label = legacy
      ? tr("batchLegacy", { count })
      : tr("batchHeader", { time: formatBatchTime(item.batchId), count });
    const head = buildBatchHeader(label, legacy, key);
    const card = cardMap.get(item.id);
    if (card && card.parentNode === grid) grid.insertBefore(head, card);
    batchHeaderMap.set(item.id, head);
  }
}

// 把没有批次的存量条目按「已打开窗口的标签网址」识别归批。
// 只读标签页，不动任何窗口/标签；命中就给同一批新批次号，没命中的留在「更早收藏」。
async function identifyLegacyBatch() {
  const legacy = visibleItems.filter((item) => !item.batchId);
  if (!legacy.length) return;
  let urls;
  try {
    const tabs = await chrome.tabs.query({});
    urls = new Set(tabs.map((tab) => (tab.url || "").split("#")[0]).filter(Boolean));
  } catch {
    showToast(tr("operationFailed"), 4000);
    return;
  }
  const hit = legacy.filter((item) => urls.has((item.url || "").split("#")[0]));
  if (!hit.length) {
    showToast(tr("batchIdentifyNone"), 4000);
    return;
  }
  const batchId = `b-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    // 在读回的副本上改，写成功才合并进内存；写失败内存原样，界面重画即回退。
    const loaded = await ItemStore.load(chrome.storage.local);
    const hitIds = new Set(hit.map((item) => item.id));
    for (const item of loaded.items) {
      if (hitIds.has(item.id)) item.batchId = batchId;
    }
    await chrome.storage.local.set(ItemStore.writePatch(loaded.items, loaded.details));
    for (const item of items) {
      if (hitIds.has(item.id)) item.batchId = batchId;
    }
  } catch {
    showToast(tr("operationFailed"), 4000);
    return;
  }
  showToast(tr("batchIdentifyDone", { n: hit.length, miss: legacy.length - hit.length }), 5000);
  renderCardsView();
}

// ── 分页：首屏只铺一页，滚到底再续 ────────────────────────────
// 页面底部那一块「已显示 48 / 700 · 加载更多」。它既是一个显式按钮（键盘、
// 没有 IntersectionObserver 的环境都能用），也是自动续载的观察点：
// 快滚到它的时候（rootMargin 提前 400px）就先铺下一页，滚到底时内容已经在那儿了。
function syncLoadMore() {
  const footer = document.querySelector("#loadMore");
  if (!footer) return;
  const total = visibleItems.length;
  const shown = cardMap.size;
  if (!total || shown >= total) { footer.hidden = true; return; }
  footer.hidden = false;
  const button = footer.querySelector("button");
  const label = tr("loadMore", { n: total - shown });
  if (button && button.textContent !== label) button.textContent = label;
  setText(footer.querySelector(".load-more-progress"), tr("loadMoreProgress", { shown, total }));
}

function loadMoreCards() {
  if (renderLimit >= visibleItems.length) return;
  renderLimit = Math.min(renderLimit + LIBRARY_PAGE_SIZE, visibleItems.length);
  const token = ++libraryRenderToken;
  // 前面那一段已经在 DOM 里、顺序也没变，直接从现有末尾往下接；
  // 万一对不上（比如上一批还没画完就被打断），老老实实从头铺一遍，保证顺序正确。
  // 组头不占卡片序号，计数要跳过它（见 cardNodeAt）。
  const cardCount = [...grid.children].filter((node) => !node.classList?.contains("batch-head")).length;
  const start = cardCount === cardMap.size ? cardMap.size : 0;
  // 新的一页里可能藏着某个批次的第一张卡片，铺完要按新页重插组头。
  batchHeadersDirty = true;
  renderCards(visibleItems, start, token);
}

document.querySelector("#loadMore button")?.addEventListener("click", loadMoreCards);
// 滚到底自动续一页。没有 IntersectionObserver 的环境（jsdom、很老的浏览器）
// 就只剩下按钮——功能不缺，只是要多点一下。
if (typeof IntersectionObserver === "function") {
  const footer = document.querySelector("#loadMore");
  if (footer) {
    new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreCards();
    }, { rootMargin: "400px 0px" }).observe(footer);
  }
}

// YouTube 的最大分辨率封面（maxresdefault）对部分视频并不存在，
// 加载失败时逐级降到 hq720 / hqdefault / mqdefault，而不是让卡片留下空白。
const COVER_CHAIN = ["maxresdefault.jpg", "hq720.jpg", "hqdefault.jpg", "mqdefault.jpg"];
function nextCoverFallback(currentSrc) {
  let url;
  try {
    url = new URL(currentSrc);
  } catch {
    return "";
  }
  const matched = /^\/vi\/([^/]+)\/([^/]+\.jpg)$/.exec(url.pathname);
  if (!matched || url.hostname !== "i.ytimg.com") return "";
  const index = COVER_CHAIN.indexOf(matched[2]);
  if (index === -1) return "";
  const next = COVER_CHAIN[index + 1];
  if (!next) return "";
  url.pathname = `/vi/${matched[1]}/${next}`;
  url.search = "";
  return url.href;
}

// 把「正在读」那篇标出来（全屏与侧栏都会用到这个共享标记）。
// 以前每批渲染都会把 700 张卡全扫一遍、逐张写 dataset / 切 class；
// 真正会变的只有「上一张」和「这一张」两张卡，所以记住上次那张，只动这两张。
// 注意：这里**不能**用「上次高亮的 id 和这次一样就直接返回」来省事。
// 卡片的 DOM 是会被销毁重建的——renderCardsView() 开头会把不在当前可见集合里的卡片
// remove() 掉并从 cardMap 删除，切回来时 createCard() 造的是全新节点（不带 is-current），
// 而 currentItemId 一直没变。一旦按 id 提前返回，重建出来的卡片就永远补不上高亮：
// 表现为「正在读的那篇切一次项目/清一次搜索，橙色描边就没了，切回来也不回来」。
// 所以只做「值没变就不重复写」的微优化，不做整段跳过。
let lastHighlightId = null;
function applyCurrentHighlight() {
  const label = tr("currentReading");
  const next = currentItemId || null;
  if (lastHighlightId && lastHighlightId !== next) {
    const old = cardMap.get(lastHighlightId);
    if (old) {
      if (old.dataset.currentLabel) delete old.dataset.currentLabel;
      old.classList.remove("is-current");
    }
  }
  const cur = next ? cardMap.get(next) : null;
  if (cur) {
    if (cur.dataset.currentLabel !== label) cur.dataset.currentLabel = label;
    if (!cur.classList.contains("is-current")) cur.classList.add("is-current");
  }
  lastHighlightId = next;
}

// 把「正在读」的卡片滚进可视区域（只在该页面还活着时调用，比如从侧栏点开、
// 全屏标签页还没跳走时；标签页一旦导航走就别滚了）。
function locateCard(id) {
  if (!id) return;
  const card = cardMap.get(id);
  // jsdom / 极端环境下没有 scrollIntoView，包一层避免报错（真实浏览器里才有用）。
  if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "center", behavior: "smooth" });
}

// 要定位的那一篇如果还在后面几页没铺出来，就先把上限撑到它那里。
// 分页之后「正在读的那篇在第 300 条」是常态：不先把那一段铺出来，
// 侧栏点开文章时这边既不会高亮也不会滚过去，看着像「没反应」。
function revealItem(id) {
  if (!id) return false;
  const index = visibleItems.findIndex((item) => item.id === id);
  if (index < 0) return false;
  if (index < renderLimit) return true;
  renderLimit = index + 1;
  renderCards(visibleItems, 0, ++libraryRenderToken);
  return true;
}

// 卡片是复用的 DOM，封面换了要能同步刷新（用户自己上传/移除封面时尤其明显）。
const coverPlaceholders = new WeakMap();
function applyCover(card, item) {
  const cover = card.querySelector(".cover");
  if (!cover) return;
  // 模板里自带的那块默认占位（LaterOn Logo），封面加载失败或没有封面时就退回它。
  let placeholder = coverPlaceholders.get(card);
  if (!placeholder) {
    placeholder = cover.querySelector(".cover-placeholder");
    if (placeholder) coverPlaceholders.set(card, placeholder);
  }
  const current = cover.querySelector("img.cover-img");
  const src = resolveImage(item);
  if (src) {
    // 封面没变就别动 DOM，省得图片重新加载闪一下。
    if (current && current.getAttribute("src") === src) return;
    const img = document.createElement("img");
    img.className = "cover-img";
    // 小红书等站点的图片 CDN 会拒绝带 chrome-extension:// Referer 的请求（403），
    // 明确声明「不发 Referer」它们才会正常返回图片。
    img.referrerPolicy = "no-referrer";
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("error", () => {
      const fallback = nextCoverFallback(img.src);
      if (fallback) img.src = fallback;
      // 降级链走完仍拿不到图：退回 LaterOn 的 Logo，而不是留一块空白。
      else if (placeholder) cover.replaceChildren(placeholder);
    });
    // 有真实封面就替换掉占位，避免占位与封面上下叠在一起。
    cover.replaceChildren(img);
  } else if (current || (placeholder && !cover.contains(placeholder))) {
    if (placeholder) cover.replaceChildren(placeholder);
    else cover.replaceChildren();
  }
}

// 「收藏时看到的标题」那一行：只在这一版和现在的标题确实不同时才显示。
// 场景：网站几天后改了标题，或者视频下架、页面变成一句「视频去哪了呢」——
// 收藏里的标题会被更新成新的那一条，当初看到的那条就只留在 titleAtSave 里了。
function titleAtSaveText(item) {
  const then = String(item?.titleAtSave || "").trim();
  const now = String(item?.title || "").trim();
  if (!then || then === now || then.length < 2) return "";
  // 没抓到标题时会退回网址 / 域名兜底值，那不算标题，不必展示。
  if (/^https?:\/\//i.test(then)) return "";
  if (/^[a-z0-9-]+(\.[a-z]{2,}){1,2}$/i.test(then)) return "";
  return tr("titleAtSaveLine", { title: then });
}

function syncTitleAtSave(element, item) {
  if (!element) return;
  const text = titleAtSaveText(item);
  setText(element, text);
  element.hidden = !text;
}

function createCard(item) {
  const fragment = template.content.cloneNode(true);
  const card = fragment.querySelector(".card");
  const coverLink = fragment.querySelector(".cover-link");
  const titleLink = fragment.querySelector(".title-link");
  const favicon = fragment.querySelector(".favicon");
  const readToggle = fragment.querySelector(".read-toggle");
  const projectSelect = fragment.querySelector(".project-select");
  card.dataset.id = item.id;
  // 回收站里的卡片不参与拖拽排序，也没有「标已读 / 移到项目 / 编辑」——
  // 在那儿能做的只有「捞回来」和「真删掉」，多给几个按钮只会让人误改一个已删的条目。
  const trashed = !!item.deletedAt;
  card.draggable = !trashed;
  if (trashed) card.classList.add("is-trashed");
  // 导入文件属于不可信输入。修饰键点击会绕过 openItem() 的 JS 校验、直接走 href，
  // 因此 DOM 本身也只能放 http/https，不能把 javascript: 等协议留给浏览器执行。
  coverLink.href = titleLink.href = safeTarget(item.url) || "#";
  setText(fragment.querySelector(".title-link h2"), item.title);
  syncTitleAtSave(fragment.querySelector(".title-at-save"), item);
  setText(fragment.querySelector(".description"), IS_EMPTY_SUMMARY.test(item.description) ? tr("noDescription") : item.description);
  fragment.querySelector(".source-name").textContent = item.source;
  fragment.querySelector("time").textContent = formatTime(item.savedAt);
  favicon.src = item.favicon;
  favicon.loading = "lazy";
  favicon.decoding = "async";
  favicon.addEventListener("error", () => { favicon.style.visibility = "hidden"; });
  applyCover(card, item);
  card.classList.toggle("is-read", item.status === "done");
  card.classList.toggle("is-reading", item.status === "reading");
  readToggle.textContent = readToggleLabel(item.status);
  readToggle.setAttribute("aria-label", readToggleLabel(item.status));
  fillProjectSelect(projectSelect, item.projectId || "");
  // 下拉选项懒填：初始只有「等待整理」和这篇自己归属的项目，等用户真去点才铺满。
  armLazyProjectSelect(projectSelect, item.projectId || "");
  // fillProjectSelect 只负责把选项铺出来，它自己**不会选中**——不在这里补这一行，
  // 新建出来的卡片会一直停在下拉的第一项「等待整理」上：已经归到某个项目的条目，
  // 在搜索结果里（卡片是这一轮才新建的）看着就像还没整理过，要等下一次
  // updateCard 把 value 对齐才纠正过来。归档项目的条目同理。
  projectSelect.value = item.projectId || "";
  card.classList.toggle("selected", selectedIds.has(item.id));
  const check = card.querySelector(".select-check");
  if (check) check.checked = selectedIds.has(item.id);
  return card;
}

// 给卡片上的「所属项目」下拉填选项：永远先放「待整理」，再放所有项目。
// ensureId/ensureName 用于「刚从浮层里新建了项目」这种边界——那个 id 可能还没进 projects，
// 或者它属于一个已归档的项目（归档项目不在正常选项里，但卡片仍然要显示它），
// 卡片 select 需要这个选项才能把 .value 设对，否则卡片上会显示成「等待整理」。
//
// 性能：700 张卡 × 每张铺满全部项目 = 6300 个 <option> 节点，是首屏的大头。
// 所以改成**懒填**：初始只放「等待整理」和这篇自己归属的那一项（足够把 .value 设对），
// 等用户真的去点这个下拉，才一次性铺满全部项目（见 lazyFillAllProjects）。
function fillProjectSelect(select, ensureId, ensureName) {
  select.replaceChildren();
  select.append(new Option(tr("inbox"), ""));
  if (ensureId && ![...select.options].some((option) => option.value === ensureId)) {
    // 优先用 projects 里的真实名字（当前项通常就是某个项目）；ensureName 兜底给
    // 「刚新建还没进 projects / 已归档项目」这类边缘情况。
    const name = ensureName || projects.find((project) => project.id === ensureId)?.name || tr("newProject");
    select.append(new Option(name, ensureId));
  }
}

// 首次与下拉交互时，把全部项目补进去（只做一次）。
function lazyFillAllProjects(select, ensureId) {
  if (select.dataset.projectsFilled === "1") return;
  select.dataset.projectsFilled = "1";
  // 保留「等待整理」；其余按当前 projects 铺满。归档项目照旧不放（不可再选）。
  projects.filter((project) => !project.archived).forEach((project) => {
    if (![...select.options].some((option) => option.value === project.id)) {
      select.append(new Option(project.name, project.id));
    }
  });
  // 如果这篇归属一个刚新建 / 已归档、不在 projects 列表里的项目，把它也补上。
  if (ensureId && ![...select.options].some((option) => option.value === ensureId)) {
    const name = projects.find((project) => project.id === ensureId)?.name || tr("newProject");
    select.append(new Option(name, ensureId));
  }
}

// 给卡片绑懒填：首次 pointerdown / focus / keydown 时铺满全部项目。
function armLazyProjectSelect(select, ensureId) {
  if (!select || select.dataset.lazyArmed === "1") return;
  select.dataset.lazyArmed = "1";
  const fill = () => lazyFillAllProjects(select, ensureId);
  select.addEventListener("pointerdown", fill, { once: true });
  select.addEventListener("focus", fill, { once: true });
  select.addEventListener("keydown", fill, { once: true });
}

function updateCard(card, item) {
  card.classList.toggle("is-read", item.status === "done");
  card.classList.toggle("is-reading", item.status === "reading");
  const readToggle = card.querySelector(".read-toggle");
  if (readToggle) {
    readToggle.textContent = readToggleLabel(item.status);
    readToggle.setAttribute("aria-label", readToggleLabel(item.status));
  }
  // 标题和摘要也能同步跟上：卡片是复用的 DOM（只在第一次出现时新建），
  // 不同步的话，改完标题、或重复收藏抓到更好的信息，卡片上会一直是旧文字。
  setText(card.querySelector(".title-link h2"), item.title);
  syncTitleAtSave(card.querySelector(".title-at-save"), item);
  setText(card.querySelector(".description"), IS_EMPTY_SUMMARY.test(item.description) ? tr("noDescription") : item.description);
  const target = safeTarget(item.url) || "#";
  const titleLink = card.querySelector(".title-link");
  const coverLink = card.querySelector(".cover-link");
  if (titleLink?.getAttribute("href") !== target) titleLink.href = target;
  if (coverLink?.getAttribute("href") !== target) coverLink.href = target;
  applyCover(card, item);
  const projectSelect = card.querySelector(".project-select");
  const targetProject = item.projectId || "";
  if (projectSelect.value !== targetProject) {
    // 下拉是懒填的，初始只有「等待整理」+ 这篇当时归属的那一项。如果归属变了、
    // 而新项目还没被铺进选项，直接 .value = xxx 是设不上的（会退回「等待整理」）——
    // 这正是 1.68.0 修过的那个「已归类却显示等待整理」的另一种走法：
    // 卡片不被重建、只走 updateCard 的时候（例如全局搜索里把一篇拖进别的项目）。
    // 所以缺选项就先按新归属重建一次下拉（仍只放「等待整理」+ 这一项，不影响懒填）。
    if (targetProject && ![...projectSelect.options].some((option) => option.value === targetProject)) {
      fillProjectSelect(projectSelect, targetProject);
    }
    projectSelect.value = targetProject;
  }
  card.classList.toggle("selected", selectedIds.has(item.id));
  const check = card.querySelector(".select-check");
  if (check) check.checked = selectedIds.has(item.id);
}

// 只在文字真的变了时才写 DOM —— 避免每次重渲染都惊动浏览器重新排版。
function setText(element, value) {
  if (!element) return;
  const next = value == null ? "" : String(value);
  if (element.textContent !== next) element.textContent = next;
}

// ── 编辑收藏的标题 / 摘要 ──────────────────────────────────
// 没抓到摘要时存的就是「暂无摘要」这几个字，编辑时要把占位当成「空」显示给用户。
const NO_SUMMARY = "暂无摘要";
const IS_EMPTY_SUMMARY = /^\s*(暂无摘要|No summary)?\s*$/i;
// 自动抓取难免有偏差（标题带站名、摘要抓成导航文字），所以允许用户自己改。
// 改过的会被标记为 titleEdited / descriptionEdited，
// 之后再次收藏同一网址时，后台不会再拿自动抓取的结果覆盖掉用户手写的版本。
async function editItem(item) {
  const result = await LaterOnDialog.prompt({
    title: tr("editItem"),
    message: IS_EMPTY_SUMMARY.test(item.description) ? tr("missingSummaryHint") : "",
    // 封面：可以自己上传一张本地图片（自动压缩后保存），也可以移除，显示回 Logo 占位。
    cover: { name: "cover", label: tr("cover"), value: resolveImage(item) },
    fields: [
      { name: "title", label: tr("title"), value: item.title, maxLength: 200 },
      {
        name: "description",
        label: tr("summary"),
        value: IS_EMPTY_SUMMARY.test(item.description) ? "" : item.description,
        placeholder: tr("summaryPlaceholder"),
        multiline: true,
        maxLength: 500
      }
    ],
    confirmText: tr("save")
  });
  if (!result?.ok) return;

  const values = result.values || {};
  const patch = {};
  const nextTitle = (values.title ?? item.title).trim();
  const nextDescription = (values.description ?? item.description).trim();
  if (nextTitle && nextTitle !== item.title) {
    patch.title = nextTitle;
    patch.titleEdited = true;
  }
  const finalDescription = nextDescription || NO_SUMMARY;
  if (finalDescription !== item.description) {
    patch.description = finalDescription;
    patch.descriptionEdited = true;
  }
  // 封面：值是 data URL（用户上传的图）或 ""（移除）。和原来不一样才写，
  // 没动过时 values.cover 就等于传进去的旧值，不会触发无谓的写入。
  // 本体（base64 大图）放进单独的 COVERS_KEY，收藏条目里只记一个 local://<id> 的指针，
  // 这样收藏列表始终是纯文字小数据，页面打开才不会被拖慢。
  // 本体与指针由后台在同一次 set 里提交（见 background.js mutateItems 的 cover 参数）：
  // 分两次写，第二次失败就会留下孤儿大图或者指向空处的破图。
  const originalCover = resolveImage(item);
  let coverRequest = null;
  if (typeof values.cover === "string" && values.cover !== originalCover) {
    patch.image = values.cover ? `local://${item.id}` : "";
    coverRequest = { id: item.id, dataUrl: values.cover || "" };
    // 记一笔：这是用户自己定的封面，之后再收藏同一网址时别用自动抓取的把它盖掉。
    patch.imageEdited = true;
  }
  if (!Object.keys(patch).length) { showToast(tr("noChanges")); return; }
  if (!await updateItem(item.id, patch, coverRequest)) return;
  // 立刻重画一次：存储的变更广播不一定会回到自己这个页面，靠它会显得「改了没反应」。
  render();
  showToast(tr("changesSaved"));
}

function selectProject(projectId, { asHome = false } = {}) {
  clearSearch();
  // 换一屏就把搜索范围收回「全部」：把「只搜等待整理」的开关带进别的项目里，
  // 搜出来的结果会跟眼前这一屏完全无关（下面本来就会 render，这里不必重复触发）。
  resetSearchScope();
  activeProject = normalizeProject(projectId);
  pageTitleMode = asHome ? "home" : "section";
  renderProjects();
  render();
  chrome.storage.local.set({ [ACTIVE_PROJECT_KEY]: activeProject }).catch(() => {});
}

function normalizeProject(projectId) {
  if (projectId === "archive" || projectId === "all" || projectId === "unfiled" || projectId === "trash") return projectId;
  return projects.some((project) => project.id === projectId) ? projectId : "all";
}

// ── 项目置顶 ────────────────────────────────────────────────
// 置顶（project.pinned）的实现刻意做得很简单：**置顶的项目永远排在数组最前面**。
// 这样「存储里的顺序」就是「侧栏看到的顺序」，拖拽排序按屏幕算出来的下标可以直接用，
// 不用再做一次「显示顺序 ↔ 存储顺序」的换算（多一层换算就多一处会对不上的地方）。
function sortPinnedFirst(list) {
  const pinned = list.filter((project) => project.pinned);
  const rest = list.filter((project) => !project.pinned);
  return [...pinned, ...rest];
}

// 置顶 / 取消置顶（右键菜单和「⋯」菜单里的同一项）。
// 取消时不去猜「它原来在第几个」（没人记得住），只让它从置顶那一拨里退出来，
// 落到最后一个还置顶的项目后面——位置基本不动，用户再拖一下就能微调。
async function toggleProjectPin(id) {
  const project = projects.find((entry) => entry.id === id);
  if (!project) return;
  const next = projects.filter((entry) => entry.id !== id);
  const moved = { ...project };
  // 除了该项目之外，还置顶着几个、普通的有几个——两者夹出它能去的下标范围。
  const plain = next.filter((entry) => !entry.pinned);
  const pins = next.length - plain.length;
  if (project.pinned) {
    // 取消置顶：回到它在普通列表里原来的那个位置（置顶时记下的序号），
    // 落在「还置顶着的那几个」之后。记不住（数据是别的界面写的）就排在置顶区之后。
    const back = Number.isInteger(project.pinFrom) ? Math.max(0, Math.min(project.pinFrom, plain.length)) : 0;
    delete moved.pinned;
    delete moved.pinFrom;
    next.splice(pins + back, 0, moved);
  } else {
    // 置顶：提到置顶那一拨的最后，并记下它原本排第几，取消时才能原样放回去。
    // 序号要在「还没把自己摘出去」的列表上算——摘出去之后 findIndex 永远找不到自己。
    const plainAll = projects.filter((entry) => !entry.pinned);
    moved.pinned = true;
    moved.pinFrom = Math.max(0, plainAll.findIndex((entry) => entry.id === id));
    next.splice(pins, 0, moved);
  }
  projects = next;
  renderProjects();
  await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
  showToast(tr(moved.pinned ? "pinDone" : "unpinDone", { name: project.name }));
}

function renderProjects() {
  syncDocumentTitle();
  const counts = new Map();
  let unfiled = 0;
  let trashed = 0;
  for (const item of items) {
    // 回收站里的不算进任何项目计数，也不属于「等待整理」。
    if (item.deletedAt) { trashed += 1; continue; }
    if (item.projectId) counts.set(item.projectId, (counts.get(item.projectId) || 0) + 1);
    else unfiled += 1;
  }
  document.querySelector("#allCount").textContent = items.filter((item) => !item.deletedAt && !itemIsArchived(item)).length;
  document.querySelector("#openArchive")?.classList.toggle("active", activeProject === "archive");
  document.querySelector("#openTrash")?.classList.toggle("active", activeProject === "trash");
  const trashCount = document.querySelector("#trashCount");
  if (trashCount) {
    trashCount.textContent = trashed;
    // 空的时候不挂一个「0」在那儿，免得侧栏永远有个像是待办的数字。
    trashCount.hidden = trashed === 0;
  }
  document.querySelector("#unfiledCount").textContent = unfiled;
  syncProjectsVisibility();
  // 「待整理」那块：有内容就高亮，并把提示写成一句要去办的事。
  const inbox = document.querySelector(".inbox-card");
  if (inbox) {
    inbox.classList.toggle("has-items", unfiled > 0);
    inbox.querySelector(".inbox-hint").textContent = unfiled
      ? tr("inboxPending", { n: unfiled })
      : tr("noInbox");
  }
  document.querySelectorAll(".project-nav").forEach((button) => button.classList.toggle("active", button.dataset.project === activeProject));

  // 项目列表的 DOM 始终维护完整，但只在具体项目里显示；首页已有图板，
  // 等待整理也保持独立，避免同一批项目在左侧重复出现。
  const projectList = document.querySelector("#projectList");
  // 正在改名时，重建列表会打断输入；先记下焦点是否在改名输入框上，重建后再还回去。
  const hadRenameFocus = !!document.activeElement?.classList?.contains("project-rename");
  projectList.replaceChildren();
  const pinCount = projects.filter((project) => project.pinned).length;
  const divider = document.createElement("div");
  divider.className = "project-pin-sep";
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", tr("pinnedProjects"));

  projects.filter((project) => !project.archived).forEach((project, index) => {
    const row = document.createElement("div");
    row.className = "project-row";
    row.dataset.id = project.id;
    row.dataset.project = project.id; // 拖拽放下时要读它，缺了会把归属写成 undefined

    row.classList.toggle("is-pinned", !!project.pinned);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `project-nav${activeProject === project.id ? " active" : ""}`;
    button.dataset.project = project.id;
    // 每行左侧不是文件夹图标，而是该项目的缩略图（和选项目浮层里的一样）：
    // 项目自带封面就用封面，否则取项目里某篇的封面，都没有就用名字首字做占位色块。
    const thumb = projectThumb(project.name, projectCoverFor(project.id));
    // 置顶的项目在缩略图右下角挂一枚图钉：一眼能看出「它不是因为名字排第一，是钉住的」。
    if (project.pinned) thumb.append(pinBadge());
    button.append(thumb);

    if (project.id === renamingId) {
      // 改名中：名字位置换成输入框（回车保存、Esc 取消、点到别处自动保存）。
      button.classList.add("is-renaming");
      const input = document.createElement("input");
      input.className = "project-rename";
      input.value = renameDraft;
      input.maxLength = 28;
      input.autocomplete = "off";
      input.setAttribute("aria-label", tr("projectNameLabel"));
      input.addEventListener("input", () => { renameDraft = input.value; });
      input.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("dblclick", (event) => event.stopPropagation());
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); input.blur(); }
        else if (event.key === "Escape") { event.preventDefault(); stopRename(); }
      });
      input.addEventListener("blur", () => commitRename(project.id, input));
      button.append(input);
    } else {
      const name = document.createElement("span");
      name.className = "project-name";
      name.textContent = project.name;
      name.title = tr("projectTip", { name: project.name, pinned: project.pinned ? tr("pinnedPrefix") : "" });
      button.append(name);
    }

    const count = document.createElement("strong");
    count.className = "nav-count";   // 和顶部两个入口同一个小圆标样式
    count.textContent = counts.get(project.id) || 0;
    button.append(count);

    button.addEventListener("click", () => { if (project.id !== renamingId) selectProject(project.id); });
    button.addEventListener("dblclick", (event) => {
      if (project.id === renamingId) return;
      event.preventDefault();
      startRename(project.id, project.name);
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openFolderMenu(project.id, event.clientX, event.clientY);
    });

    const more = document.createElement("button");
    more.type = "button";
    more.className = "project-more";
    more.title = tr("moreActions");
    more.setAttribute("aria-label", tr("projectAria", { name: project.name }));
    more.textContent = "⋯";
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      const rect = more.getBoundingClientRect();
      openFolderMenu(project.id, rect.right, rect.bottom + 6);
    });

    row.append(button, more);
    // 拖拽排序：整行可拖，抓着上下移动就能换顺序。
    row.draggable = true;
    row.addEventListener("dragstart", (event) => startFolderDrag(event, project.id, row));
    row.addEventListener("dragend", endFolderDrag);
    // 拖拽收藏到项目：监听挂在外层行上，这样右侧「⋯」那一小块也能接收放下。
    enableDropTarget(row);
    projectList.append(row);
    // 置顶区和其余项目之间画一条细线：告诉用户「上面这几个是钉住的，拖下来就是取消置顶」。
    if (pinCount && index === pinCount - 1 && projects.length > pinCount) projectList.append(divider.cloneNode(true));
  });

  const renameInput = projectList.querySelector(".project-rename");
  if (renameInput && (hadRenameFocus || renameFocusPending)) {
    // 第一次进入改名：全选，方便直接输入新名字；重渲染导致焦点丢失：光标放到末尾，接着打。
    const selectAll = renameFocusPending;
    renameFocusPending = false;
    renameInput.focus();
    const end = renameInput.value.length;
    renameInput.setSelectionRange(selectAll ? 0 : end, end);
  }

  refreshCardProjectOptions();
}

// 新建 / 改名 / 删除项目后，让已存在卡片上的「所属项目」下拉同步跟上，
// 否则下拉里会一直显示旧名字、或者找不到刚建好的项目。
//
// 性能：这个函数会遍历所有卡片重建下拉。而它挂在 renderProjects() 末尾，items
// 每次变化（点个已读、改个标题）都会经 renderProjects 绕进来一遍 —— 700 张卡就是
// 700 次 replaceChildren，正好把「下拉懒填」省下来的开销又还回去，也让增量更新
// 失去意义。所以先用项目指纹短路：项目本身没变，就没有任何一张卡的下拉需要重建。
// （卡片刚建出来时 createCard 已经把归属填对了，不依赖这里。）
let projectOptionsSignature = null;
function projectsFingerprint() {
  return projects.map((project) => `${project.id}\u0001${project.name}\u0001${project.archived ? 1 : 0}`).join("\u0002");
}
function refreshCardProjectOptions() {
  const signature = projectsFingerprint();
  if (signature === projectOptionsSignature) return;
  projectOptionsSignature = signature;
  for (const [id, card] of cardMap) {
    const select = card.querySelector(".project-select");
    if (!select) continue;
    // 按「这篇收藏自己归属的项目」重建并选中，而不是把 select 的旧值当依据：
    // 旧值只能反映上一次渲染的结果（卡片刚建出来时那一下还可能停在「等待整理」），
    // 项目归档后旧值对应的选项也会消失，照旧值恢复就把标签丢了。
    const projectId = items.find((entry) => entry.id === id)?.projectId || "";
    const name = projects.find((project) => project.id === projectId)?.name;
    fillProjectSelect(select, projectId, name);
    select.value = projectId;
    // 项目列表变了，之前可能已经懒填过（projectsFilled=1）、监听也可能已用过（once）。
    // 清掉两个标记、重新绑一遍监听，下次交互时按新的 projects 重新铺满。
    delete select.dataset.projectsFilled;
    delete select.dataset.lazyArmed;
    armLazyProjectSelect(select, projectId);
  }
}

function enableDropTarget(target) {
  if (target.dataset.project === "all") return;
  target.addEventListener("dragover", (event) => {
    // 正在拖的是「项目自己」（排序），这不是「把收藏放进项目」，别抢。
    if (isFolderDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    clearDropHighlights();
    target.classList.add("drop-target");
  });
  target.addEventListener("dragleave", (event) => {
    if (!isFolderDrag(event) && !target.contains(event.relatedTarget)) target.classList.remove("drop-target");
  });
  target.addEventListener("drop", async (event) => {
    if (isFolderDrag(event)) return; // 交给列表上的排序逻辑处理
    event.preventDefault();
    const itemId = event.dataTransfer.getData("text/plain");
    const destination = target.dataset.project;
    const projectId = destination === "unfiled" ? null : destination;
    const projectName = projectId ? projects.find((project) => project.id === projectId)?.name : tr("inbox");
    clearDropHighlights();
    // 多选整组：把这一叠全搬过去。拖影上画着 +N，松手就该是这个 N 一起动，
    // 否则「聚拢拖着走」只是好看，落下去还是只搬了一张。
    const groupIds = Array.isArray(groupDragIds)
      ? groupDragIds.filter((id) => items.some((entry) => entry.id === id))
      : [];
    if (groupIds.length > 1) {
      const result = await commitItemMutation("update", new Set(groupIds), { projectId });
      if (!result) return;
      // 搬完就退出多选：这批卡片已经离开当前视图（或已归好类），留着勾选只会让人误以为还没处理。
      finishBulk();
      showToast(tr("bulkMoved", { n: result.affected, name: projectName || tr("genericProject") }));
      return;
    }
    if (!itemId || !items.some((item) => item.id === itemId)) return;
    if (!await updateItem(itemId, { projectId })) return;
    showToast(tr("movedIntoProject", { name: projectName || tr("genericProject") }));
  });
}

function clearDropHighlights() {
  document.querySelectorAll(".drop-target").forEach((element) => element.classList.remove("drop-target"));
}

// ── 项目排序：按住项目行上下拖，换它在侧栏里的位置 ──────────
// 拖拽用自定义数据类型标记，和「拖收藏卡片进项目」共用一个放下的区域，
// 靠 isFolderDrag() 区分——否则拖项目会被当成「把某篇收藏移进来」。
const FOLDER_DRAG_TYPE = "application/x-lateron-folder";

function isFolderDrag(event) {
  const types = event?.dataTransfer?.types;
  return !!types && Array.from(types).includes(FOLDER_DRAG_TYPE);
}

function startFolderDrag(event, projectId, row) {
  // 从改名输入框或「⋯」按钮上按下的，交给它们自己处理（选文字 / 开菜单）。
  if (folderDragBlocked || renamingId) {
    event.preventDefault();
    return;
  }
  folderDragId = projectId;
  const transfer = event.dataTransfer;
  if (transfer) {
    transfer.effectAllowed = "move";
    try { transfer.setData(FOLDER_DRAG_TYPE, projectId); } catch {}
    if (typeof transfer.setDragImage === "function") {
      // 行本身是透明底，直接用它当拖拽影像会糊；克隆一份实体化的贴在光标上。
      const bounds = row.getBoundingClientRect();
      folderDragPreview = row.cloneNode(true);
      folderDragPreview.removeAttribute("draggable");
      folderDragPreview.classList.remove("is-dragging");
      folderDragPreview.classList.add("folder-drag-preview");
      folderDragPreview.style.width = `${bounds.width || 180}px`;
      document.body.append(folderDragPreview);
      const point = (value, size) => (Number.isFinite(value) ? Math.max(0, Math.min(size, value)) : 0);
      transfer.setDragImage(
        folderDragPreview,
        point(event.clientX - bounds.left, bounds.width || 180),
        point(event.clientY - bounds.top, bounds.height || 36)
      );
    }
  }
  row.classList.add("is-dragging");
  document.querySelector("#projectList")?.classList.add("is-sorting");
}

// 按指针纵向位置，把指示线插到「应该插进去的那两行之间」。
function moveFolderDropLine(pointerY) {
  const projectList = document.querySelector("#projectList");
  if (!projectList || !folderDragId) return;
  const rows = [...projectList.children].filter((element) => element.classList.contains("project-row"));
  let target = null;
  for (const row of rows) {
    if (row.dataset.id === folderDragId) continue; // 被拖的那行不参与比较
    const bounds = row.getBoundingClientRect();
    if (pointerY < bounds.top + bounds.height / 2) { target = row; break; }
  }
  // 先把「插到哪一行前面」换成下标（去掉被拖那项后，它前面还有几行），
  // 夹到允许区间里，再换回行对象——这样指示线本身也只在合法的落点上出现，
  // 用户看到的「会插到这里」和松手后的结果永远一致。
  const others = rows.filter((row) => row.dataset.id !== folderDragId);
  const index = target ? rows.slice(0, rows.indexOf(target)).filter((row) => row.dataset.id !== folderDragId).length : others.length;
  const [min, max] = folderDropRange();
  const before = others[Math.max(min, Math.min(max, index))] || null;
  if (!folderDropLine) {
    folderDropLine = document.createElement("div");
    folderDropLine.className = "folder-drop-line";
  }
  if (folderDropLine.nextSibling === before && folderDropLine.parentNode === projectList) return;
  projectList.insertBefore(folderDropLine, before); // before 为 null 时自动插到末尾
}

// 指示线上面有几行（不算被拖的那行）= 它在新顺序里该待的下标。
function folderDropIndex() {
  const projectList = document.querySelector("#projectList");
  if (!projectList || !folderDropLine?.parentNode) return null;
  const children = [...projectList.children];
  const lineAt = children.indexOf(folderDropLine);
  if (lineAt < 0) return null;
  return children
    .slice(0, lineAt)
    .filter((element) => element.classList.contains("project-row") && element.dataset.id !== folderDragId)
    .length;
}

async function commitFolderOrder() {
  const index = folderDropIndex();
  const dragged = projects.find((project) => project.id === folderDragId);
  if (index == null || !dragged) return;
  const rest = projects.filter((project) => project.id !== dragged.id);
  const [min, max] = folderDropRange();
  const at = Math.max(min, Math.min(max, index));
  rest.splice(at, 0, dragged);
  if (rest.every((project, i) => project.id === projects[i].id)) return; // 位置没变，不用写库
  projects = rest;
  await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
  showToast(tr("movedToPosition", { name: dragged.name, n: rest.indexOf(dragged) + 1 }));
}

// 拖拽排序只在「自己那一区」里发生：置顶的项目只能在置顶那几个之间换位，
// 普通项目只能在其余项目里换位。想把项目挪进 / 挪出置顶区请用右键菜单里的
// 「置顶项目 / 取消置顶」——拖动的时候悄悄改掉置顶状态，会让「拖到第 1 个」
// 这种动作的结果变得不可预测（拖上去就变成置顶，再拖下来就丢掉置顶）。
// 返回值是允许的下标区间 [最小, 最大]，下标按「去掉被拖的那项之后」的列表算。
function folderDropRange() {
  const rest = projects.filter((project) => project.id !== folderDragId);
  const pins = rest.filter((project) => project.pinned).length;
  const dragged = projects.find((project) => project.id === folderDragId);
  return dragged?.pinned ? [0, pins] : [pins, rest.length];
}

function endFolderDrag() {
  folderDragId = null;
  folderDragBlocked = false;
  folderDropLine?.remove();
  folderDropLine = null;
  folderDragPreview?.remove();
  folderDragPreview = null;
  document.querySelectorAll(".project-row.is-dragging").forEach((row) => row.classList.remove("is-dragging"));
  document.querySelector("#projectList")?.classList.remove("is-sorting");
  clearDropHighlights();
}

// ── 项目：图标 / 改名 / 更多菜单 / 删除 ───────────────────

// 项目封面：优先项目自己上传的封面（data URL），其次用户在「编辑项目」里挑的
// 封面组合里的第一张，否则取该项目里某篇的封面。
// 侧栏项目行和卡片上的「所属项目」浮层共用这一个，两处的缩略图才永远一致。
function projectCoverFor(projectId) {
  const project = projects.find((entry) => entry.id === projectId);
  if (project?.cover) return project.cover;
  const inProject = items.filter((entry) => !entry.deletedAt && (entry.projectId || "") === projectId);
  // resolveImage 兼容三种来源：本地上传的封面（local://<id> 指针）、旧的 data: 内联、远程 URL。
  // 挑过的就按挑的顺序找第一张能用的——和图板上「第 1 张占大格」保持一致。
  for (const id of (Array.isArray(project?.coverPick) ? project.coverPick : [])) {
    const picked = inProject.find((entry) => entry.id === id);
    const src = picked && resolveImage(picked);
    if (src) return src;
  }
  // 取第一篇「能解析出图」的收藏当这个项目的门面。
  for (const entry of inProject) {
    const src = resolveImage(entry);
    if (src) return src;
  }
  return null;
}

// 图钉图标（置顶 / 取消置顶共用）：slashed = true 时叠一道斜杠表示「取消」。
function pinIconSvg(slashed = false) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "pin-icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", PIN_FILL_PATH);
  svg.append(path);
  if (slashed) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    line.setAttribute("d", "M4 20 20 4");
    line.setAttribute("class", "pin-slash");
    svg.append(line);
  }
  return svg;
}

// 置顶角标：缩略图右下角的一枚小图钉。
function pinBadge() {
  const badge = document.createElement("span");
  badge.className = "project-pin-badge";
  badge.title = tr("pinned");
  badge.append(pinIconSvg());
  return badge;
}

// 没有封面时的占位：项目名首字 + 一块暖色底，看起来仍是「图板缩略图」。
function projectThumbPlaceholder(name) {
  const placeholder = document.createElement("span");
  placeholder.className = "project-ph";
  placeholder.textContent = (name || "·").trim().slice(0, 1);
  return placeholder;
}

// 项目缩略图（封面 / 首字占位），和「选项目」浮层里每行左侧那张小图同一套外观。
function projectThumb(name, cover) {
  const box = document.createElement("span");
  box.className = "nav-icon project-thumb";
  if (cover) {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    // 远程封面被防盗链挡掉时退回占位色块，不留一个破图。
    img.addEventListener("error", () => box.replaceChildren(projectThumbPlaceholder(name)));
    img.src = cover;
    box.append(img);
  } else {
    box.append(projectThumbPlaceholder(name));
  }
  return box;
}

function startRename(id, currentName) {
  closeFolderMenu();
  renamingId = id;
  renameDraft = currentName ?? projects.find((project) => project.id === id)?.name ?? "";
  renameFocusPending = true;
  renderProjects();
}

function stopRename() {
  renamingId = null;
  renameDraft = "";
  renameFocusPending = false;
  renderProjects();
}

async function commitRename(id, input) {
  // 已经取消或提交过了（Esc / 重复触发）就忽略，免得 blur 又把旧值写回去。
  if (renamingId !== id) return;
  const name = input.value.trim();
  const project = projects.find((entry) => entry.id === id);
  renamingId = null;
  renameDraft = "";
  renameFocusPending = false;
  if (!project) { renderProjects(); return; }
  if (!name || name === project.name) { renderProjects(); return; }
  if (projects.some((entry) => entry.id !== id && entry.name === name)) {
    showToast(tr("projectExists", { name }));
    renderProjects();
    return;
  }
  const previousProjects = projects;
  projects = projects.map((entry) => entry.id === id ? { ...entry, name } : entry);
  renderProjects();
  try {
    await chrome.storage.local.set({ [PROJECTS_KEY]: projects });
    showToast(tr("renamedTo", { name }));
  } catch {
    // 写不进去就把名字拨回去：侧栏已经画出新名字了，不回滚就是一条
    // 「重开就变回去」的假改名，用户还以为保存成功了。
    projects = previousProjects;
    renderProjects();
    showToast(tr("operationFailed"));
  }
}

async function toggleProjectArchive(id) {
  const project = projects.find((entry) => entry.id === id);
  if (!project) return;
  const archived = !project.archived;
  const next = projects.map((entry) => entry.id === id ? { ...entry, archived } : entry);
  await chrome.storage.local.set({ [PROJECTS_KEY]: next });
  projects = next;
  selectProject(archived ? "archive" : id);
  showToast(tr(archived ? "projectArchived" : "projectRestored"));
}

async function deleteProject(id) {
  const project = projects.find((entry) => entry.id === id);
  if (!project) return;
  // 删项目连带删的是「还在项目里的」网页。已经进了回收站的条目不算：
  // 它们随时可能被恢复，而恢复分支本来就会把「项目已不存在」的归属清空
  // （见 background.js mutateItems 的 restore），后台那边只做同一件事，
  // 不越过回收站直接把条目抹掉——否则「回收站里的东西只由你手动清空」就破了。
  const affected = items.filter((item) => item.projectId === id && !item.deletedAt).length;
  const confirmed = await LaterOnDialog.confirm({
    tone: "danger",
    title: tr("deleteProjectTitle", { name: project.name }),
    message: affected
      ? tr("deleteProjectItems", { n: affected })
      : tr("deleteEmptyProject"),
    confirmText: tr("deleteProject")
  });
  if (!confirmed) return;

  // 整表读改写交给后台：这一页手里的 items / projects 是内存快照（可能是几十毫秒前的），
  // 自己拼一整张表写回去，会把另一处刚收藏的条目连封面、详情一起抹掉——那是真删除，
  // 回收站里也找不回来。后台在写队列里重新读存储再算，这里只负责重新读回来画。
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ type: "DELETE_PROJECT", projectId: id });
  } catch {
    result = null;
  }
  if (!result?.ok) {
    showToast(tr("operationFailed"));
    return;
  }

  const [loaded, stored] = await Promise.all([
    ItemStore.load(chrome.storage.local),
    chrome.storage.local.get([PROJECTS_KEY, COVERS_KEY, ORDER_KEY])
  ]);
  items = loaded.items;
  projects = stored[PROJECTS_KEY] || [];
  covers = stored[COVERS_KEY] || {};
  orders = stored[ORDER_KEY] || {};
  if (activeProject === id) activeProject = "all";   // ACTIVE_PROJECT_KEY 后台已经改成 all
  renderProjects();
  render();
  const name = result.name || project.name;
  showToast(tr(result.affected ? "projectDeletedWithItems" : "projectDeleted", { name, n: result.affected }));
}

function openFolderMenu(projectId, x, y) {
  closeFolderMenu();
  const project = projects.find((entry) => entry.id === projectId);
  if (!project) return;
  const menu = document.createElement("div");
  menu.className = "folder-menu";
  menu.setAttribute("role", "menu");
  const title = document.createElement("p");
  title.className = "folder-menu-title";
  title.textContent = project.name;
  title.title = project.name;
  menu.append(
    title,
    // 置顶放在第一项：这是最常用的一步操作（把常用的项目挪到手边），
    // 也比「双击改名」更安全——点错了再点一次「取消置顶」就回来。
    menuItem(project.pinned ? tr("unpinProject") : tr("pinProject"), project.pinned ? "unpin" : "pin", () => toggleProjectPin(projectId)),
    menuItem(tr("rename"), "pencil", () => startRename(projectId, project.name)),
    menuItem(tr("editNote"), "note", () => editBoard(projectId)),
    // 只关标签页、不删收藏：读完一个专题想一次收干净标签页时用。
    menuItem(tr("closeTabsMenu"), "closeTabs", () => closeProjectTabs(projectId)),
    menuItem(tr(project.archived ? "restoreProject" : "archiveProject"), "archive", () => toggleProjectArchive(projectId)),
    menuItem(tr("deleteProject"), "trash", () => deleteProject(projectId), true)
  );
  document.body.append(menu);
  positionMenu(menu, x, y);
  folderMenu = menu;
  requestAnimationFrame(() => menu.classList.add("is-open"));
}

// ── 单篇收藏的右键菜单 ────────────────────────────────────
// 卡片上右键 = 这一篇能做的所有事，样式和图板的「项目菜单」完全一致（同一个 .folder-menu）。
// 这里刻意复用 folderMenu 这个变量：于是「点别处 / Esc / 滚动 / 窗口失焦自动关闭」全都白拿，
// 不用再抄一遍关闭逻辑。
function openItemMenu(itemId, x, y) {
  closeFolderMenu();
  const item = items.find((entry) => entry.id === itemId);
  if (!item) return;
  const card = cardMap.get(itemId) || grid.querySelector(`.card[data-id="${cssEscape(itemId)}"]`);
  const menu = document.createElement("div");
  menu.className = "folder-menu";
  menu.setAttribute("role", "menu");
  const title = document.createElement("p");
  title.className = "folder-menu-title";
  const heading = (item.title || "").trim() || item.source || tr("itemFallback");
  title.textContent = heading.length > 20 ? `${heading.slice(0, 20)}…` : heading;
  title.title = heading;   // 标题被截短了，悬停能看到全名
  const picked = selectMode && selectedIds.has(item.id);
  // 只放「卡片上不方便做 / 做不到」的几项：
  // 「标为已读」和「移动到项目」在卡片上本来就有明显的按钮，不重复占用右键菜单。
  menu.append(title, menuItem(tr("itemOpen"), "open", () => openItemInNewTab(item)));
  if (item.deletedAt) {
    // 回收站里能做的只有两件：捞回来，或者真删掉。编辑与「移动到项目」在那儿没有意义。
    menu.append(
      menuItem(tr("restore"), "restore", () => restoreItems([item.id])),
      menuItem(tr("purge"), "trash", () => purgeItems([item.id]), true)
    );
  } else {
    menu.append(
      menuItem(tr("itemEdit"), "pencil", () => editItem(item)),
      // 批次只在等待整理里分组，菜单项也只在那儿出现；搜索结果里没有批次概念。
      ...(!query && activeProject === "unfiled" ? [menuItem(tr("itemMoveBatch"), "batch", () => openBatchMoveMenu(item, x, y))] : []),
      menuItem(picked ? tr("itemDeselect") : tr("itemSelect"), picked ? "deselect" : "multi", () => startMultiSelect(item.id, card, !picked)),
      menuItem(tr("delete"), "trash", () => deleteItem(item.id), true)
    );
  }
  document.body.append(menu);
  positionMenu(menu, x, y);
  folderMenu = menu;
  requestAnimationFrame(() => menu.classList.add("is-open"));
}

async function openItemInNewTab(item) {
  const target = safeTarget(item.url);
  if (!target) { showToast(tr("invalidUrlShort")); return; }
  await chrome.tabs.create({ url: target, active: false, openerTabId: libraryTabId || undefined });
}

// 右键菜单「移动到批次…」：把这一篇挪进等待整理里已有的另一批，或移出批次
// 归进「更早收藏」。只改 batchId、不动排序——组头按相邻变化重算，这一篇会
// 出现在目标批次组里（组内位置由当前排序决定，不强插到末尾）。
function openBatchMoveMenu(item, x, y) {
  closeFolderMenu();
  const menu = document.createElement("div");
  menu.className = "folder-menu";
  menu.setAttribute("role", "menu");
  const title = document.createElement("p");
  title.className = "folder-menu-title";
  const heading = (item.title || "").trim() || item.source || tr("itemFallback");
  title.textContent = heading.length > 20 ? `${heading.slice(0, 20)}…` : heading;
  title.title = heading;
  menu.append(title);
  // 候选 = 等待整理里现在有的批次，不含这一篇自己所在的批；批次号里编着收藏
  // 时间戳，倒序就是「最近收的在前」；「更早收藏」（key 为空）解析不出时间，自然垫底。
  const counts = new Map();
  for (const entry of items) {
    if (entry.deletedAt || entry.projectId) continue;
    const key = entry.batchId || "";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const ownKey = item.batchId || "";
  const batchTime = (key) => Number((/^b-(\d+)-/.exec(key) || [])[1]) || 0;
  const options = [...counts.keys()].filter((key) => key !== ownKey)
    .sort((a, b) => batchTime(b) - batchTime(a));
  if (!options.length) {
    const empty = document.createElement("p");
    empty.className = "folder-menu-title";
    empty.textContent = tr("batchMoveNone");
    menu.append(empty);
  } else {
    for (const key of options) {
      const label = key
        ? tr("batchHeader", { time: formatBatchTime(key), count: counts.get(key) })
        : tr("batchLegacy", { count: counts.get(key) });
      menu.append(menuItem(label, key ? "batch" : "restore", () => moveItemToBatch(item.id, key || null)));
    }
  }
  document.body.append(menu);
  positionMenu(menu, x, y);
  folderMenu = menu;
  requestAnimationFrame(() => menu.classList.add("is-open"));
}

async function moveItemToBatch(itemId, batchId) {
  // batchId 为 null = 移出批次（归「更早收藏」）。写失败时 updateItem 自己
  // 会弹「操作失败」并保持内存不变，这里不用重复兜底。
  await updateItem(itemId, { batchId: batchId || null });
}

// 菜单贴边时自动往回收，保证整块完整可见（项目菜单和收藏菜单共用）。
function positionMenu(menu, x, y) {
  const rect = menu.getBoundingClientRect();
  const width = rect.width || 180;
  const height = rect.height || 96;
  const left = Math.min(Math.max(8, x - width), Math.max(8, window.innerWidth - width - 8));
  const top = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function cssEscape(value) {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&");
}

// 从右键菜单里点「多选」：进入多选模式，并把这一篇先勾上（取消则勾掉）。
// 已经选中时这项变成「取消选择」，方便在多选状态里直接反悔。
function startMultiSelect(itemId, card, on) {
  if (!selectMode) setSelectMode(true);
  toggleSelect(itemId, card, on);
}

function menuItem(label, icon, onPick, danger = false) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = `folder-menu-item${danger ? " danger" : ""}`;
  item.setAttribute("role", "menuitem");
  // 铅笔（重命名 / 编辑）/ 带字的纸（简介）/ 垃圾桶（删除）——都是描边图标（fill:none）。
  // 置顶用另一套实心图钉（见 pinIconSvg），不在这里。
  const ICON_PATHS = {
    pencil: "M4 20h4L20 8l-4-4L4 16zM14 6l4 4",
    note: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h4",
    archive: "M3 4h18v4H3zM5 8v12h14V8M9 12h6",
    // 窗口里一个叉：表示「关标签页」而不是「删条目」。
    closeTabs: "M4 5h16v14H4zM9.5 9.5l5 5M14.5 9.5l-5 5",
    trash: "M4 7h16m-10 4v6m4-6v6M9 7l1-3h4l1 3m3 0-1 13H7L6 7",
    // 逆时针回转箭头：从回收站把它捞回来。
    restore: "M4 9h9a5.5 5.5 0 1 1 0 11H8M4 9l4-4M4 9l4 4",
    // 下面几个是「单篇收藏菜单」用的：
    open: "M14 5h5v5M19 5l-8 8M17 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h5",
    multi: "M3.5 6.5h7v7h-7zM13.5 6.5h7v7h-7zM5 10l1.6 1.6L9 8",
    deselect: "M3.5 6.5h7v7h-7zM5.5 8.6l3 2.8M8.5 8.6l-3 2.8M14 10h6",
    // 三条长短不一的横线：批次分组（一叠一起收进来的）。
    batch: "M4 6h16M4 12h16M4 18h9"
  };
  const text = document.createElement("span");
  text.textContent = label;
  if (icon === "pin" || icon === "unpin") {
    item.append(pinIconSvg(icon === "unpin"), text);
  } else {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICON_PATHS[icon] || ICON_PATHS.trash);
    svg.append(path);
    item.append(svg, text);
  }
  item.addEventListener("click", (event) => {
    event.stopPropagation();
    closeFolderMenu();
    onPick();
  });
  return item;
}

function closeFolderMenu() {
  folderMenu?.remove();
  folderMenu = null;
}

document.addEventListener("pointerdown", (event) => {
  if (folderMenu && !folderMenu.contains(event.target)) closeFolderMenu();
}, true);
window.addEventListener("blur", closeFolderMenu);
window.addEventListener("resize", closeFolderMenu);
document.addEventListener("scroll", closeFolderMenu, true);

// 在全屏收藏库里点一篇收藏：把「全屏」切换成「原文 + 侧栏」的阅读状态——
// 先在这个窗口打开侧栏（侧栏不会随页面跳转消失），再把收藏库自己这个标签页导航到原文。
// 想在新标签页里打开原文、让收藏库留着不动？按住 ⌘（Mac）/ Ctrl 再点即可。
async function openItem(event, item) {
  if (event.metaKey || event.ctrlKey) return;   // 修饰键 = 保留浏览器的默认行为
  event.preventDefault();

  const target = safeTarget(item.url);
  if (!target) { showToast(tr("invalidUrlShort")); return; }

  // 记下「正在读这篇」——侧栏据此高亮并滚动定位到它，两个视图保持一致。
  chrome.storage.local.set({ [CURRENT_ITEM_KEY]: item.id }).catch(() => {});

  const windowId = await resolveWindowId();
  const openTab = await globalThis.LaterOnTabs.findOpen(target, { excludeTabId: libraryTabId });
  const destinationWindowId = openTab?.windowId ?? windowId;
  if (!(await openSidePanel(destinationWindowId))) {
    // 侧栏打不开（极少数情况）：至少别让这次点击落空。
    showToast(tr("sidePanelFallback"));
    if (openTab) await globalThis.LaterOnTabs.activate(openTab);
    else await chrome.tabs.create({ url: target, openerTabId: libraryTabId || undefined });
    return;
  }

  // 等侧栏脚本就绪后再跳转，避免侧栏刚打开时读到「正在导航」的空页面；超时也照样跳。
  await waitForSidePanelReady(destinationWindowId);
  if (autoMarkRead && item.status === "unread") await updateItem(item.id, { status: "reading" });
  // 同一网页已经开着时直接回到它；不牺牲当前收藏库标签，也不制造重复页面。
  if (openTab) {
    await globalThis.LaterOnTabs.activate(openTab);
    return;
  }
  if (libraryTabId) await chrome.tabs.update(libraryTabId, { url: target });
  else await chrome.tabs.create({ url: target });
}

// 只放行 http/https，避免收藏里混进 javascript: 之类的地址。
function safeTarget(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? String(url).trim() : "";
  } catch {
    return "";
  }
}

// 认准「收藏库自己在哪个窗口、哪个标签页」。用户可能把收藏库拖到别的窗口，
// 所以每次点击都重新问一次，而不是只信打开页面时缓存的值。
async function resolveWindowId() {
  const self = await chrome.tabs.getCurrent().catch(() => null);
  if (self?.id && self.windowId != null) {
    libraryTabId = self.id;
    libraryWindowId = self.windowId;
    return self.windowId;
  }
  const win = await chrome.windows.getCurrent().catch(() => null);
  if (win?.id != null) { libraryWindowId = win.id; return win.id; }
  return libraryWindowId;
}

// 打开浏览器侧栏。必须在用户点击的手势里调用，所以放在流程最前面。
async function openSidePanel(windowId) {
  if (typeof chrome.sidePanel?.open !== "function") return false;
  if (windowId != null) {
    try { await chrome.sidePanel.open({ windowId }); return true; } catch {}
  }
  // 缓存的窗口 id 过期时（比如刚把收藏库拖到另一个窗口）再刷新一次。
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.windowId != null) { await chrome.sidePanel.open({ windowId: tab.windowId }); return true; }
  } catch {}
  return false;
}

async function waitForSidePanelReady(windowId) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      const response = await chrome.runtime.sendMessage({ type: "PING_SIDEPANEL", windowId });
      if (response?.ready) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return false;
}

async function commitItemMutation(operation, ids, patch, cover = null) {
  try {
    const message = { type: "MUTATE_ITEMS", operation, ids: [...ids], patch };
    if (cover) message.cover = cover;
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.ok || !Array.isArray(response.items)) throw new Error(response?.error || "Item write failed");
    // 回来的是索引（摘要 / 封面在详情表里，后台不回整表）。用内存里现成的补齐，
    // 再叠上这次真改到的那几条——否则刚改完封面会先画回旧图，等 onChanged 才纠正。
    items = ItemStore.hydrate(normalizeItems(response.items), { ...ItemStore.detailsOf(items), ...(response.details || {}) });
    covers = response.covers || {};
    render();
    renderProjects();
    return response;
  } catch {
    showToast(tr("operationFailed"));
    return null;
  }
}

async function updateItem(id, patch, cover = null) {
  return !!(await commitItemMutation("update", [id], patch, cover));
}

// 卡片上点「所属项目」弹出的浮层：锚定在那个 <select> 按钮旁边。
// 复用 picker-ui.js 的 openFolderPicker（和网页收藏时选「收藏到哪个项目」是同一个窗口），
// 只是这里不弹整屏遮罩，而是贴着按钮出现；选中后直接改这篇的 projectId。
function projectPickerFolders() {
  const counts = new Map();
  let unfiled = 0;
  for (const entry of items) {
    // 回收站里的条目不算进项目/等待整理的数量：这里显示的是「搬过去之后有多少篇」，
    // 把已删的算进去会让人以为自己漏看了什么。
    if (entry.deletedAt) continue;
    if (entry.projectId) counts.set(entry.projectId, (counts.get(entry.projectId) || 0) + 1);
    else unfiled += 1;
  }
  // 每行左侧的封面缩略图用 projectCoverFor —— 和侧栏项目行是同一份逻辑，两处永远一致。
  return [
    { id: "", name: tr("inbox"), count: unfiled, cover: projectCoverFor("") },
    ...projects.filter((project) => !project.archived).map((project) => ({ id: project.id, name: project.name, count: counts.get(project.id) || 0, cover: projectCoverFor(project.id) }))
  ];
}

async function createProjectFromPicker(name) {
  const response = await chrome.runtime.sendMessage({ type: "CREATE_PROJECT", name }).catch(() => null);
  return response?.project || null;
}

function openCardProjectPicker(card, item, select) {
  window.openFolderPicker({
    anchor: select,
    theme: settings.theme || "system",
    language: document.documentElement.lang,
    folders: projectPickerFolders(),
    selected: item.projectId || "",
    // 新建项目走后台的 CREATE_PROJECT（和网页浮层同一份逻辑），项目会写进存储、
    // 本页的 storage.onChanged 跟着刷新侧栏——这里不用再手动同步。
    // onCreateProject 按约定返回「项目对象 {id,name}」（不是后台那层 {ok,project} 包装）。
    onCreateProject: createProjectFromPicker,
    onPick: async (projectId, name) => {
      // 选中的项目可能刚新建、select 里还没有这一项：先补上选项再更新，
      // 否则 updateCard 设不上 .value（选项不存在时会悄悄失败，卡片上仍是旧项目）。
      if (![...select.options].some((option) => option.value === projectId)) {
        fillProjectSelect(select, projectId, name);
      }
      if (!await updateItem(item.id, { projectId })) return { ok: false, error: tr("operationFailed") };
      const latest = items.find((entry) => entry.id === item.id);
      clearSearch();
      updateCard(card, latest);
      render();
      showToast(projectId ? tr("movedTo", { name }) : tr("movedToInbox"));
    }
  });
}

// ── 删除时顺带关掉浏览器里还开着的同一网页（设置页可开，默认关）──────
// 分两档（见 tab-navigation.js 的 inspect）：
//   exact —— 网址对得上，确定是同一篇，删了就一起关；
//   fuzzy —— 只是「同一站点 + 同一标题」，可能是另一篇（日报类站点标题天天一样），
//            **列出来给人看，但不关**。
// 以前两档混在一起，于是「删掉选中的 A」会顺手关掉根本不是 A 的标签页，
// 而且确认框里的数字和用户数的对不上——这就是「关闭的标签与所选标签不一致」。
// 整个条目（而不是只拿网址）传进去：网址变了的那些要靠「原标题」才认得出来。
async function inspectOpenTabs(itemsToClose) {
  const empty = { exact: [], fuzzy: [] };
  if (!closeTabsOnDelete || !itemsToClose?.length) return empty;
  const result = await globalThis.LaterOnTabs?.inspect?.(itemsToClose);
  if (!result) return empty;
  return { exact: result.exact || [], fuzzy: result.fuzzy || [] };
}

// 清单里的一行：标题会很长，截断免得把弹窗撑成一整行；域名放右边当第二判据。
// 清单本身由 tab-navigation.js 生成：只有它知道「exact / fuzzy」两档的含义，
// 而全屏收藏库和侧边栏必须用同一套说法，否则同一件事两个界面两种解释。
function tabsNotice(exact, fuzzy, closeFuzzy = false) {
  return globalThis.LaterOnTabs?.noticeGroups?.(exact, fuzzy, { closeFuzzy }) || [];
}

// 删完之后真正动手。只关 exact 那档，并重新查一遍——
// 确认框可能开了十几秒，用户中途自己关掉的标签页不该算进「关掉了 N 个」里。
async function closeOpenTabs(itemsToClose) {
  if (!closeTabsOnDelete || !itemsToClose?.length) return 0;
  const fresh = await globalThis.LaterOnTabs?.inspect?.(itemsToClose);
  return (await globalThis.LaterOnTabs?.closeTabs?.(fresh?.exact || [])) || 0;
}

// ── 单个项目：关掉这个项目里还开着的标签页，但一条收藏都不删 ──────────
// 场景：一个专题读完了，浏览器里还摊着十几篇它的标签页；想一次收干净，
// 又不想把收藏库里整理好的这批条目一起删掉。
function projectScopeItems(projectId) {
  // 回收站里的条目只是还留着 projectId 的历史值，它们不属于任何「还开着的项目」。
  // 点「只关标签页不删收藏」时不能顺手把它们的标签页也关了。
  if (projectId === "unfiled") return items.filter((item) => !item.deletedAt && !item.projectId);
  return items.filter((item) => !item.deletedAt && item.projectId === projectId);
}

async function closeProjectTabs(projectId) {
  // 「全部项目 / 归档」不对应单个项目，按项目名说不清范围，不做（按钮在这两个视图里也收起来了）。
  if (!projectId || projectId === "all" || projectId === "archive") return;
  const project = projects.find((entry) => entry.id === projectId);
  const name = project ? project.name : tr("inbox");
  const scope = projectScopeItems(projectId);
  if (!scope.length) { showToast(tr("closeTabsNoItems", { name })); return; }
  // 先查一遍：一个都没开着就别弹框了，直接说一句。
  // 这里两档都关（用户要的是把这个项目收干净），但照样分档列出来——
  // 「仅标题相同」那一档本来就是猜的，得让人看见自己要不要继续。
  const { exact, fuzzy } = (await globalThis.LaterOnTabs?.inspect?.(scope)) || { exact: [], fuzzy: [] };
  const notice = tabsNotice(exact, fuzzy, true);
  if (!notice.length) { showToast(tr("closeTabsNone", { name })); return; }
  const confirmed = await LaterOnDialog.confirm({
    title: tr("closeTabsTitle", { name, n: exact.length + fuzzy.length }),
    message: tr("closeTabsMessage"),
    notice,
    confirmText: tr("closeTabsConfirm")
  });
  if (!confirmed) return;
  const closed = (await globalThis.LaterOnTabs?.closeMatching?.(scope)) || 0;
  showToast(closed ? tr("closeTabsDone", { n: closed }) : tr("closeTabsNone", { name }));
}

async function deleteItem(id) {
  const target = items.find((entry) => entry.id === id);
  if (!target) return;
  // 回收站里的卡片再点一次删除，意思就是「真的不要了」：走彻底删除那套确认。
  if (target.deletedAt) return purgeItems([id]);
  // 标题可能很长，截断免得把弹窗撑成一整段。
  const raw = (target.title || "").trim() || tr("itemFallback");
  const title = raw.length > 26 ? `${raw.slice(0, 26)}…` : raw;
  // 开了「删除时关掉已开的标签页」就把会关的、不会关的分两档列进确认框：
  // 免得删完才发现顺手关掉了正在看的那一页（或者反过来，以为关了其实没关）。
  const { exact, fuzzy } = await inspectOpenTabs([target]);
  const notice = tabsNotice(exact, fuzzy);
  const confirmed = await LaterOnDialog.confirm({
    tone: "danger",
    title: tr("deleteItemTitle", { title }),
    // 现在不是真删：先进回收站。语气从「无法恢复」换成「还能捞回来」。
    message: tr("deleteMovesToTrash"),
    notice: notice.length ? notice : undefined,
    confirmText: tr("delete")
  });
  if (!confirmed) return;
  const result = await commitItemMutation("delete", [id]);
  if (!result) return;
  const closed = await closeOpenTabs([target]);
  // 撤销走的是同一条恢复路径：不新建、原位置原封面回来。
  showToast(
    closed ? tr("itemTrashedAndClosed", { n: closed }) : tr("itemMovedToTrash"),
    6000,
    "",
    { label: tr("undo"), onClick: () => restoreItems([id]) }
  );
}

// 从回收站捞回来。批量与单条共用。
async function restoreItems(ids) {
  const list = [...ids];
  if (!list.length) return null;
  const result = await commitItemMutation("restore", list);
  if (!result) return null;
  showToast(tr("restoredN", { n: result.affected }));
  return result;
}

// 彻底删除：这一步才会真的抹掉数据，同步层随之写墓碑，其他设备的回收站里也会消失。
// 所以必须单独确认一次，不能复用「删除」那个已经变温和的确认框。
async function purgeItems(ids) {
  const list = [...ids];
  if (!list.length) return null;
  const confirmed = await LaterOnDialog.confirm({
    tone: "danger",
    title: tr("purgeConfirmTitle", { n: list.length }),
    message: tr("purgeCannotUndo"),
    confirmText: tr("purge")
  });
  if (!confirmed) return null;
  const result = await commitItemMutation("purge", list);
  if (!result) return null;
  showToast(tr("trashPurged", { n: result.affected }));
  return result;
}

async function emptyTrash() {
  const list = items.filter((item) => item.deletedAt).map((item) => item.id);
  if (!list.length) { showToast(tr("trashEmptyTitle")); return; }
  const confirmed = await LaterOnDialog.confirm({
    tone: "danger",
    title: tr("emptyTrashConfirmTitle"),
    message: tr("emptyTrashConfirmMsg", { n: list.length }),
    confirmText: tr("emptyTrashConfirmButton")
  });
  if (!confirmed) return;
  const result = await commitItemMutation("purge", list);
  if (!result) return;
  showToast(tr("trashEmptied", { n: result.affected }));
}

// ── 批量操作 ─────────────────────────────────────────────
function clearSelection() {
  selectedIds.clear();
  // 选择是一次性会话状态，不能只清 Set：卡片 DOM 是复用的，
  // 留下 .selected / checked 就会变成“看起来选中，实际没选中”的幽灵勾选。
  grid.querySelectorAll(".card.selected").forEach((card) => card.classList.remove("selected"));
  grid.querySelectorAll(".select-check:checked").forEach((check) => { check.checked = false; });
}

function setSelectMode(on) {
  const next = Boolean(on);
  // 每次新进入多选都从空状态开始；任何退出路径都同时清理
  // 内部数据和可视状态，包括“完成”、点页面空白处和批量操作完成。
  if (!next || !selectMode) clearSelection();
  selectMode = next;
  grid.classList.toggle("selecting", next);
  document.querySelector("#selectMode")?.classList.toggle("active", next);
  // 多选时才露出的「退出多选」。以前靠「点页面空白处」退出——那条规则取消掉了：
  // 挑卡片本来就要点来点去（滚动、看正文、改筛选），一次误触就把辛苦选的一批清空，
  // 而且没有任何反馈。退出这件事该由一个明确的按钮承担。
  const exitBtn = document.querySelector("#exitSelectMode");
  if (exitBtn) exitBtn.hidden = !next;
  const bar = document.querySelector("#bulkBar");
  if (bar) bar.classList.toggle("is-open", next);
  updateSelectionUI();
}

function toggleSelect(id, card, force) {
  const willSelect = force !== undefined ? force : !selectedIds.has(id);
  if (willSelect) selectedIds.add(id); else selectedIds.delete(id);
  card.classList.toggle("selected", willSelect);
  const check = card.querySelector(".select-check");
  if (check) check.checked = willSelect;
  updateSelectionUI();
}

function updateSelectionUI() {
  const count = selectedIds.size;
  const countEl = document.querySelector("#bulkCount");
  if (countEl) countEl.textContent = tr("selectCount", { count });
  const allBtn = document.querySelector("#bulkSelectAll");
  // 分母是「这次筛选出来的全部条目」，不是 DOM 里的卡片数：
  // 分页之后卡片只有一页，拿它当分母会让「全选」永远变不成「取消全选」。
  if (allBtn) allBtn.textContent = count > 0 && count >= visibleItems.length ? tr("deselectAll") : tr("selectAll");
}

// 批量条上的动作按视图分两组：普通视图（标已读 / 移动 / 删除）和回收站（恢复 / 彻底删除）。
// 视觉上靠 hidden 切换，但 hidden 曾经被 `.bulk-actions button{display:inline-flex}` 压掉，
// 两组按钮会同时露出来——「彻底删除」落在普通视图里就是一次不可撤销的真删除。
// 所以每个入口再按视图守一道，不只依赖样式。
const inTrashView = () => activeProject === "trash";

async function bulkUpdate(patch) {
  if (!selectedIds.size || inTrashView()) return;
  if (await commitItemMutation("update", new Set(selectedIds), patch)) finishBulk();
}

async function bulkMove(projectId) {
  if (!selectedIds.size || inTrashView()) return;
  const result = await commitItemMutation("update", new Set(selectedIds), { projectId });
  if (result) finishBulk();
  return result;
}

function openBulkProjectPicker() {
  if (!selectedIds.size || inTrashView() || typeof window.openFolderPicker !== "function") return;
  const anchor = document.querySelector("#bulkProject");
  if (!anchor) return;
  const count = selectedIds.size;
  const selectedProjects = new Set(
    items.filter((item) => selectedIds.has(item.id)).map((item) => item.projectId || "")
  );
  window.openFolderPicker({
    anchor,
    theme: settings.theme || "system",
    language: document.documentElement.lang,
    folders: projectPickerFolders(),
    selected: selectedProjects.size === 1 ? [...selectedProjects][0] : "",
    titleText: tr("bulkMoveTitle", { n: count }),
    onCreateProject: createProjectFromPicker,
    onPick: async (projectId, name) => {
      const result = await bulkMove(projectId || null);
      // 失败必须显式回 ok:false：没有返回值会被浮层当成「成功」，一并关掉，
      // 已经选好的目标项目和这一次点击就都白做了。
      if (!result) return { ok: false, error: tr("operationFailed") };
      showToast(tr("bulkMoved", { n: result.affected, name: name || tr("inbox") }));
    }
  });
}

async function bulkDelete() {
  if (!selectedIds.size || inTrashView()) return;
  // 固定确认框所对应的网页，确认期间的选择变化不能改写删除目标。
  const ids = new Set(selectedIds);
  const count = ids.size;
  // 要关的标签页同样按这一刻的选中集合算，之后 items 会随删除被替换掉。
  const targets = items.filter((item) => ids.has(item.id));
  const { exact, fuzzy } = await inspectOpenTabs(targets);
  const notice = tabsNotice(exact, fuzzy);
  const confirmed = await LaterOnDialog.confirm({
    tone: "danger",
    title: tr("bulkDeleteTitle", { n: count }),
    message: tr("deleteMovesToTrash"),
    notice: notice.length ? notice : undefined,
    confirmText: tr("bulkDeleteButton", { n: count })
  });
  if (!confirmed) return;
  const result = await commitItemMutation("delete", ids);
  if (!result) return;
  finishBulk();
  // 提示语只在这批收藏真的牵动了浏览器标签时才多说一句，否则维持原来那句。
  const closed = await closeOpenTabs(targets);
  showToast(
    closed ? tr("bulkTrashedAndClosed", { n: result.affected, closed }) : tr("bulkMovedToTrash", { n: result.affected }),
    6000,
    "",
    { label: tr("undo"), onClick: () => restoreItems([...ids]) }
  );
}

async function bulkRestore() {
  if (!selectedIds.size || !inTrashView()) return;
  const result = await restoreItems([...selectedIds]);
  if (!result) return;
  finishBulk();
}

async function bulkPurge() {
  // 只有回收站里才允许真删。普通视图里这个按钮本不该出现（样式已修），
  // 这里再守一道：万一样式再被覆盖，也不会变成「点一下永久删除」。
  if (!selectedIds.size || !inTrashView()) return;
  const result = await purgeItems([...selectedIds]);
  if (!result) return;
  finishBulk();
}

function selectedItemsInViewOrder() {
  // 按列表顺序给选中的条目排序（不是按点击先后）。分页之后不能读 DOM：
  // 还没铺出来的条目也会被选中（「全选」就是这么选的），它们同样要参与这次操作。
  return visibleItems.filter((item) => selectedIds.has(item.id));
}

async function bulkOpenInNewWindow() {
  if (!selectedIds.size || inTrashView()) return;
  const selected = selectedItemsInViewOrder();
  const targets = selected.map((item) => safeTarget(item.url)).filter(Boolean);
  if (!targets.length) { showToast(tr("noValidPages")); return; }

  showToast(tr("openingNewWindow", { n: targets.length }));
  try {
    const created = await chrome.windows.create({ url: targets, focused: true, type: "normal" });
    if (created?.id == null) throw new Error("No window was created");
    finishBulk();
    showToast(tr("openedNewWindow", { n: targets.length }));
  } catch {
    showToast(tr("newWindowOpenFailed"));
  }
}

function finishBulk() {
  setSelectMode(false);
}

document.querySelector("#selectMode")?.addEventListener("click", () => setSelectMode(!selectMode));
document.querySelector("#exitSelectMode")?.addEventListener("click", () => setSelectMode(false));
// 关掉这个项目里已打开的标签页（收藏保留）。范围取当前所在项目，点了才现查现关。
document.querySelector("#closeProjectTabs")?.addEventListener("click", () => closeProjectTabs(activeProject));
document.querySelector("#bulkSelectAll")?.addEventListener("click", () => {
  // 全选覆盖「这次筛选出来的全部条目」，包括还没铺出来的那几页——
  // 用户按下的是「全选」，不是「选这一页」。没铺出来的条目只记 id，
  // 等它们被翻出来时 createCard() 会照着 selectedIds 补上勾选状态。
  const allSelected = visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.id));
  for (const item of visibleItems) {
    const card = cardMap.get(item.id);
    if (card) toggleSelect(item.id, card, !allSelected);
    else if (allSelected) selectedIds.delete(item.id);
    else selectedIds.add(item.id);
  }
  updateSelectionUI();
});
document.querySelector("#bulkRead")?.addEventListener("click", () => bulkUpdate({ status: "done" }));
document.querySelector("#bulkUnread")?.addEventListener("click", () => bulkUpdate({ status: "unread" }));
document.querySelector("#bulkOpenWindow")?.addEventListener("click", bulkOpenInNewWindow);
document.querySelector("#bulkProject")?.addEventListener("click", openBulkProjectPicker);
document.querySelector("#bulkDelete")?.addEventListener("click", bulkDelete);
document.querySelector("#bulkRestore")?.addEventListener("click", bulkRestore);
document.querySelector("#bulkPurge")?.addEventListener("click", bulkPurge);
document.querySelector("#emptyTrash")?.addEventListener("click", emptyTrash);
document.querySelector("#bulkDone")?.addEventListener("click", () => setSelectMode(false));

// 30 天以前的时间用 Intl 格式化。每张卡都 new 一次 Intl.DateTimeFormat 很贵
// （700 张卡约 30ms，纯浪费），按语言缓存一个实例复用。
const dateTimeFormatters = new Map();
function shortDateFormatter(lang) {
  let fmt = dateTimeFormatters.get(lang);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" });
    dateTimeFormatters.set(lang, fmt);
  }
  return fmt;
}
function formatTime(timestamp) {
  const diff = Date.now() - timestamp;
  const day = 86400000;
  if (diff < 60000) return tr("justNow");
  if (diff < 3600000) return tr("minutesAgo", { n: Math.floor(diff / 60000) });
  if (diff < day) return tr("hoursAgo", { n: Math.floor(diff / 3600000) });
  if (diff < day * 30) return tr("daysAgo", { n: Math.floor(diff / day) });
  return shortDateFormatter(document.documentElement.lang === "en" ? "en" : "zh-CN").format(timestamp);
}

let toastTimer = null;
let toastGeneration = 0;
// action = { label, onClick }：给删除后的「撤销」用。用 DOM 建按钮而不是拼字符串——
// 提示里可能带用户自己的网页标题，拼 HTML 等于给标题里的尖括号开门。
function showToast(message, duration = 1800, variant = "", action = null) {
  const generation = ++toastGeneration;
  toast.classList.toggle("pill-toast", variant === "pill");
  toast.textContent = message;
  toast.classList.toggle("has-action", !!action);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toast-action";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      // 先收起来：连点两次时第二次不该再跑一遍恢复。
      toast.classList.remove("show");
      action.onClick();
    });
    toast.append(button);
    // 有按钮就得留出点按的时间，默认那 1.8 秒来不及。
    duration = Math.max(duration, 6000);
  }
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (generation !== toastGeneration) return;
    toast.classList.remove("show");
    // 等退出动画播完再卸掉药丸变体，避免元素在淡出途中突然跳回右下角。
    setTimeout(() => {
      if (generation === toastGeneration) toast.classList.remove("pill-toast");
    }, 260);
  }, duration);
}
