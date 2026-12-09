importScripts("item-store.js", "url-utils.js", "backup-import.js", "reading-position-background.js", "webdav-sync-core.js", "webdav-directory.js", "webdav-sync.js", "update-check.js", "migration-plan.js");
const normalizeUrl = LaterOnUrl.normalize;
// url-utils.js 和 background.js 一起打包，这三个函数一定在。这里给出一份保底，
// 是为了让「只注入了 normalize 的测试桩」退化成「只按网址去重」（与旧行为一致），
// 而不是把收藏流程整个打断。
const siteKey = LaterOnUrl.siteKey || (() => "");
const titleKey = LaterOnUrl.titleKey || ((value) => String(value || ""));
const pathsAlike = LaterOnUrl.pathsAlike || (() => false);

// 收藏条目拆成「索引（laterOnItems）」与「详情（laterOnItemDetails）」两处存：
// 索引只留轻量字段，摘要与封面进另一张表。标已读只写索引，改摘要写详情表。
// 来龙去脉见 item-store.js 开头。
// 兜底那半边是给「只加载了 background.js 的测试桩」用的：缺模块时退化成不拆分
// （索引里照旧带着摘要封面），而不是把收藏流程整个打断。
const ItemStore = globalThis.LaterOnItemStore || {
  INDEX_KEY: "laterOnItems",
  DETAILS_KEY: "laterOnItemDetails",
  DETAIL_FIELDS: [],
  splitItem(item) { return { index: item, detail: null }; },
  indexOf(items) { return items; },
  detailsOf() { return {}; },
  hydrateItem(item) { return item; },
  hydrate(index) { return Array.isArray(index) ? index : []; },
  writePatch(items) { return { laterOnItems: items }; },
  async load(local) {
    const stored = await local.get("laterOnItems");
    const index = Array.isArray(stored?.laterOnItems) ? stored.laterOnItems : [];
    return { index, details: {}, items: index };
  }
};

const STORAGE_KEY = "laterOnItems";
const PROJECTS_KEY = "laterOnProjects";
const SETTINGS_KEY = "laterOnSettings";
const CURRENT_ITEM_KEY = "laterOnCurrentItem";
// 后台保存只串行化读改写这一小段；网页抓取和提示不占用队列。
// 每次提交都读取最新列表，避免批量抓取期间的单篇保存被旧快照覆盖。
let itemWriteQueue = Promise.resolve();
function queueItemWrite(task) {
  const pending = itemWriteQueue.then(task);
  itemWriteQueue = pending.catch(() => {});
  return pending;
}
// 网页修改与删除共用添加/自动清理的队列，始终从最新存储按 id 修改。
//
// 删除是「软删除」：条目留在索引里，只打一个 deletedAt 标记，回收站据此列出来。
// 为什么不再直接抹掉——同步层是按「记录还在不在」判断删除的，真删之后另一端只能
// 看到一条墓碑，本地也同样没得恢复；而误删一条收藏是没法从别处找回来的。
// 真正抹数据的是 purge（彻底删除 / 清空回收站），那时才清封面、顺序与详情。
// 软删除期间封面与顺序都留着，恢复后能原位还原；同步时条目带着 deletedAt 一起走，
// 其他设备也把它当已删（同样能从各自的回收站里恢复）。
async function mutateItems({ operation, ids, patch = {}, cover = null }) {
  if (!["delete", "restore", "purge", "update"].includes(operation) || !Array.isArray(ids) || ids.some(id => typeof id !== "string")) {
    throw new Error("Invalid item mutation");
  }
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, COVERS_KEY, ORDER_KEY, CURRENT_ITEM_KEY]);
    const original = stored[STORAGE_KEY] || [];
    const targets = new Set(ids);
    // patch 里可能带摘要 / 封面（用户改过）。这两个字段不在索引里，得单独写详情键，
    // 否则会出现「索引里改了、详情里还是旧的」——读的时候详情优先，改动就看不见了。
    const detailPatch = {};
    for (const field of ItemStore.DETAIL_FIELDS) {
      if (field in patch) detailPatch[field] = patch[field];
    }
    const touchesDetail = Object.keys(detailPatch).length > 0;
    let affected = 0;
    // 老数据的索引条目里还带着摘要 / 封面。这一条只要被改动，就顺手把这两个字段从索引里
    // 剥掉（值在下面统一搬进详情表），别让「改过的那条」继续带着大字段躺在索引里。
    let strippedLegacy = false;
    const trashedAt = Date.now();
    const nextItems = operation === "purge"
      ? original.filter(item => { if (!targets.has(item.id)) return true; affected++; return false; })
      : operation === "delete" || operation === "restore"
        ? original.map(item => {
          if (!targets.has(item.id)) return item;
          // 幂等：重复删除不刷新时间，重复恢复不动已恢复的条目。
          // 否则「再点一次删除」会把回收站里的先后顺序全打乱。
          if (operation === "delete" ? item.deletedAt : !item.deletedAt) return item;
          affected++;
          const next = { ...item };
          if (operation === "delete") next.deletedAt = trashedAt;
          else delete next.deletedAt;
          return next;
        })
        : original.map(item => {
          if (!targets.has(item.id)) return item;
          affected++;
          const next = { ...patch };
          delete next.id;
          // 回收站标记不属于 patch 能改的范围：改条目的其它字段时不能顺手把它捞出来。
          delete next.deletedAt;
          // 详情字段走单独那个键，别落到索引里。
          for (const field of ItemStore.DETAIL_FIELDS) delete next[field];
          if (next.status) {
            next.read = next.status === "done";
            next.doneAt = next.status === "done"
              ? (item.status === "done" && Number(item.doneAt) ? item.doneAt : Date.now())
              : null;
          }
          const split = ItemStore.splitItem({ ...item, ...next });
          if (split.detail) strippedLegacy = true;
          return split.index;
        });
    const nextCovers = { ...(stored[COVERS_KEY] || {}) };
    const write = { [STORAGE_KEY]: nextItems };
    // 回给调用方的「这次真改到的详情」。索引里已经不带你刚改的摘要 / 封面了，
    // 只回索引会让页面在等 onChanged 的那几十毫秒里画回旧封面；回整张详情表又要把
    // 十几万字节搬进消息里。所以只挑改动过的那几条带回去，页面拿内存里现成的补齐。
    const changedDetails = {};
    if (operation === "update" && (touchesDetail || strippedLegacy) && affected) {
      // 详情表是整表一个键：读现有的，改这几条，再整表写回（别的条目原样带着）。
      const current = (await chrome.storage.local.get(ItemStore.DETAILS_KEY))[ItemStore.DETAILS_KEY] || {};
      const nextDetails = { ...current };
      for (const id of targets) {
        // 老数据可能把摘要存在索引条目里，先当底稿，再用详情表与这次的 patch 覆盖。
        const legacy = ItemStore.splitItem(original.find((item) => item.id === id)).detail || {};
        nextDetails[id] = { ...legacy, ...(current[id] || {}), ...detailPatch };
        changedDetails[id] = nextDetails[id];
      }
      write[ItemStore.DETAILS_KEY] = nextDetails;
    }
    if (operation === "purge") {
      // 只有彻底删除才动封面、顺序与详情：软删除期间它们都得留着，
      // 否则撤销 / 恢复回来是一张没有封面、排到末尾的空卡片。
      for (const id of targets) delete nextCovers[id];
      write[COVERS_KEY] = nextCovers;
      write[ORDER_KEY] = Object.fromEntries(Object.entries(stored[ORDER_KEY] || {}).map(
        ([scope, list]) => [scope, Array.isArray(list) ? list.filter(id => !targets.has(id)) : list]
      ));
      if (targets.has(stored[CURRENT_ITEM_KEY])) write[CURRENT_ITEM_KEY] = null;
      // 条目没了，详情表里那一份也一并去掉（同一次 set，不会出现中间态）。
      if (affected) {
        const current = (await chrome.storage.local.get(ItemStore.DETAILS_KEY))[ItemStore.DETAILS_KEY] || {};
        let changed = false;
        const nextDetails = {};
        for (const [id, detail] of Object.entries(current)) {
          if (targets.has(id)) changed = true;
          else nextDetails[id] = detail;
        }
        if (changed) write[ItemStore.DETAILS_KEY] = nextDetails;
      }
    } else if (operation === "delete") {
      // 软删除：进回收站就不再是「继续阅读」的目标，其余一概不动。
      if (targets.has(stored[CURRENT_ITEM_KEY])) write[CURRENT_ITEM_KEY] = null;
    } else if (operation === "restore" && affected) {
      // 回收期间它所属的项目可能已经被删了。恢复回来不能挂在一个不存在的项目上，
      // 否则这篇在任何视图里都找不到（只能靠搜索翻出来），和「恢复」的本意相反。
      const known = new Set(((await chrome.storage.local.get(PROJECTS_KEY))[PROJECTS_KEY] || []).map(project => project.id));
      for (let index = 0; index < nextItems.length; index += 1) {
        const item = nextItems[index];
        if (!targets.has(item.id) || !item.projectId || known.has(item.projectId)) continue;
        nextItems[index] = { ...item, projectId: null };
      }
    } else if (operation === "update" && cover && typeof cover.id === "string" && targets.has(cover.id)) {
      // 换封面：本体（base64）在 covers 里，条目上只留 local://<id> 指针。两者必须
      // 一次写完——分两次写时第二次失败，会留下「图在 covers 里、条目还指着旧值」的
      // 孤儿大图，或者反过来的破图，而且没有任何清理入口。
      const dataUrl = typeof cover.dataUrl === "string" ? cover.dataUrl : "";
      if (dataUrl) nextCovers[cover.id] = dataUrl;
      else delete nextCovers[cover.id];
      write[COVERS_KEY] = nextCovers;
    }
    // 一次提交网页、详情、封面、顺序及当前阅读标记；失败时不返回成功结果。
    await chrome.storage.local.set(write);
    return { ok: true, items: nextItems, details: changedDetails, covers: nextCovers, affected };
  });
}

async function usesEnglish() {
  try { return (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY]?.language === "en"; }
  catch { return false; }
}
// 收藏卡片的自定义顺序（全屏 / 侧栏共用）：清掉收藏时也要把顺序里的 id 一并去掉。
const ORDER_KEY = "laterOnOrder";
// 用户自己上传的封面（体积大）：单独一个键存放 { 收藏 id: dataURL }，
// 收藏条目里只记 local://<id> 指针；清除过期收藏时要把对应封面也删掉。
const COVERS_KEY = "laterOnCovers";
// 「一键收藏」待处理的那一批标签页：临时存在 session 里（关掉浏览器就没了，不占磁盘）。
// 每个浏览器窗口各占一个槽（见 pendingKeyFor）：两个窗口同时开着「选项目」浮层时互不覆盖。
// 旧版只有一个 PENDING_KEY 单键，保留它仅作兼容读取——扩展重新加载时旧浮层可能还留在网页里。
const PENDING_KEY = "laterOnPendingBatch";
const PENDING_PREFIX = "laterOnPendingBatch:";
const PENDING_TTL_MS = 10 * 60 * 1000;
// 自检「最近一次执行进度」的阶段标记：存稳定键（stage.*），显示侧再按语言翻译。
// 直接存中文的话，en 用户在设置页看到的就是中文原文。终端态（DONE/FAILED）
// 被测试与取证脚本当作「这一批跑完了」的信号，改值要同步三处等待逻辑。
const STAGE = {
  WAITING_PICKER: "stage.waitingPicker",
  START: "stage.start",
  READ_TABS: "stage.readTabs",
  NOTHING_TODO: "stage.nothingTodo",
  START_SAVE: "stage.startSave",
  FAILED: "stage.failed",
  PICKER_NOT_OPEN: "stage.pickerNotOpen",
  SAVING: "stage.saving",
  DONE: "stage.done",
  CANCELLED: "stage.cancelled"
};

// 窗口 id 拿不到时（极少数内部调用）统一落到一个兜底槽，仍然不会盖掉别人的批次。
function pendingKeyFor(windowId) {
  return `${PENDING_PREFIX}${Number.isInteger(windowId) ? windowId : "unknown"}`;
}
// 每一批标签页的身份牌。只要求「同一次会话里不重复」，不要求全局唯一：
// 时间戳 + 随机尾在同一个窗口的几次触发之间足够区分（不用 crypto.randomUUID，
// 单测的沙箱里不一定有它，而这里也不涉及安全）。
function newBatchToken() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
// 上次用过的项目：下次弹窗时默认选中它。
const LAST_PROJECT_KEY = "laterOnLastProjectId";

// translation.css 只需给每个标签页注入一次，避免反复收藏时堆叠重复样式表。
const injectedCssTabs = new Set();
async function ensureTranslationCss(tabId) {
  if (!tabId || injectedCssTabs.has(tabId)) return;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["translation.css"] });
    injectedCssTabs.add(tabId);
  } catch {
    // 页面受保护或已关闭，忽略即可。
  }
}

// 页面跳转后注入的样式会失效、标签关闭后记录也没意义，这里及时清掉标记，
// 保证下次提示时样式能重新注入（否则药丸会变成没有样式的裸文本）。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" || typeof changeInfo.url === "string") injectedCssTabs.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => injectedCssTabs.delete(tabId));

// ── 工具栏图标反馈 ──────────────────────────────────────────
// 品牌图标保持干净，不再常驻显示“当前网页已收藏”的 ✓；只有用户主动收藏时的
// 进度或错误会短暂出现，结束后恢复无角标的默认状态。
let actionFeedbackTimer = null;
let actionFeedbackUntil = 0;
// 有新版时角标常驻一个「↑」。收藏反馈（+3 / ✓ / !）照旧短暂盖上去，结束后回落到它——
// 所以「恢复默认外观」必须回落到这个基准态，而不是无条件清空角标。
let pendingUpdate = null;

async function applyBaseBadge() {
  if (Date.now() < actionFeedbackUntil) return;
  const en = await usesEnglish();
  const baseTitle = pendingUpdate
    ? (en ? `LaterOn — version ${pendingUpdate.version} is available` : `LaterOn — 有新版本 ${pendingUpdate.version}`)
    : (en ? "Open the LaterOn side panel" : "打开 LaterOn 侧栏");
  await chrome.action?.setBadgeText?.({ text: pendingUpdate ? "↑" : "" });
  if (pendingUpdate) await chrome.action?.setBadgeBackgroundColor?.({ color: "#e8590c" });
  await chrome.action?.setTitle?.({ title: baseTitle });
}

async function resetActionAppearance() {
  if (Date.now() < actionFeedbackUntil) return;
  await applyBaseBadge();
}

async function showActionFeedback(text, color, duration) {
  actionFeedbackUntil = Date.now() + duration;
  clearTimeout(actionFeedbackTimer);
  await chrome.action?.setBadgeText?.({ text });
  await chrome.action?.setBadgeBackgroundColor?.({ color });
  actionFeedbackTimer = setTimeout(() => {
    actionFeedbackUntil = 0;
    resetActionAppearance().catch(() => {});
  }, duration);
}

resetActionAppearance().catch(() => {});

// ── 添加进度：页面里的进度条 + 图标上的绿点 ──────────────────
// 添加一篇要抓标题 / 摘要 / 封面，最长等 3 秒；「一键收藏所有标签页」十几篇就是几十秒。
// 这段时间原来只有网页右上角的药丸在说话，收藏库和侧栏里毫无动静——
// 用户很容易以为没点上、再按一次，结果收到「已经添加过了」。
// 这里把进度广播给所有扩展页面（收藏库画顶部进度条、侧栏画一行状态），
// 工作期间再把工具栏图标右下角点上一颗绿点：切到别的标签页也看得出「它还在跑」。
//
// 页面只认 id 最大的那一次：两次收藏前后脚结束时，旧的那次收尾不会把新的进度条关掉。
// 起点必须是「时间戳量级」，不能是 0：service worker 随时会被浏览器回收，
// 重启后计数器若从 1 重新数，而页面还记着上一次的 3，新的这一批就会被当成
// 「迟到的旧批次」整批丢掉——进度条不出现，收尾的结果 toast 也不弹。
let saveProgressSeq = Date.now();
let saveProgressState = null;

function broadcastSaveProgress(progress) {
  try {
    const sent = chrome.runtime.sendMessage({ type: "SAVE_PROGRESS", progress });
    // 没有页面在听时这里会 reject（"Receiving end does not exist"）。
    // 进度是锦上添花，绝不能因为没人听就影响收藏本身。
    if (sent && typeof sent.catch === "function") sent.catch(() => {});
  } catch {
    // 测试环境里可能根本没有 sendMessage，同样忽略。
  }
}

async function beginSaveProgress(total, label = "") {
  const runId = ++saveProgressSeq;
  saveProgressState = {
    id: runId,
    total: Math.max(1, Number(total) || 1),
    done: 0,
    label: String(label || ""),
    phase: "extract",     // extract（读网页）→ save（写库）→ done（收尾）
    startedAt: Date.now()
  };
  broadcastSaveProgress(saveProgressState);
  // 不 await：画图标要几十毫秒，别拖慢真正要干的事；
  // setWorkingIcon 内部有串行队列，先后顺序仍然是对的。
  void setWorkingIcon(true);
  return runId;
}

function updateSaveProgress(runId, patch = {}) {
  if (!saveProgressState || saveProgressState.id !== runId) return;
  saveProgressState = { ...saveProgressState, ...patch };
  broadcastSaveProgress(saveProgressState);
}

async function finishSaveProgress(runId, result = null) {
  if (!saveProgressState || saveProgressState.id !== runId) return;
  const finished = { ...saveProgressState, phase: "done", done: saveProgressState.total, result };
  saveProgressState = null;
  broadcastSaveProgress(finished);
  await setWorkingIcon(false);
}

// 合成「右下角带绿点」的图标：运行时现画，不新增图片文件。
// 思路就是把 icon32.png 画到离屏画布上，再在右下角盖一个白边绿点——
// 白边是必要的：图标本身深浅不定，纯绿点压在深色图标上会糊成一团。
const WORKING_DOT_COLOR = "#2f9e44";
const DEFAULT_ACTION_ICON = { 16: "icon16.png", 32: "icon32.png", 48: "icon48.png", 128: "icon128.png" };
let workingIconData = null;
let workingIconBuilt = false;
let workingIconShown = false;

async function buildWorkingIcon() {
  const size = 32;
  const response = await fetch(chrome.runtime.getURL("icon32.png"));
  const bitmap = await createImageBitmap(await response.blob());
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, size, size);

  const radius = 8.5;
  const cx = size - radius - 0.5;
  const cy = size - radius - 0.5;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, radius - 2.6, 0, Math.PI * 2);
  ctx.fillStyle = WORKING_DOT_COLOR;
  ctx.fill();

  return ctx.getImageData(0, 0, size, size);
}

async function applyWorkingIcon(on) {
  if (on === workingIconShown) return;
  try {
    if (!on) {
      // 恢复 manifest.default_icon 那一套原图。
      await chrome.action.setIcon({ path: DEFAULT_ACTION_ICON });
      workingIconShown = false;
      return;
    }
    if (!workingIconBuilt) {
      workingIconBuilt = true;
      workingIconData = await buildWorkingIcon().catch(() => null);
    }
    // 画不出来（取不到图 / 没有 OffscreenCanvas）就算了：角标那套提示还在。
    if (!workingIconData) return;
    await chrome.action.setIcon({ imageData: workingIconData });
    workingIconShown = true;
  } catch {
    // setIcon 失败不影响收藏本身。
  }
}

// 串行队列：begin 里是 void 调用，finish 里要 await。
// 如果两次调用并行跑，收尾可能先落地、绿点再被画上去，图标就一直绿着了。
let workingIconChain = Promise.resolve();
function setWorkingIcon(on) {
  workingIconChain = workingIconChain.then(() => applyWorkingIcon(on)).catch(() => {});
  return workingIconChain;
}

// ── 检查更新：只问「最新版本号」，不问别的 ───────────────────
// 为什么不自己下载新版：扩展对自己所在的目录没有任何写权限，装不上；最后那一步
// 「替换文件 + 重新加载」永远得由人来做。所以这里只做到「告诉你有新版 + 把页面打开」。
// 两个来源见 update-check.js：GitHub API 信息全但按 IP 限流，version.json 是静态文件兜底。
let updateStateCache = null;

async function readUpdateState() {
  if (updateStateCache) return updateStateCache;
  const stored = (await chrome.storage.local.get(UPDATE_KEY))[UPDATE_KEY];
  updateStateCache = {
    checkedAt: Number(stored?.checkedAt) || 0,
    latest: stored?.latest || null,
    ignored: Array.isArray(stored?.ignored) ? stored.ignored.slice(-20) : [],
    error: typeof stored?.error === "string" ? stored.error : ""
  };
  return updateStateCache;
}

// 没有任何扩展页面打开时 sendMessage 会 reject（"Receiving end does not exist"），
// 那是常态不是错误。
function broadcastToPages(message) {
  try {
    const sent = chrome.runtime.sendMessage(message);
    if (sent && typeof sent.catch === "function") sent.catch(() => {});
  } catch { /* 同上 */ }
}

async function publicUpdateState() {
  const state = await readUpdateState();
  const current = chrome.runtime.getManifest().version;
  const decision = globalThis.LaterOnUpdate.evaluate(state.latest, current, state.ignored);
  return {
    current,
    checkedAt: state.checkedAt,
    error: state.error,
    latest: decision.latest || null,
    available: decision.available,
    reason: decision.reason
  };
}

async function saveUpdateState(next) {
  updateStateCache = next;
  await chrome.storage.local.set({ [UPDATE_KEY]: next });
  await refreshUpdateBadge();
  broadcastToPages({ type: "UPDATE_STATE", state: await publicUpdateState() });
}

async function refreshUpdateBadge() {
  const state = await readUpdateState();
  const decision = globalThis.LaterOnUpdate.evaluate(state.latest, chrome.runtime.getManifest().version, state.ignored);
  pendingUpdate = decision.available ? decision.latest : null;
  await applyBaseBadge();
}

// 依次试每个来源，第一个成功就停。全部失败返回 null —— 调用方据此显示「检查失败」，
// 不抛错、不弹窗：家里人装的机器不该因为网络问题天天报红。
async function fetchLatestRelease() {
  for (const source of globalThis.LaterOnUpdate.sources()) {
    let timer = null;
    try {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT);
      const response = await fetch(source.url, {
        signal: controller.signal,
        cache: "no-store",
        // 公开数据，不带凭据：万一地址被改坏，也不至于把谁的登录态发出去。
        credentials: "omit",
        headers: source.headers
      });
      if (!response.ok) continue;
      const latest = source.parse(await response.text());
      if (latest) return latest;
    } catch {
      // 超时 / 断网 / JSON 坏掉：换下一个来源。
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function checkForUpdate({ force = false } = {}) {
  const state = await readUpdateState();
  if (!force) {
    const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
    if (settings.autoCheckUpdate === false) return { skipped: "disabled" };
    // service worker 每次被唤醒都会走到这里，靠这条挡住重复请求。
    if (state.checkedAt && Date.now() - state.checkedAt < UPDATE_INTERVAL) return { skipped: "recent" };
  }
  const latest = await fetchLatestRelease();
  // 等网络这段时间里，用户可能点了「忽略此版本」。readUpdateState 拿到的是
  // 已替换过的新缓存；不重新读一次，下面的展开会用旧 state 把 ignored 覆盖掉，
  // 那个版本下次还会弹出来。
  const fresh = await readUpdateState();
  await saveUpdateState({
    ...state,
    ignored: fresh.ignored,
    checkedAt: Date.now(),
    error: latest ? "" : "unreachable",
    // 没查到就保留上一次的结果：断网时不该把「有新版本」这个已经知道的事实抹掉。
    latest: latest || state.latest
  });
  return { ok: !!latest, latest };
}

async function ignoreUpdate(version) {
  const target = String(version || "").trim();
  if (!target) return;
  const state = await readUpdateState();
  const ignored = [...state.ignored.filter((entry) => entry !== target), target].slice(-20);
  await saveUpdateState({ ...state, ignored });
}

// ── 数据格式迁移：先探测，再问 ───────────────────────────────
// 只读探测：现在这一份数据里到底有没有「老形状」的字段。没有任何东西要迁的话，
// 直接把 schema 版本标上去 —— 新装的机器、早就迁完的机器都不会看到提示。
async function probeDataMigrations() {
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  const items = Array.isArray(stored) ? stored : [];
  return {
    "legacy-content": items.some((item) => item && ("contentHtml" in item || "wordCount" in item || "byline" in item)),
    "details-split": items.some((item) => item && item.id && ItemStore.DETAIL_FIELDS.some((field) => field in item))
  };
}

const MIGRATION_RUNNERS = {
  // 两个迁移都必须在写队列里整体跑：它们都是「读整份索引 → 改写」，
  // 和自动清理交叉执行会互相覆盖。注意队列不可重入——这里只能排一次。
  "legacy-content": () => queueItemWrite(async () => {
    await cleanupLegacyContent();
    await chrome.storage.local.set({ laterOnCleanupV165: true });
  }),
  "details-split": () => queueItemWrite(migrateLegacyDetails)
};

async function planDataMigrations() {
  const stored = (await chrome.storage.local.get(SCHEMA_KEY))[SCHEMA_KEY];
  const plan = globalThis.LaterOnMigrations.plan({ storedSchema: stored, probes: await probeDataMigrations() });
  if (plan.silent) {
    if (Number(stored) !== plan.schema) await chrome.storage.local.set({ [SCHEMA_KEY]: plan.schema });
    await chrome.storage.local.remove(MIGRATION_PENDING_KEY);
    return { pending: [], needsConfirm: false };
  }
  const pending = { ids: plan.pending, schema: plan.schema, needsConfirm: plan.needsConfirm, since: Date.now() };
  await chrome.storage.local.set({ [MIGRATION_PENDING_KEY]: pending });
  return pending;
}

async function readMigrationPending() {
  const stored = (await chrome.storage.local.get(MIGRATION_PENDING_KEY))[MIGRATION_PENDING_KEY];
  return stored && Array.isArray(stored.ids) && stored.ids.length ? stored : null;
}

async function runPendingMigrations() {
  const pending = await readMigrationPending();
  if (!pending) return { ok: true, ran: 0 };
  try {
    for (const id of pending.ids) {
      const runner = MIGRATION_RUNNERS[id];
      if (runner) await runner();
    }
    await chrome.storage.local.set({ [SCHEMA_KEY]: pending.schema });
    await chrome.storage.local.remove(MIGRATION_PENDING_KEY);
    return { ok: true, ran: pending.ids.length };
  } catch (error) {
    // 失败就把待确认标记留着：下次启动还会提示，数据也还停在原样
    // （每个迁移都是「先写详情、后写索引」并走 writePatch，中途失败不会把摘要删掉）。
    return { ok: false, error: String(error?.message || error) };
  }
}

// ── 地址栏搜索：输入 `lo` + 空格后直接查 LaterOn ─────────────
function escapeOmniboxText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function omniboxMatches(items, projects, text) {
  const words = String(text || "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const projectNames = new Map((projects || []).map((project) => [project.id, project.name]));
  return (items || [])
    .filter((item) => !item.deletedAt && isWebUrl(item.url) && !(projects || []).some((project) => project.id === item.projectId && project.archived))
    .map((item) => {
      const title = String(item.title || item.url || "");
      const project = projectNames.get(item.projectId) || "";
      const haystack = `${title} ${item.titleAtSave || ""} ${item.description || ""} ${item.source || ""} ${item.url || ""} ${project}`.toLocaleLowerCase();
      if (words.some((word) => !haystack.includes(word))) return null;
      const loweredTitle = title.toLocaleLowerCase();
      const phrase = words.join(" ");
      const score = !words.length ? 0
        : loweredTitle.startsWith(phrase) ? 4
          : loweredTitle.includes(phrase) ? 3
            : words.every((word) => loweredTitle.includes(word)) ? 2 : 1;
      return { item, project, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || Number(b.item.savedAt || 0) - Number(a.item.savedAt || 0))
    .slice(0, 5);
}

async function setOmniboxDefault(text = "") {
  if (!chrome.omnibox?.setDefaultSuggestion) return;
  const en = await usesEnglish();
  const value = escapeOmniboxText(String(text || "").trim());
  const description = value
    ? (en ? `Search LaterOn for <match>${value}</match>` : `在 LaterOn 中搜索 <match>${value}</match>`)
    : (en ? "Search your LaterOn pages" : "搜索 LaterOn 网页");
  await chrome.omnibox.setDefaultSuggestion({ description }).catch(() => {});
}

let omniboxGeneration = 0;
chrome.omnibox?.onInputStarted?.addListener(() => { setOmniboxDefault().catch(() => {}); });
chrome.omnibox?.onInputChanged?.addListener((text, suggest) => {
  const generation = ++omniboxGeneration;
  Promise.all([
    chrome.storage.local.get(PROJECTS_KEY),
    // 地址栏搜索也会匹配摘要，而摘要不在索引里 —— 这里读一次完整的（索引 + 详情）。
    ItemStore.load(chrome.storage.local),
    usesEnglish(),
    setOmniboxDefault(text)
  ]).then(([stored, loaded, en]) => {
    if (generation !== omniboxGeneration) return;
    const inbox = en ? "Inbox" : "等待整理";
    const suggestions = omniboxMatches(loaded.items, stored[PROJECTS_KEY] || [], text).map(({ item, project }) => ({
      content: item.url,
      description: `<match>${escapeOmniboxText(String(item.title || item.url).slice(0, 100))}</match> <dim>— ${escapeOmniboxText(project || inbox)} · ${escapeOmniboxText(item.source || "")}</dim>`
    }));
    suggest(suggestions);
  }).catch(() => suggest([]));
});

async function openFromOmnibox(url, disposition) {
  if (disposition === "newForegroundTab" || disposition === "newBackgroundTab") {
    await chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
    return;
  }
  try { await chrome.tabs.update({ url }); }
  catch { await chrome.tabs.create({ url }); }
}

chrome.omnibox?.onInputEntered?.addListener((text, disposition) => {
  (async () => {
    const value = String(text || "").trim();
    if (isWebUrl(value)) {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      // 和联想建议列表（omniboxMatches）同一条规矩：回收站里的不算「正在读」。
      const item = (stored[STORAGE_KEY] || []).find((entry) => !entry.deletedAt && normalizeUrl(entry.url) === normalizeUrl(value));
      if (item && isWebUrl(item.url)) {
        await chrome.storage.local.set({ [CURRENT_ITEM_KEY]: item.id });
        await openFromOmnibox(item.url, disposition);
        return;
      }
    }
    const url = new URL(chrome.runtime.getURL("library.html"));
    if (value) url.searchParams.set("q", value);
    url.searchParams.set("from", "omnibox");
    await openFromOmnibox(url.href, disposition);
  })().catch(() => {});
});

// ── 诊断记录 ────────────────────────────────────────────────
// 快捷键有可能被 macOS 或其他软件半路截走，导致「按了没反应」。
// 这里把「是否收到按键 / 执行结果 / 报错」记到本地，设置页会展示出来，
// 一眼就能判断到底是按键没到达扩展，还是扩展执行时出错了。
const DIAG_KEY = "laterOnDiag";
async function recordDiag(patch) {
  try {
    const stored = await chrome.storage.local.get(DIAG_KEY);
    await chrome.storage.local.set({ [DIAG_KEY]: { ...(stored[DIAG_KEY] || {}), ...patch } });
  } catch {
    // 诊断信息写不进去不影响主流程。
  }
}

// ── 右键菜单：不依赖快捷键的备用入口 ────────────────────────
// 快捷键只在「扩展首次安装」时由 Chrome 绑定，且可能被系统占用；
// 右键菜单任何时候都能用，作为兜底。
const MENU_SAVE_ALL = "lateron-save-all-tabs";
const MENU_SAVE_PAGE = "lateron-save-page";
let contextMenuRefresh = Promise.resolve();

function setupContextMenus() {
  // onStartup / onInstalled / 设置变更可能同时触发刷新；串行执行 removeAll → create，
  // 避免两个回调交错后创建出 duplicate id。每次 create 都消费 lastError，
  // 防止 Chrome 把竞态错误冒泡成「Unchecked runtime.lastError」。
  contextMenuRefresh = contextMenuRefresh.catch(() => {}).then(async () => {
    const stored = await chrome.storage.local.get(SETTINGS_KEY).catch(() => ({}));
    const language = stored[SETTINGS_KEY]?.language === "en" ? "en" : "zh-CN";
    const titles = language === "en"
      ? { page: "Add this page to LaterOn", all: "Add all tabs in this window to LaterOn" }
      : { page: "添加此页面到 LaterOn", all: "添加本窗口所有标签页到 LaterOn" };
    await new Promise((resolve) => {
      try {
        chrome.contextMenus.removeAll(() => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch {
        resolve();
      }
    });
    const create = (options) => {
      try {
        chrome.contextMenus.create(options, () => { void chrome.runtime.lastError; });
      } catch {
        // 菜单已存在或权限未就绪时忽略。
      }
    };
    create({ id: MENU_SAVE_PAGE, title: titles.page, contexts: ["page", "action"] });
    create({ id: MENU_SAVE_ALL, title: titles.all, contexts: ["page", "action"] });
  });
  return contextMenuRefresh;
}

// Chrome 与 Edge 共用 Side Panel API。manifest 里不再绑定 default_popup，
// 再显式开启 openPanelOnActionClick，工具栏图标便会在两端直接切换 LaterOn 侧栏。
// 该偏好由浏览器保存；service worker 冷启动、浏览器启动和扩展升级时都重新确认一次，
// 避免 Edge 更新、扩展重新加载或浏览器同步后退回默认的“图标无动作”。
async function setupSidePanelAction() {
  if (typeof chrome.sidePanel?.setPanelBehavior !== "function") return false;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    return true;
  } catch {
    return false;
  }
}

setupContextMenus();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[SETTINGS_KEY]) setupContextMenus();
});
setupSidePanelAction();
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  setupSidePanelAction();
});
chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
  setupSidePanelAction();
});

// ── 自动清除过期的「已读」收藏 ────────────────────────────────
// 从「标为已读的那一天」起算，超过设定天数（默认 30 天，30–180 天可调）就自动删掉，
// 免得读完的东西一直堆在收藏库里。
const CLEAN_ALARM = "laterOnAutoClean";
const DAY_MS = 24 * 60 * 60 * 1000;
const CLEAN_MIN_DAYS = 30;
const CLEAN_MAX_DAYS = 180;
const CLEAN_DEFAULT_DAYS = 30;

// ── 检查更新 ───────────────────────────────────────────────
// 只在本地记「上次问过是几点」，一天最多真发一次请求。请求内容只有「最新版本号」，
// 不带收藏内容、不带设备标识；设置里可以关掉（autoCheckUpdate）。
const UPDATE_KEY = "laterOnUpdateState";
const UPDATE_ALARM = "laterOnUpdateCheck";
const UPDATE_INTERVAL = 24 * 60 * 60 * 1000;  // 两次自动检查之间至少隔一天
const UPDATE_TIMEOUT = 8000;                  // 单个来源的超时；两条加起来最多 16 秒

// ── 数据格式迁移（先探测，再问）──────────────────────────────
const SCHEMA_KEY = "laterOnDataSchema";
const MIGRATION_PENDING_KEY = "laterOnMigrationPending";

function normalizeCleanDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days)) return CLEAN_DEFAULT_DAYS;
  return Math.min(CLEAN_MAX_DAYS, Math.max(CLEAN_MIN_DAYS, Math.round(days)));
}

// 兼容老数据：1.40 之前没有 status 字段，只有 read 布尔。
function isDoneItem(item) {
  if (!item) return false;
  if (item.status) return item.status === "done";
  return item.read === true;
}

async function purgeExpiredItems() {
  return queueItemWrite(purgeExpiredItemsNow);
}

async function purgeExpiredItemsNow() {
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEY, ORDER_KEY, SETTINGS_KEY, COVERS_KEY, ItemStore.DETAILS_KEY]);
    const items = stored[STORAGE_KEY] || [];
    const days = normalizeCleanDays((stored[SETTINGS_KEY] || {}).autoCleanDays);
    const cutoff = Date.now() - days * DAY_MS;
    // 没有 doneAt 的（本版本之前就标成已读的老收藏）一律不动，避免升级后误删一片。
    // 已经在回收站里的也不动：回收站的保留期是「直到手动清空」，不能被自动清除规则
    // 顺手带走 —— 否则设定 7 天自动清理的人，回收站里的东西一周后照样蒸发。
    const expiredIds = new Set(
      items.filter((item) => !item.deletedAt && isDoneItem(item) && Number(item.doneAt) > 0 && Number(item.doneAt) < cutoff)
        .map((item) => item.id)
    );
    if (!expiredIds.size) return 0;
    const kept = items.filter((item) => !expiredIds.has(item.id));
    const orders = stored[ORDER_KEY] || {};
    const nextOrders = {};
    for (const [scope, list] of Object.entries(orders)) {
      nextOrders[scope] = Array.isArray(list) ? list.filter((id) => !expiredIds.has(id)) : list;
    }
    // 过期收藏删掉了，它们自己上传的封面也要跟着删，别在存储里占地方。
    const covers = stored[COVERS_KEY] || {};
    const nextCovers = {};
    for (const [id, data] of Object.entries(covers)) {
      if (!expiredIds.has(id)) nextCovers[id] = data;
    }
    // 过期条目的详情也一并去掉（同一次 set，不会出现中间态）。
    const details = stored[ItemStore.DETAILS_KEY] || {};
    const nextDetails = {};
    for (const [id, detail] of Object.entries(details)) {
      if (!expiredIds.has(id)) nextDetails[id] = detail;
    }
    await chrome.storage.local.set({
      [STORAGE_KEY]: kept, [ORDER_KEY]: nextOrders, [COVERS_KEY]: nextCovers, [ItemStore.DETAILS_KEY]: nextDetails
    });
    return expiredIds.size;
  } catch {
    return 0;
  }
}

// 把老数据里的摘要 / 封面搬到详情表上。
// 索引里留着它们也能正常读（hydrate 会沿用），但那样索引永远是胖的：
// 每标一次已读都要把整份摘要重新序列化一遍，拆分就白做了。
// 幂等：搬完之后索引里就没这两个字段了，再跑一次会立刻返回 0。
// 先写详情、后写索引：万一中间失败，顶多是详情表多了几条，不会把摘要弄丢。
async function migrateLegacyDetails() {
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEY, ItemStore.DETAILS_KEY]);
    const items = stored[STORAGE_KEY] || [];
    const legacy = items.filter((item) => item && item.id && ItemStore.DETAIL_FIELDS.some((field) => field in item));
    if (!legacy.length) return 0;
    // 详情表优先：索引里那份可能是更早的旧值（比如另一台设备按老格式写回来的），
    // 详情表里已有一份就别拿旧值盖掉它。
    const details = { ...ItemStore.detailsOf(legacy), ...(stored[ItemStore.DETAILS_KEY] || {}) };
    await chrome.storage.local.set({ [ItemStore.DETAILS_KEY]: details });
    await chrome.storage.local.set({ [STORAGE_KEY]: ItemStore.indexOf(items) });
    return legacy.length;
  } catch {
    return 0;
  }
}

// 定时跑：服务worker 会被浏览器回收，用 alarms 才能在后台稳定触发。
// 每 12 小时扫一次（粒度足够，删除时间差半天不影响体验）。
if (chrome.alarms) {
  chrome.alarms.onAlarm?.addListener((alarm) => {
    if (alarm?.name === CLEAN_ALARM) purgeExpiredItems().catch(() => {});
    if (alarm?.name === UPDATE_ALARM) checkForUpdate().catch(() => {});
  });
}
// 和更新检查同一条规矩：同名 create 会「取消并重建」闹钟，而 service worker 一天
// 被事件唤醒几十次。原来这里在顶层无条件 create，等于每次唤醒都把首次触发重置成
// 2 分钟后——alarm 触发→唤醒 SW→再建一个 2 分钟后的→再触发，12 小时的周期永远
// 到不了，变成每 2 分钟扫一次全库。必须先 get，已经有了就不动。
async function ensureCleanAlarm() {
  try {
    const existing = await chrome.alarms?.get?.(CLEAN_ALARM);
    if (existing) return;
    await chrome.alarms?.create?.(CLEAN_ALARM, { delayInMinutes: 2, periodInMinutes: 720 });
  } catch { /* 没有 alarms 就跳过：storage 变化时还会顺带清一次 */ }
}
ensureCleanAlarm();
// 更新检查的闹钟别每次唤醒都重建：同名 create 会把周期重置，而 service worker
// 一天会被唤醒几十次——那样 24 小时的闹钟可能永远等不到下一次。
async function ensureUpdateAlarm() {
  try {
    const existing = await chrome.alarms?.get?.(UPDATE_ALARM);
    if (existing) return;
    await chrome.alarms?.create?.(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: 1440 });
  } catch { /* 没有 alarms 就算了：启动时那一次检查仍然有效 */ }
}
ensureUpdateAlarm();
// 先用存着的状态点亮角标（断网时也能看到「上次查到的有新版本」），再决定要不要真去问。
refreshUpdateBadge().catch(() => {});
checkForUpdate().catch(() => {});
// 扩展启动 / service worker 每次被唤醒时也顺手扫一遍。
purgeExpiredItems().catch(() => {});
// 「最近在看」已撤下，那个 id 列表是死数据。它不属于收藏内容，删它不需要谁确认，
// 所以放在迁移门禁外面无条件清掉（以前挂在 1.14.0 那次迁移里，现在迁移本身要等确认）。
// 包一层 try/catch：这是模块顶层，storage 少一个方法就会同步抛错，
// 整个 service worker 都起不来——为了删一个废弃的键把扩展弄挂，不值得。
async function dropRetiredKeys() {
  try { await chrome.storage.local.remove("laterOnRecentItems"); } catch { /* 删不掉就算了，它只是个废弃的 id 列表 */ }
}
dropRetiredKeys().catch(() => {});
// 数据格式迁移不再直接跑：先只读探测「有没有东西要迁」，有就停下来问（见 planDataMigrations）。
planDataMigrations().catch(() => {});
// 设置里把天数调小了立即生效（不用等下一次定时）。
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[SETTINGS_KEY]) purgeExpiredItems().catch(() => {});
  if (area === "local" && changes[SETTINGS_KEY]) resetActionAppearance().catch(() => {});
});

// ── 新标签页劫持（已移除）──
// 曾经支持「把新标签页换成 LaterOn 全屏收藏墙」（设置项 newTabPage + onCreated 监听），
// 现已下线：新标签恢复浏览器默认行为，不再有任何劫持。

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SAVE_ALL) {
    saveAllTabsInWindow("menu").catch((error) => reportFailure(error));
  } else if (info.menuItemId === MENU_SAVE_PAGE && tab?.id) {
    quickSave(tab, "menu").catch((error) => reportFailure(error));
  }
});

// 工具栏图标的左键行为由上面的 setPanelBehavior 交给浏览器原生处理：
// 点击直接打开 / 聚焦 LaterOn 侧栏，不再经过缩略图 popup。

// 一次性迁移（1.14.0）现在也走 planDataMigrations：它属于「会删掉已有字段」的结构性迁移，
// 得先探测、必要时问一句（见上面 MIGRATION_RUNNERS 里的 legacy-content）。

// sender.tab.windowId 是「哪个窗口的浮层点了确认」的唯一可靠来源：
// content script 拿不到 chrome.windows，但 runtime 消息自带它所在的标签页。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 页面刚打开时问一句「现在有没有正在进行的添加」。
  // 侧栏是点图标才打开的，很可能收藏已经在跑了（快捷键触发），进度条得能接上，
  // 否则它要等下一次进度广播才出现，看起来像是没反应。
  if (message.type === "GET_SAVE_PROGRESS") {
    sendResponse({ ok: true, progress: saveProgressState });
    return false;
  }
  // 页面打开时问一句：有没有新版本 / 有没有待确认的数据迁移。
  // 两件事一起返回，因为三个界面都要在同一处画提示条，分两次往返只会让提示晚半拍出现。
  if (message.type === "GET_UPDATE_STATE") {
    Promise.all([publicUpdateState(), readMigrationPending()])
      .then(([state, migration]) => sendResponse({ ok: true, state, migration }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "CHECK_UPDATE") {
    checkForUpdate({ force: true })
      .then(() => publicUpdateState())
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "IGNORE_UPDATE") {
    ignoreUpdate(message.version)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "RUN_MIGRATIONS") {
    runPendingMigrations()
      .then((result) => {
        // 迁移改了数据形状，页面手里的那批条目还是旧的：让它们自己重新加载。
        if (result.ok) broadcastToPages({ type: "MIGRATIONS_DONE" });
        sendResponse(result);
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "MUTATE_ITEMS") {
    mutateItems(message)
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "DELETE_PROJECT") {
    deleteProjectRecord(message.projectId)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "SAVE_ITEM") {
    saveItem(message.item)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "OPEN_LIBRARY") {
    openLibrary(message.context)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 「选择项目」窗口点了确认：先回执让它马上关闭，再在后台继续收藏。
  if (message.type === "CONFIRM_BATCH_SAVE") {
    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      try {
        sendResponse(payload);
      } catch {
        // 窗口已经关掉时端口可能已断开，忽略即可。
      }
    };
    confirmBatchSave(message.projectId || null, reply, sender?.tab?.windowId, message.token || null)
      .then((result) => reply(result && result.ok === false ? result : { ok: true }))
      .catch((error) => reply({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message.type === "CANCEL_BATCH_SAVE") {
    cancelPendingBatch(sender?.tab?.windowId, message.token || null)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 网页里的选项目浮层点了「新建」：统一由后台写库，保证数据和收藏库一致。
  if (message.type === "CREATE_PROJECT") {
    createProject(message.name)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 设置页的「导入备份 / 清空所有收藏」：整表写必须走后台队列，
  // 不能在页面里直接 set，否则会和正在进行的同步互相覆盖。
  if (message.type === "IMPORT_BACKUP") {
    importBackup(message.payload)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "WIPE_ALL") {
    wipeAllItems()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 弹窗 / 侧栏要显示「当前网页」的标题封面摘要时，统一由后台来抓。
  // 这样全网只有一份提取逻辑，不会出现「改了一处、另一处还是旧行为」。
  if (message.type === "EXTRACT_METADATA") {
    extractTabMetadataById(message.tabId)
      .then((response) => {
        // 记一笔「封面是从哪一层拿到的」，方便在设置页排查抓不到封面的站点。
        if (response?.ok) {
          recordDiag({
            lastCoverFrom: response.metadata?.imageFrom || "none",
            lastTitleFrom: response.metadata?.titleFrom || "none",
            lastCoverTitle: String(response.metadata?.title || "").slice(0, 60),
            lastCoverAt: Date.now()
          });
        }
        sendResponse(response);
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 侧边栏 / 工具栏小窗口里的「收藏当前网页」按钮。
  // 交给后台统一处理，这样它们和快捷键走的是同一条链路——
  // 设置里打开「收藏单篇前先选项目」时，点按钮同样会先弹浮层，而不是直接收藏。
  if (message.type === "QUICK_SAVE_TAB") {
    (async () => {
      try {
        const tab = message.tabId
          ? await chrome.tabs.get(message.tabId).catch(() => null)
          : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
        if (!tab?.id || !isWebUrl(tab.url)) {
          sendResponse({ ok: false, error: (await usesEnglish()) ? "The current page can’t be added" : "当前页面无法添加" });
          return;
        }
        const result = await quickSave(tab, message.source || "panel");
        // result.pending 为真 = 已经弹出选项目浮层，真正的收藏要等用户确认。
        sendResponse({ ok: true, ...(result || {}) });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }
});

// 快捷键触发：先记一笔「确实收到了按键」，再执行。
// 这样即使后面执行失败，也能在设置页看出按键有没有到达扩展。
chrome.commands.onCommand.addListener((command, tab) => {
  (async () => {
    await recordDiag({ lastCommand: command, lastTrigger: "shortcut", lastCommandAt: Date.now() });
    try {
      await handleCommand(command, tab);
    } catch (error) {
      await reportFailure(error);
    }
  })();
});

async function handleCommand(command, commandTab) {
  // 「收藏当前窗口所有标签页」不依赖当前激活页是否为网页，单独处理。
  if (command === "save-all-tabs") {
    await saveAllTabsInWindow();
    return;
  }

  const tab = commandTab?.id
    ? commandTab
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

  if (!tab?.id || !isWebUrl(tab.url)) {
    // 在 LaterOn 全屏收藏库里按 Alt+1 时，不能只在工具栏图标上挂一个「!」：
    // 页面本身已有 toast，就把“为什么不能收藏”直接说在人眼正在看的地方。
    // Chrome 设置页等其它受保护页面收不到扩展页消息，仍保留角标兜底。
    const explained = await showLibraryCommandNotice(tab, command);
    if (!explained) await showActionError();
    return;
  }

  if (command === "quick-save") {
    await quickSave(tab);
  } else if (command === "toggle-translation") {
    await toggleTranslation(tab);
  }
}

async function quickSave(tab, source = "shortcut") {
  const en = await usesEnglish();
  // 设置里打开了「收藏单篇前先选项目」：跟整窗收藏走同一套流程——
  // 只在当前网页里弹出选项目浮层，用户选好之后再真正开始收藏。
  if (await shouldAskFolderForSingle()) {
    const storedItems = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || [];
    const savedCount = countAlreadySaved(storedItems, [tab]);
    await recordDiag({
      lastTrigger: source,
      lastStage: STAGE.WAITING_PICKER,
      lastStageAt: Date.now(),
      lastRunAt: Date.now(),
      lastTabCount: 1
    });
    return askFolderThenSave({ tabs: [tab], source, activeTab: tab, savedCount });
  }

  // 统一走 extractTabMetadata：它会在抓取前处理抖音「站内切换视频」的滞后问题，
  // 也自带超时兜底（原先直接注入的写法，遇到卡死的页面会一直挂着）。
  //
  // 从这里开始才真正「在干活」，界面上的进度条也从这里点亮。
  // 注意别把 begin 放在选项目浮层之前：用户可能盯着浮层犹豫半分钟，
  // 那段时间进度条一直转着，比没有更让人困惑。
  const runId = await beginSaveProgress(1, tab.title || tab.url || "");
  let outcome = { ok: false };
  try {
    updateSaveProgress(runId, { phase: "extract", label: tab.title || tab.url || "" });
    const meta = await extractTabMetadata(tab);

    const fallbackUrl = tab.url || "";
    const baseItem = {
      title: meta.title || tab.title || fallbackUrl,
      // 收藏这一刻浏览器里显示的标题。它可能和 title 不同（服务端兜底、站点改名），
      // 那份快照会一直在收藏库的卡片上留着，方便回忆当时看的到底是什么。
      titleAtSave: snapshotTitleOf(meta) || tab.title || "",
      description: meta.description || "暂无摘要",
      image: meta.image || "",
      favicon: meta.favicon || tab.favIconUrl || "",
      source: meta.source || safeHostname(fallbackUrl),
      url: meta.url || fallbackUrl
    };
    updateSaveProgress(runId, { phase: "save", label: baseItem.title });
    const saved = await saveItem(baseItem);
    // 记一笔封面来源（设置页的「自检」会显示），万一某个站点抓不到封面就知道卡在哪层。
    await recordDiag({
      lastCoverFrom: meta.imageFrom || "none",
      lastTitleFrom: meta.titleFrom || "none",
      lastCoverTitle: String(baseItem.title || "").slice(0, 60),
      lastCoverAt: Date.now()
    });
    const message = saved.restored
      ? (en ? `Restored from trash: ${pillTitle(baseItem.title)}` : `已从回收站恢复：${pillTitle(baseItem.title)}`)
      : saved.refreshed
        ? (en ? `Details updated: ${pillTitle(baseItem.title)}` : `已更新信息：${pillTitle(baseItem.title)}`)
        : saved.duplicated
          ? (en ? "This page is already added" : "这个网页已经添加过了")
          : (en ? `Added: ${pillTitle(baseItem.title)}` : `已添加：${pillTitle(baseItem.title)}`);
    await showPagePills(tab.id, [message]).catch(() => {});
    outcome = {
      ok: true,
      title: pillTitle(baseItem.title),
      // 从回收站捞回来的算「添加成功」：用户点了一次收藏，列表里确实多了一篇。
      added: saved.duplicated && !saved.restored ? 0 : 1,
      duplicated: !!saved.duplicated,
      refreshed: !!saved.refreshed
    };
    // 把结果回传，好让侧边栏 / 工具栏小窗口的按钮显示正确的字样。
    return { ok: true, duplicated: !!saved.duplicated, refreshed: !!saved.refreshed, updated: !!saved.updated };
  } catch (error) {
    // 异常照旧抛给上层（QUICK_SAVE_TAB 会转成 ok:false），这里只补一份收尾用的结果。
    outcome = { ok: false, error: String(error?.message || error) };
    throw error;
  } finally {
    // 不管成功还是失败都要收尾：不然进度条会一直挂着、图标一直是绿的。
    await finishSaveProgress(runId, outcome);
  }
}

async function toggleTranslation(tab) {
  await ensureTranslationCss(tab.id);
  const injection = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    files: ["content-translation.js"]
  });
  if (injection[0]?.result?.ok === false) await showActionError();
}

async function showActionError() {
  await showActionFeedback("!", "#d94841", 2200);
}

// 给全屏收藏库发送页内提示。runtime.sendMessage 能到达扩展自己的页面，
// 消息带 tabId，避免同时开着多个收藏库标签时每一页都弹一次。
async function showLibraryCommandNotice(tab, command) {
  if (!tab?.id) return false;
  const libraryUrl = chrome.runtime.getURL("library.html");
  if (!String(tab.url || "").startsWith(libraryUrl)) return false;
  const en = await usesEnglish();
  const message = command === "toggle-translation"
    ? (en ? "You’re in LaterOn. Open the page you want to translate, then press Alt+2." : "当前是 LaterOn，请打开需要翻译的网页后再按 Alt+2")
    : (en ? "You’re in LaterOn. Open the page you want to add, then press Alt+1." : "当前是 LaterOn，请先打开想添加的网页，再按 Alt+1");
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SHOW_LIBRARY_NOTICE",
      tabId: tab.id,
      message
    });
    return response?.shown === true;
  } catch {
    return false;
  }
}

// 统一处理失败：记录原因（设置页可查）+ 角标提示 + 在页面上弹药丸，
// 避免出现「按了完全没反应、也不知道哪里错了」的情况。
async function reportFailure(error) {
  const en = await usesEnglish();
  const message = String(error?.message || error || (en ? "Unknown error" : "未知错误"));
  await recordDiag({ lastError: message, lastErrorAt: Date.now() });
  await showActionError();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && isWebUrl(tab.url)) {
      await showPagePills(tab.id, [en ? `Failed: ${pillTitle(message)}` : `操作失败：${pillTitle(message)}`]);
    }
  } catch {
    // 页面不支持注入时只保留角标提示。
  }
}

// 在页面上弹「药丸」通知：显示在右上角（工具栏图标正下方）。
// messages 支持两种写法：纯文本，或 { text, kind }。
// kind="skip" 显示为灰色的次要提示；kind="move" 显示为橙色的「已搬家」提示。
// 逐条收藏时会一次弹一条，这里限制同屏最多 6 条，超出就让最早的先退场。
async function showPagePills(tabId, messages) {
  const list = (messages || [])
    .map((item) => (typeof item === "string" ? { text: item, kind: "" } : item))
    .filter((item) => item && item.text);
  if (!tabId || !list.length) return;

  const MAX_PILLS = 10;
  const shown = list.slice(0, MAX_PILLS);
  const overflow = list.length - shown.length;
  const en = await usesEnglish();

  await ensureTranslationCss(tabId);
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (items, extra, overflowText) => {
      const hostId = "lateron-pill-stack";
      let host = document.getElementById(hostId);
      if (!host) {
        host = document.createElement("div");
        host.id = hostId;
        document.documentElement.appendChild(host);
      }
      const MAX_STACK = 6;
      const all = extra > 0 ? [...items, { text: overflowText, kind: "" }] : [...items];
      all.forEach((item, index) => {
        const pill = document.createElement("div");
        pill.className = "lateron-pill";
        if (item.kind) pill.classList.add(`is-${item.kind}`);
        pill.textContent = item.text;
        host.appendChild(pill);
        while (host.childElementCount > MAX_STACK) host.firstElementChild.remove();
        const hide = () => {
          pill.classList.add("is-out");
          window.setTimeout(() => {
            pill.remove();
            if (!host.childElementCount) host.remove();
          }, 260);
        };
        const delay = index * 90;
        window.setTimeout(() => pill.classList.add("is-in"), 30 + delay);
        window.setTimeout(hide, 2800 + delay);
      });
    },
    args: [shown, overflow, en ? `${overflow} more added` : `还有 ${overflow} 篇已添加`]
  });
}

// 把一条标题压缩成适合放进药丸的单行短文本。
function pillTitle(text) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > 44 ? `${clean.slice(0, 44)}…` : clean;
}

// 判断一条已有收藏的文案是不是「没意义的占位值」——空、或者只是站点通用名
// （例如在 YouTube 首页级别的页面收藏到的标题就是 "YouTube"）。
function isPlaceholderText(value, source) {
  const text = (value || "").trim();
  if (!text) return true;
  if (/^youtube$/i.test(text)) return true;
  if (source && text.toLowerCase() === String(source).trim().toLowerCase()) return true;
  // 标题被存成了网址，说明当初根本没抓到标题（页面还没渲染完等）。
  if (/^https?:\/\//i.test(text)) return true;
  // 标题被存成了域名（example.com 这种兜底值）也算没抓到。
  if (/^[a-z0-9-]+(\.[a-z]{2,}){1,2}$/i.test(text)) return true;
  // 明显的导航词 / 通用词，同样视为「没抓到标题」。
  // 这样重复收藏一次，就会自动把标题补成正确的。
  if (/^(首页|主页|登录|注册|搜索|搜索结果|全部|分类|列表|购物车|loading|untitled|无标题|error|not found|404)$/i.test(text)) return true;
  return false;
}

// 「这段文字是不是乱码」——专门用来挡住「把好好的标题换成乱码」。
// 典型场景：52pojie.cn 这类老论坛返回 charset=gbk，字节被当 UTF-8 解以后，
// 中文全部塌成替换符（吾爱破解 → �ᰮ�ƽ�），历史上就会把页面里本来正确的标题覆盖掉。
// 只认强信号，宁可漏判也不误杀正常中文：
//  · U+FFFD 是解码失败的替换符，正常文本里不会出现；
//  · 「锟斤拷」是 GBK/UTF-8 互转的经典残渣；
//  · 私用区字符成片出现，基本只可能是编码错了。
function looksMojibake(value) {
  const text = (value || "").trim();
  if (!text) return false;
  if (text.includes("\uFFFD")) return true;
  if (text.includes("锟斤拷")) return true;
  const privateUse = text.match(/[\uE000-\uF8FF]/g);
  return !!privateUse && privateUse.length >= 3;
}

// 入库前的最后一道闸。标题是乱码时宁可退回网址（至少能读、能认出是哪一篇），
// 也不要把一串「�ᰮ�ƽ�」存进收藏库——那种标题既搜不到也认不出。
function recordTitle(title, url) {
  const text = (title || "").trim();
  if (text && !looksMojibake(text)) return text;
  return url || text;
}

// 一条标题值不值得留：非空、不是乱码、也不是网址 / 域名 / 导航词这类兜底值。
// 用于两处判断：①「原来存下来的那条值不值得保住」；②「新的那条是不是更像标题」。
function isSolidTitle(title, source) {
  const text = (title || "").trim();
  if (!text) return false;
  if (looksMojibake(text)) return false;
  return !isPlaceholderText(text, source);
}

// 「这个页面已经没了」型的标题。
// 站点在视频下架 / 稿件被删 / 链接失效以后，会把 document.title 换成一句通用提示
// （B 站实测就是「视频去哪了呢？」，前几天还好好的，再收藏一次就变成这句）。
// 这类标题不携带任何信息：一旦顶掉原来那条真标题，用户就再也想不起来
// 当初收藏的到底是什么内容了。
// 中文只认「一看就是失效页」的固定说法；英文 / 数字类的提示额外要求
// 「整条标题就是这句话」（允许带一个 404 前缀）——否则
// 「Page Not Found 页面的设计要点」「404 错误页该怎么做」这种真标题会被误判。
// 两条正则写在函数里（而不是提到模块顶层）：它们是这个函数的实现细节，
// 外面谁也不用，测试里按函数切片跑的时候也就不用额外再捞两个常量。
function looksGoneTitle(value) {
  const text = (value || "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (/^(404|403)$/.test(text)) return true;
  if (/(视频去哪了|视频已失效|视频不存在|稿件不可见|稿件不存在|你访问的页面|页面不存在|页面走丢了|页面已失效|页面无法访问|内容不存在|内容已删除|内容已下架)/.test(text)) return true;
  // 英文 / 数字类的提示只认「整条标题就是这句话」（允许带一个 404 前缀）。
  const englishGone = /^(?:\s*(?:404|403)\s*(?:[-–—|·:：]\s*)?)?(?:page\s+not\s+found|not\s+found|this\s+page\s+isn['’]?t\s+available|this\s+page\s+is\s+not\s+available|no\s+longer\s+available|video\s+unavailable|content\s+unavailable)\s*$/i;
  if (englishGone.test(text)) return true;
  // 「This page isn't available - YouTube」这种带站点尾巴的，剥掉尾巴再认一次。
  const bare = text.replace(/\s*[|·•\-–—_/]\s*[\p{Script=Han}A-Za-z0-9.]{2,20}$/u, "").trim();
  return !!bare && bare !== text && englishGone.test(bare);
}

// 「收藏时看到的标题」——浏览器标签页上那一刻显示的那一条。
// 优先用页面自己给的标题（提取脚本已经剥掉「_站名」这类后缀，读起来干净），
// 退回去用标签页标题（Chrome 自己持有的那一份，页面没重新加载时就还是老标题）。
function snapshotTitleOf(meta) {
  if (!meta) return "";
  return String(meta.pageTitle || meta.browserTitle || meta.title || "").trim();
}

// 标题即将被「新抓到的」内容替换之前，把原来那条留一份快照（titleAtSave）。
// 调用时机：merge 已经把 existing.title 换成新的之后，所以旧值必须由调用方传进来。
// 不覆盖更早的快照——第一次看到的那条，最贴近「当时我在看什么」。
function rememberTitleBeforeReplace(existing, previousTitle) {
  const before = (previousTitle || "").trim();
  const after = (existing.title || "").trim();
  if (!before || before === after) return false;
  if (!isSolidTitle(before, existing.source)) return false;
  const current = (existing.titleAtSave || "").trim();
  // 已经有更早的快照：不动它。
  if (current && !looksMojibake(current) && current !== after) return false;
  if (current === before) return false;
  existing.titleAtSave = before;
  return true;
}

// 标题里混着站点名（「文章标题 - 某某网」这类）也算「不干净」，
// 允许重复收藏时用新抓到的、更干净的标题替换掉它。
// 两类都算：
//  · 整个站点名出现在标题里（某某网 / example.com）；
//  · 标题尾巴是站点名的某一段（en.wikipedia.org → wikipedia）。
function titleHasSiteNoise(title, source) {
  const text = (title || "").trim();
  const site = (source || "").trim();
  if (!text) return false;
  if (site.length >= 2 && text.toLowerCase().includes(site.toLowerCase())) return true;
  const words = site
    .toLowerCase()
    .split(/[.\s/]+/)
    .filter((word) => word.length >= 3 && word !== "www" && word !== "com");
  if (!words.length) return false;
  const tail = /[|·•\-–—_/]\s*([\p{Script=Han}A-Za-z0-9]{2,10})$/u.exec(text);
  return !!tail && words.includes(tail[1].toLowerCase());
}

// 重复收藏同一条网址时，决定要不要用「新抓到的信息」刷新旧记录。
// · 用户亲手改过的字段（titleEdited / descriptionEdited / imageEdited）一律不碰，优先级最高。
// · YouTube：元数据按视频 id 唯一确定，而且历史上很容易抓到「上一个页面」的错误信息
//   （详见提取函数里的说明），所以一律刷新，这样重新收藏一次就能把旧的错误信息修好。
// · 其它网站：只补「缺的」，不无谓改动你已经看到的内容。
// 返回值表示是否真的改动了内容。
function mergeDuplicateMetadata(existing, meta) {
  const url = meta.url || existing.url || "";
  const isYouTube = /(^|\.)youtube(-nocookie)?\.com\//i.test(url) || /^https?:\/\/youtu\.be\//i.test(url);
  let changed = false;

  // 用户在收藏库里亲手改过的标题 / 摘要一律锁住：哪怕 YouTube 也不覆盖，
  // 否则下次重复收藏同一网址，他改好的内容会被自动抓取的结果顶掉。
  const titleLocked = existing.titleEdited === true;
  const descriptionLocked = existing.descriptionEdited === true;

  // 新标题必须是个「像样的标题」才允许替换，免得把好标题换成 example.com 这种兜底值，
  // 也免得换成乱码（旧版抓 GBK 站点时的老毛病）。
  const nextTitleUsable = !!meta.title && !looksMojibake(meta.title) && !isPlaceholderText(meta.title, meta.source);
  // 新标题是「页面已经没了」的通用提示（B 站：「视频去哪了呢？」）时一律不换。
  // 换成它等于把「当初看的是什么」直接抹掉——那比一个带站名后缀的旧标题糟得多。
  // 老标题本身就是失效提示时（两边都烂）不拦，让正常流程照常刷新。
  const nextTitleIsGone = looksGoneTitle(meta.title) && !looksGoneTitle(existing.title);
  // 老标题本身是乱码时，只要新标题干净就该换掉——这条也是「重新收藏一次即修好」的入口。
  const existingTitleBroken = looksMojibake(existing.title);
  const existingTitleWeak =
    existingTitleBroken || isPlaceholderText(existing.title, existing.source) || titleHasSiteNoise(existing.title, existing.source);
  // 还有一种情况：新标题正好是老标题「去掉尾巴」的结果
  // （老：「富贵少爷…名场面 - 小红书」→ 新：「富贵少爷…名场面」）。
  // 这时新的一定更干净，可以放心替换。这条能覆盖那些中文站点——
  // 它们在页面上从不声明自己的名字，光靠 source 判断不出来。
  const existingTitleIsNoisier =
    nextTitleUsable &&
    typeof existing.title === "string" &&
    existing.title.length > meta.title.length &&
    existing.title.startsWith(meta.title) &&
    /^[\s|·•\-–—_/]/.test(existing.title.slice(meta.title.length));
  if (!titleLocked && nextTitleUsable && !nextTitleIsGone && meta.title !== existing.title && (isYouTube || existingTitleWeak || existingTitleIsNoisier)) {
    existing.title = meta.title;
    changed = true;
  }
  // 用户自己上传/移除过的封面一律锁住：重复收藏时不拿自动抓取的图顶掉它。
  const imageLocked = existing.imageEdited === true;
  // 旧封面是「站点图标」（topbook 弹窗类站点的历史遗留）时也允许替换，
  // 否则重复收藏永远修不好那个错误的封面。
  if (!imageLocked && meta.image && meta.image !== existing.image && (isYouTube || !existing.image || isIconLikeImage(existing.image))) {
    existing.image = meta.image;
    changed = true;
  }
  const hasNewDescription = meta.description && meta.description !== "暂无摘要" && !looksMojibake(meta.description);
  // 摘要缺失、或者存下来的是乱码，都算「可以补」。
  const descriptionIsMissing =
    !existing.description || existing.description === "暂无摘要" || looksMojibake(existing.description);
  if (!descriptionLocked && hasNewDescription && meta.description !== existing.description && (isYouTube || descriptionIsMissing)) {
    existing.description = meta.description;
    changed = true;
  }
  return changed;
}

// 老数据（1.69.0 之前存的）没有「添加时的原标题」这一项，重复收藏时顺手补上。
// 只在缺失（或存成了乱码）时补，不覆盖正常的已有值——否则用户改过标题以后，
// 这份快照会被新抓到的标题顶掉，「按原标题找标签页」就失去意义了。
// 值从哪来：先信「已经存下来的那条标题」（那是当初真的记下来的），
// 只有它本身不可用（乱码 / 网址兜底值）时，才用这次抓到的页面标题补。
// 刻意不放进 mergeDuplicateMetadata：那个函数的返回值是「内容有没有更新」，
// 仅仅补一个匹配用的快照不该算成「这篇的信息被改过了」。
function backfillTitleAtSave(existing, meta) {
  if (existing.titleAtSave && !looksMojibake(existing.titleAtSave)) return false;
  const stored = isSolidTitle(existing.title, existing.source) ? String(existing.title).trim() : "";
  const incoming = snapshotTitleOf(meta);
  const usable = incoming && !looksMojibake(incoming) ? incoming : "";
  const title = stored || usable || (existing.title || "").trim();
  if (!title) return false;
  if (existing.titleAtSave === title) return false;
  existing.titleAtSave = title;
  return true;
}

// 一条收藏的信息是不是「不完整」（缺封面或摘要）。收尾时用它提醒用户哪几篇没抓全。
// 注意是看「最终存下来的状态」，而不是「这次抓取有没有成功」——
// 否则一条本来就有封面摘要的旧收藏，只是这次抓取失败，也会被误报成「没抓全」。
function isIncomplete(record) {
  return !record?.image || !record?.description || record.description === "暂无摘要";
}

// 校验一个项目 id 是否还存在，并取出它的名字。
// 用途：用户可能在浮层开着的时候把项目删了，或上次用过的项目早已被删，
// 这时要退回「待整理」，否则收藏会带上一个指向不存在项目的归属。
async function resolveProject(projectId) {
  if (!projectId) return { id: null, name: "等待整理" };
  const projects = (await chrome.storage.local.get(PROJECTS_KEY))[PROJECTS_KEY] || [];
  const matched = projects.find((project) => project.id === projectId && !project.archived);
  return matched ? { id: matched.id, name: matched.name } : { id: null, name: "等待整理" };
}

// 又收藏了一次已进回收站的网页：捞回来，而不是回一句「已经添加过了」让人
// 在库里怎么都找不到。和 mutateItems 的 restore 分支同一套约定——
// 原归属项目要是已经删了，就清空 projectId，否则恢复出来的条目挂在空气上，
// 所有项目视图都看不见，只能靠搜索翻出来。
// 只在真命中回收站条目时读一次项目表，正常收藏路径不受影响。
async function reviveTrashedItem(existing) {
  if (!existing.deletedAt) return false;
  delete existing.deletedAt;
  if (existing.projectId) {
    const projects = (await chrome.storage.local.get(PROJECTS_KEY))[PROJECTS_KEY] || [];
    if (!projects.some((project) => project.id === existing.projectId)) existing.projectId = null;
  }
  return true;
}

// 一条收藏「能拿来认人」的标题。
// 用户改过标题以后 title 已经不是当初那个了，但 titleAtSave 那份快照还在，
// 两个都算数——否则「改完标题再从手机版收藏一次」就会多出一条重复。
function articleTitles(record) {
  const source = record?.source;
  return [record?.title, record?.titleAtSave]
    .filter((title) => isSolidTitle(title, source) && !looksGoneTitle(title))
    // 太短的标题（「关于」「更新」）当认人凭证不靠谱，宁可多存一条。
    .filter((title) => titleKey(title).length >= 4);
}

// 这次要收藏的网页，是不是列表里已经有的那条？返回下标，没有再返回 -1。
//
// 第一道是网址（normalize 之后相等）——覆盖参数顺序、跟踪参数、尾斜杠、hash、
// YouTube 视频 ID 这些「同一个网址的不同写法」。
// 第二道是「同一个站点 + 同一个标题 + 路径像同一个栏目」——覆盖那些真的换了网址的：
// 微信公众号的 /s/AbCdEf 与 /s?__biz=...、小红书的 explore 与 discovery、
// 手机版与桌面版。三道条件缺一不可，宁可漏判（多一条重复，用户能删）
// 也不误判（把两篇不同的文章合成一条，用户改不回来）。
function findSameArticleIndex(items, candidate) {
  if (!candidate?.url) return -1;
  const targetUrl = normalizeUrl(candidate.url);
  const byUrl = items.findIndex((entry) => normalizeUrl(entry.url) === targetUrl);
  if (byUrl >= 0) return byUrl;
  const site = siteKey(candidate.url);
  if (!site) return -1;
  const incoming = articleTitles(candidate);
  if (!incoming.length) return -1;
  const keys = new Set(incoming.map(titleKey));
  return items.findIndex((entry) =>
    siteKey(entry.url) === site &&
    pathsAlike(entry.url, candidate.url) &&
    articleTitles(entry).some((title) => keys.has(titleKey(title)))
  );
}

// 这一批标签页里，有多少个是已经收藏过的（同一篇只算一个）。
// 回收站里的不算：那个浮层里说「已收藏 N 篇」是为了让人知道会搬哪几篇，
// 已删的在库里根本看不见，算进去只会让人以为漏看了什么。
function countAlreadySaved(items, tabs) {
  const hit = new Set();
  for (const tab of tabs) {
    const index = findSameArticleIndex(items, { url: tab?.url, title: tab?.title });
    if (index >= 0 && !items[index].deletedAt) hit.add(index);
  }
  return hit.size;
}

// 一次收藏动作（单篇收藏、一键收藏整窗）共用一个批次号：同批条目在「等待整理」
// 里能按批分组。时间戳编在号里，组头据此显示「什么时候收的」；
// 窗口关了、浏览器重启了都认得出——身份在批次上，不在易失的 windowId 上。
function newBatchId() {
  return `b-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

async function saveItem(item, options = {}) {
  const saved = await queueItemWrite(async () => {
    // 一次读回索引与详情表。判重复只用索引，但重复时要看「摘要/封面缺不缺」，
    // 而那两个字段只在详情表里。
    const loaded = await ItemStore.load(chrome.storage.local);
    const items = loaded.items;
    const index = findSameArticleIndex(items, item);
    const batchId = newBatchId();

    // 已存在同一篇：视为重复收藏——不新建、不挪动顺序；
    // 但会把「缺的 / 明显过期的」信息补上（YouTube 一律刷新，见 mergeDuplicateMetadata）。
    if (index >= 0) {
      const existing = items[index];
      // 命中的是回收站里的那一条：用户又收藏了一次，说明他还要这篇。
      const restored = await reviveTrashedItem(existing);
      const beforeTitle = existing.title;
      const refreshed = mergeDuplicateMetadata(existing, item);
      // 标题被这次抓到的内容换掉了：把原来那条留作快照，
      // 之后界面上就能同时给出「收藏时看到的」和「网站现在给的」两版标题。
      const remembered = existing.title !== beforeTitle ? rememberTitleBeforeReplace(existing, beforeTitle) : false;
      const backfilled = backfillTitleAtSave(existing, item);
      // 这次触碰也把条目归进本批：哪怕它三天前就收过，这次收藏动作
      // 也该在「等待整理」里跟这批站在一起，而不是散在旧批次里。
      existing.batchId = batchId;
      await chrome.storage.local.set(ItemStore.writePatch(items, loaded.details));
      return { ok: true, item: existing, updated: true, duplicated: true, refreshed, restored };
    }

    const normalized = {
      id: crypto.randomUUID(),
      title: recordTitle(item.title, item.url),
      // 添加这一刻网页自己的标题，单独存一份快照。
      // 用途：有些站点每次打开的网址都会变（换参数、SPA 换路由、短链跳转），
      // 之后凭网址已经找不到「浏览器里还开着的那一个」了；有这份原标题，
      // 关标签页时就能用「同一个站点 + 同一个标题」把它们认出来。
      // 它也会在标题被用户改掉之后继续保留原始值，不跟着 title 一起变。
      titleAtSave: recordTitle(item.titleAtSave || item.title, item.url),
      description: item.description && !looksMojibake(item.description) ? item.description : "暂无摘要",
      image: item.image || "",
      favicon: item.favicon || "",
      source: item.source || safeHostname(item.url),
      projectId: null,
      url: item.url,
      savedAt: Date.now(),
      batchId,
      status: "unread"
    };
    items.unshift(normalized);
    // 索引里只放轻量字段；摘要与封面进详情表。
    await chrome.storage.local.set(ItemStore.writePatch(items, loaded.details));

    return { ok: true, item: normalized, updated: false, duplicated: false };
  });
  if (!options.silent && !saved.duplicated) {
    await showActionFeedback("✓", "#111111", 1600);
  }
  return saved;
}

// ── 一键收藏所有标签 ────────────────────────────────────────
// 入口：快捷键 Alt+Shift+1 或右键菜单。
// 默认先在当前网页里弹出「选择项目」浮层，选好项目后再真正开始收藏，
// 这样收进来的文章直接归到对应项目，不用事后手动整理。
// 若在设置里关掉了「先选项目」，则直接用上次用过的项目开始收藏。
async function saveAllTabsInWindow(source = "shortcut") {
  // 每一步都记一笔：万一中途卡住或失败，去设置页就能看出停在哪一步。
  const stage = (patch) => recordDiag({ lastTrigger: source, lastStageAt: Date.now(), ...patch });

  try {
    await stage({ lastStage: STAGE.START, lastRunAt: Date.now() });

    const tabs = await chrome.tabs.query({ currentWindow: true });
    const targets = tabs.filter((tab) => isWebUrl(tab.url));
    await stage({ lastStage: STAGE.READ_TABS, lastTabCount: targets.length });

    if (!targets.length) {
      await recordDiag({
        lastStage: STAGE.NOTHING_TODO,
        lastAdded: 0,
        lastDuplicated: 0,
        lastEnriched: 0,
        lastDegraded: 0,
        lastError: "当前窗口没有可添加的网页",
        lastErrorAt: Date.now(),
        lastResultAt: Date.now()
      });
      await showActionError();
      return { ok: false, added: 0, duplicated: 0 };
    }

    const activeTab = tabs.find((tab) => tab.active) || targets[0];
    const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
    const savedProject = (await chrome.storage.local.get(LAST_PROJECT_KEY))[LAST_PROJECT_KEY] || "";
    // 上次用过的项目可能已经被删掉了：先校验一次，
    // 免得拿一个不存在的 id 去收藏、或在浮层里默认选中一个已经没了的项目。
    const remembered = await resolveProject(savedProject);

    // 这一批里有多少个网页已经收藏过？
    // 用来在浮层里提前说清楚：「已收藏的会被一起搬过来」，免得用户以为重复的会被跳过、
    // 回头还得手动整理一遍。（同一篇在多个标签页里只算一个：先按「同一篇文章」
    // 认出是哪条收藏，再按收藏 id 去重。）
    const storedItems = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || [];
    const savedCount = countAlreadySaved(storedItems, targets);

    // 用户关掉了「先选项目」：直接用上次用过的项目开始。
    if (settings.askFolderOnBatch === false) {
      await stage({ lastStage: STAGE.START_SAVE });
      return runBatchSave({
        tabs: targets,
        source,
        notifyTabId: activeTab?.id,
        projectId: remembered.id,
        projectName: remembered.name
      });
    }

    await stage({ lastStage: STAGE.WAITING_PICKER, lastTabCount: targets.length });
    return askFolderThenSave({ tabs: targets, source, activeTab, savedCount, remembered });
  } catch (error) {
    await recordDiag({
      lastStage: STAGE.FAILED,
      lastError: String(error?.message || error),
      lastErrorAt: Date.now()
    }).catch(() => {});
    await showActionError();
    return { ok: false, added: 0, duplicated: 0 };
  }
}

// 设置里「收藏单篇前先选项目」有没有打开。
// 默认关：旧设置里没有主动开启标记时直接收进「等待整理」。
async function shouldAskFolderForSingle() {
  const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return settings.askFolderOnSingle === true && settings.askFolderOnSingleOptIn === true;
}

// 把这一批标签页暂存起来，弹出「选项目」浮层，等用户选好再真正收藏。
// 单篇收藏和整窗收藏共用这一段，所以两条路径的体验完全一致：
// 都是先选项目 → 再抓取收藏 → 已收藏过的会被搬进所选项目。
async function askFolderThenSave({ tabs, source = "shortcut", activeTab = null, savedCount = 0, remembered = null }) {
  const targets = tabs || [];
  const last = remembered || (await resolveProject((await chrome.storage.local.get(LAST_PROJECT_KEY))[LAST_PROJECT_KEY] || ""));

  // 一批标签页只属于一个窗口：两个窗口先后触发时各写各的槽，谁也不覆盖谁。
  // 写入前顺手清掉过期批次（长期没人点的浮层不该一直占着 session）。
  const batchWindowId = activeTab?.windowId ?? targets[0]?.windowId ?? null;
  // 同一个窗口里再按一次快捷键会把槽位换成新批次，而旧浮层还留在网页上。
  // 每一批带一个令牌，确认 / 取消时带回来核对——否则在旧浮层上点「收藏」，
  // 收藏的是新那一批标签页（还会进到旧浮层上选的项目里）。
  const token = newBatchToken();
  await readPendingBatches();
  await chrome.storage.session.set({
    [pendingKeyFor(batchWindowId)]: {
      createdAt: Date.now(),
      token,
      source,
      windowId: batchWindowId,
      notifyTabId: activeTab?.id ?? null,
      projectId: last.id || "",
      savedCount,
      tabs: targets.map((tab) => ({
        id: tab.id,
        url: tab.url,
        title: tab.title || tab.url,
        favIconUrl: tab.favIconUrl || "",
        discarded: !!tab.discarded,
        status: tab.status || "",
        windowId: tab.windowId
      }))
    }
  });

  // 选择项目只允许使用网页内浮层，不再创建任何独立窗口。
  // 首次注入可能正撞上页面跳转，短暂等一下再重试一次；共享 UI 会先移除旧宿主，
  // 因此即使第一次稍后恢复，页面上最终也只会保留一个浮层。
  const pickerPayload = { tabs: targets, projectId: last.id, savedCount, token };
  let shown = await showPickerOverlay(activeTab, pickerPayload);
  if (!shown && activeTab?.id && isWebUrl(activeTab.url)) {
    await new Promise((resolve) => setTimeout(resolve, 180));
    shown = await showPickerOverlay(activeTab, pickerPayload);
  }
  if (!shown) {
    // 浮层没打开，这批标签页就没有人能确认。留在 session 里只会占着槽位十分钟，
    // 期间旧页面若还留着更早的浮层，甚至能拿它去确认这一次的批次。
    try { await chrome.storage.session.remove(pendingKeyFor(batchWindowId)); } catch { /* 清理失败不影响报错 */ }
    const en = await usesEnglish();
    const message = isWebUrl(activeTab?.url)
      ? (en ? "Couldn’t open the project picker. Wait for the page to finish loading and try again." : "没能打开项目选择框，请等页面加载完成后再试")
      : (en ? "The project picker can’t open on this page. Switch to a regular web page and try again." : "当前页面不支持网页内选择框，请切到普通网页后再试");
    await recordDiag({
      lastStage: STAGE.PICKER_NOT_OPEN,
      lastStageAt: Date.now(),
      lastError: message,
      lastErrorAt: Date.now()
    });
    // 能注入提示时沿用收藏通知药丸；连提示也注入不了时才用工具栏角标示警。
    const explained = activeTab?.id && isWebUrl(activeTab.url)
      ? await withTimeout(
          showPagePills(activeTab.id, [{ text: message, kind: "skip" }]).then(() => true),
          900,
          false
        )
      : false;
    if (!explained) await showActionError();
    return { ok: false, pending: false, tabCount: targets.length, error: message };
  }
  return { ok: true, pending: true, tabCount: targets.length };
}

// 真正执行「一篇一篇收藏」。
// 处理方式：**一篇一篇来**（顺序执行），而不是同时开好几个。原因有三：
//  1. 同时抓取多个页面会互相抢资源，有的页面还没渲染完就被读取，封面/摘要就会抓不到；
//  2. 顺序处理可以「完成一篇就立刻通知一篇」，进度马上看得见，感知上快得多；
//  3. 某一篇卡住（未加载完、被冻结）只影响它自己，不会拖住后面的标签。
// 与单篇收藏一样抓取标题 / 摘要 / 封面 / 图标；不抓取正文；已收藏过的网址自动去重。
async function runBatchSave({ tabs, source = "shortcut", notifyTabId = null, projectId = null, projectName = "" }) {
  const en = await usesEnglish();
  // 每一步都记一笔：万一中途卡住或失败，去设置页就能看出停在哪一步。
  const stage = (patch) => recordDiag({ lastTrigger: source, lastStageAt: Date.now(), ...patch });
  // 通知统一发到「按下快捷键那一刻的活动标签页」——因为选择项目的小窗口会抢走焦点，
  // 此时「当前活动标签页」已经变成那个弹窗了。
  const notify = (text, kind = "") => notifyTab(notifyTabId, text, kind);
  // 这一批要存进哪个项目（用于提示文案）。
  const folderLabel = projectName || (en ? "Inbox" : "等待整理");
  // 只收一篇时（设置里打开了「收藏单篇前先选项目」）提示从简：
  // 跟以前「一键收藏」一样只弹一条结果，不再多出「开始收藏」「全部完成」两条。
  const single = (tabs || []).length === 1;
  // 界面进度条的这次批次号。放在 try 外面，catch 里才能收尾。
  let progressId = null;

  try {
    const targets = tabs || [];
    if (!targets.length) {
      await recordDiag({
        lastStage: STAGE.NOTHING_TODO,
        lastError: "这一批里没有可添加的网页",
        lastErrorAt: Date.now(),
        lastResultAt: Date.now()
      });
      await showActionError();
      return { ok: false, added: 0, duplicated: 0 };
    }

    // 用上一条新增记录定位插入处，保持标签顺序，同时保留期间的新收藏。
    const base = Date.now();
    // 整批共用一个批次号：循环外生成，新建与重复命中的条目都归进这一批。
    const batchId = newBatchId();
    let previousAddedId = null;
    let added = 0;
    let duplicated = 0;
    let movedCount = 0;
    let enriched = 0;
    let degraded = 0;

    // 收多篇时才播报「开始」；收一篇时静悄悄抓，最后只弹一条结果提示。
    if (!single) await notify(en ? `Adding ${targets.length} tabs → ${folderLabel}` : `开始添加 ${targets.length} 个标签页 → ${folderLabel}`);

    // 界面上的进度从「真正开始逐篇抓取」算起：前面选项目那段时间是用户在思考，
    // 进度条一直转着只会让人以为卡住了。
    progressId = await beginSaveProgress(targets.length, targets[0]?.title || "");

    for (let i = 0; i < targets.length; i += 1) {
      const tab = targets[i];
      // 每篇开始抓取前先把「正在处理第几篇」推给界面：整窗收藏十几篇时，
      // 光靠网页上的药丸看不出还剩多少。
      updateSaveProgress(progressId, { phase: "extract", done: i, label: tab.title || tab.url || "" });
      await stage({
        lastStage: STAGE.SAVING,
        lastProgress: `${i + 1}/${targets.length}`,
        lastAdded: added,
        lastDuplicated: duplicated
      });

      // ① 抓取这一篇的标题 / 摘要 / 封面 / 图标（最多等 3 秒）。
      const meta = await extractTabMetadata(tab);

      // 单篇收藏时记一笔封面来源，设置页的「最近一次抓取来源」才不会断更。
      if (single) {
        await recordDiag({
          lastCoverFrom: meta.imageFrom || "none",
          lastTitleFrom: meta.titleFrom || "none",
          lastCoverTitle: String(meta.title || "").slice(0, 60),
          lastCoverAt: Date.now()
        });
      }

      const saved = await queueItemWrite(async () => {
        const loaded = await ItemStore.load(chrome.storage.local);
        const items = loaded.items;
        const existingIndex = findSameArticleIndex(items, { url: meta.url, title: meta.title });
        if (existingIndex >= 0) {
          const existing = items[existingIndex];
          // 和单篇收藏同一条规则：命中回收站条目就捞回来，别让它继续 invisible。
          const restored = await reviveTrashedItem(existing);
          const beforeTitle = existing.title;
          const refreshed = mergeDuplicateMetadata(existing, meta);
          const remembered = existing.title !== beforeTitle ? rememberTitleBeforeReplace(existing, beforeTitle) : false;
          const backfilled = backfillTitleAtSave(existing, meta);
          const target = projectId || null;
          const moved = (existing.projectId || null) !== target;
          if (moved) existing.projectId = target;
          existing.batchId = batchId;
          // 捞回、归批本身就改了数据，必须落盘；否则下一条/别的视图看到的还是旧样子。
          await chrome.storage.local.set(ItemStore.writePatch(items, loaded.details));
          return { record: existing, duplicated: true, refreshed, moved, restored };
        }
        const record = {
          id: crypto.randomUUID(),
          title: recordTitle(meta.title, meta.url),
          // 和单篇收藏一致：把「添加这一刻的网页标题」另存一份，
          // 供以后网址变了（参数/路由/跳转）还能认出浏览器里那个标签页。
          // 取的是**抢救前**的页面标题：服务端兜底换掉的只是 title，快照保持原样。
          titleAtSave: recordTitle(snapshotTitleOf(meta) || meta.title, meta.url),
          description: meta.description && !looksMojibake(meta.description) ? meta.description : "暂无摘要",
          image: meta.image || "",
          favicon: meta.favicon || "",
          source: meta.source || safeHostname(meta.url),
          projectId,
          url: meta.url,
          savedAt: base - i,
          batchId,
          status: "unread"
        };
        const previousIndex = previousAddedId ? items.findIndex((entry) => entry.id === previousAddedId) : -1;
        items.splice(previousIndex + 1, 0, record);
        await chrome.storage.local.set(ItemStore.writePatch(items, loaded.details));
        return { record, duplicated: false };
      });
      const { record, refreshed, moved, restored } = saved;
      // 这一篇已经落库，进度往前挪一格。重复的也算「处理完了」——
      // 界面上要反映的是「还剩几篇没看完」，不是「新增了几篇」。
      updateSaveProgress(progressId, { phase: "save", done: i + 1, label: pillTitle(record.title) });
      if (saved.duplicated && !restored) {
        duplicated += 1;
        if (isIncomplete(record)) degraded += 1;
        if (refreshed || moved) {
          if (refreshed) enriched += 1;
          if (moved) movedCount += 1;
          const title = pillTitle(record.title || meta.title);
          const text = moved
            ? (en
              ? (refreshed ? `Moved to “${folderLabel}” and updated: ${title}` : `Moved to “${folderLabel}”: ${title}`)
              : (refreshed ? `已移到「${folderLabel}」并更新信息：${title}` : `已移到「${folderLabel}」：${title}`))
            : (en ? `Details updated: ${title}` : `已更新信息：${title}`);
          await notify(text, moved ? "move" : "");
        } else {
          await notify(en ? `Already added: ${pillTitle(meta.title)}` : `已添加过：${pillTitle(meta.title)}`, "skip");
        }
        continue;
      }
      previousAddedId = record.id;

      added += 1;
      if (isIncomplete(record)) degraded += 1;
      // ③ 成功一篇就通知一篇，并顺手更新角标数字（切到别的标签页也看得到进度）。
      await showActionFeedback(`+${added}`, "#2f9e44", 2600);
      await notify(restored
        ? (en ? `Restored from trash: ${pillTitle(record.title)}` : `已从回收站恢复：${pillTitle(record.title)}`)
        : (en ? `Added: ${pillTitle(record.title)}` : `已添加：${pillTitle(record.title)}`));
    }

    // 收尾：角标停一会儿再清掉，页面上再补一条总结。
    await showActionFeedback(added > 0 ? `+${added}` : "✓", added > 0 ? "#2f9e44" : "#111111", 2600);

    // 收尾总结：把「新收进来的」和「已收藏过、这次搬了家 / 本来就在这儿」的都说清楚。
    const summary = (() => {
      if (added > 0) {
        const parts = [en ? `${added} added` : `新增 ${added} 篇`];
        if (movedCount > 0) parts.push(en ? `${movedCount} existing pages moved to “${folderLabel}”` : `${movedCount} 篇已添加网页移入「${folderLabel}」`);
        const stayed = duplicated - movedCount;
        if (stayed > 0) parts.push(en ? `${stayed} already in “${folderLabel}”` : `${stayed} 篇本来就在「${folderLabel}」`);
        return en ? `Done: ${parts.join(" · ")}` : `全部完成：${parts.join("，")}`;
      }
      if (movedCount > 0) return en ? `Done: moved ${movedCount} existing pages to “${folderLabel}”` : `全部完成：把 ${movedCount} 篇已添加网页移入「${folderLabel}」`;
      if (enriched > 0) return en ? `Done: updated ${enriched} pages` : `全部完成：更新了 ${enriched} 篇的信息`;
      return en ? "All of these pages were already added" : "这些网页都已经添加过了";
    })();
    // 收一篇时结果已经在上面那条提示里说清楚了，不再重复播报总结。
    if (!single) {
      await notify(summary);
      if (degraded > 0) {
        await notify(en ? `${degraded} saves have no cover or summary` : `有 ${degraded} 篇没有封面或摘要`, "skip");
      }
    }

    await stage({
      lastStage: STAGE.DONE,
      lastAdded: added,
      lastDuplicated: duplicated,
      lastMoved: movedCount,
      lastEnriched: enriched,
      lastDegraded: degraded,
      lastError: "",
      lastResultAt: Date.now()
    });
    await finishSaveProgress(progressId, { ok: true, added, duplicated, moved: movedCount, enriched, degraded });
    return { ok: true, added, duplicated, moved: movedCount, enriched, degraded };
  } catch (error) {
    // 任何一步抛错都要留下痕迹，避免再次出现「按了没反应、也不知道为什么」。
    await recordDiag({
      lastStage: STAGE.FAILED,
      lastError: String(error?.message || error),
      lastErrorAt: Date.now()
    }).catch(() => {});
    await showActionError();
    await finishSaveProgress(progressId, { ok: false, error: String(error?.message || error) });
    return { ok: false, added: 0, duplicated: 0 };
  }
}

// ── 网页内的「选择项目」浮层 ──────────────────────────────
// 在用户当前所在的网页里直接弹出一个居中浮层（不新开窗口），选好项目再开始收藏。
// 内容全部放在 Shadow DOM 里，页面自身的 CSS 影响不到它，所以视觉可以和扩展界面
// 完全保持一致（同一套圆角、阴影、渐变按钮、深色模式）。
// 页面正在跳转、冻结或渲染进程短暂无响应时，executeScript 可能一直不返回。
// 选项目浮层不能跟着无限等待：到点就交回 false，让调用方重试网页内浮层。
const PICKER_INJECT_TIMEOUT_MS = 1600;
const PICKER_VERIFY_TIMEOUT_MS = 700;
const pickerRunByTab = new Map();

async function showPickerOverlay(tab, payload) {
  if (!tab?.id || !isWebUrl(tab.url)) return false;
  const previousRun = pickerRunByTab.get(tab.id) || 0;
  // 用时间戳而不是「内存计数器 +1」：service worker 被回收后 Map 会清零，
  // 页面侧残留的 __laterOnPickerRunId 却还在。若从 1 重新数，下一次浮层的
  // payload 会被页面当成「旧 run」拒收，浮层就再也打不开。
  const runId = Math.max(Date.now(), previousRun + 1);
  pickerRunByTab.set(tab.id, runId);
  try {
    const stored = await chrome.storage.local.get([PROJECTS_KEY, SETTINGS_KEY, COVERS_KEY]);
    const projects = stored[PROJECTS_KEY] || [];
    // 项目封面要取「这个项目里第一篇有图的收藏」，图在详情键里，所以读完整的。
    const items = (await ItemStore.load(chrome.storage.local)).items;
    const settings = stored[SETTINGS_KEY] || {};
    const covers = stored[COVERS_KEY] || {};

    // 每个项目下已有多少篇：给用户一个参考。回收站里的不算。
    const counts = new Map();
    let unfiled = 0;
    for (const item of items) {
      if (item.deletedAt) continue;
      if (item.projectId) counts.set(item.projectId, (counts.get(item.projectId) || 0) + 1);
      else unfiled += 1;
    }
    // 项目的封面：优先用用户「编辑项目」时上传的自定义封面（data URL，离线也能显示），
    // 没有才取该项目里第一篇「有图」的收藏。浮层里每行左侧就显示这张缩略图——
    // 和全屏左侧栏项目行是同一套逻辑（library.js 的 projectCoverFor），两处永远一致。
    const coverFor = (projectId) => {
      const project = projects.find((p) => p.id === projectId);
      if (project?.cover) return project.cover;
      const inProject = items.filter((it) => !it.deletedAt && (it.projectId || "") === projectId);
      for (const it of inProject) {
        // 条目上存的是 local://<id> 指针，真正的图在 covers 里；老数据可能还是 data: / 远程 URL。
        if (it.id && covers[it.id]) return covers[it.id];
        const image = typeof it.image === "string" ? it.image : "";
        if (image.startsWith("local://")) {
          const data = covers[image.slice(8)];
          if (data) return data;
        } else if (image) {
          return image;
        }
      }
      return null;
    };
    const folders = [
      { id: "", name: settings.language === "en" ? "Inbox" : "等待整理", count: unfiled, cover: coverFor("") },
      ...projects.filter((project) => !project.archived).map((project) => ({ id: project.id, name: project.name, count: counts.get(project.id) || 0, cover: coverFor(project.id) }))
    ];

    // 默认选中上次用过的项目；它如果已被删掉就退回「待整理」。
    let selected = payload?.projectId || "";
    if (selected && !folders.some((folder) => folder.id === selected)) selected = "";

    const pickerPayload = {
      theme: settings.theme || "light",
      language: settings.language === "en" ? "en" : "zh-CN",
      // 令牌原样带进网页，确认 / 取消时跟随消息回来（见 askFolderThenSave）。
      token: payload?.token || "",
      selected,
      savedCount: payload?.savedCount || 0,
      folders,
      pages: (payload?.tabs || []).map((entry) => ({ title: entry.title || entry.url, url: entry.url }))
    };
    // files 注入不能直接带 args：先把很小的配置放进一个一次性 JSON 节点，
    // 再执行真正的 UI 文件。用 DOM 传递比依赖两次注入共享全局变量更稳。
    // 配置节点和 UI 文件可以并行注入：content-folder-picker.js 会监听配置就绪事件，
    // 即使两条注入的先后顺序不同，也能在两者都到位后立即打开浮层。
    const [payloadInjected, uiInjected] = await Promise.all([
      withTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (value, id) => {
            const previous = Number(globalThis.__laterOnPickerRunId || 0);
            if (previous > id) return;
            globalThis.__laterOnPickerRunId = id;
            const nodeId = "lateron-picker-payload-data";
            document.getElementById(nodeId)?.remove();
            const node = document.createElement("script");
            node.id = nodeId;
            node.type = "application/json";
            node.textContent = JSON.stringify(value);
            document.documentElement.appendChild(node);
            document.dispatchEvent(new CustomEvent("lateron-picker-payload-ready"));
          },
          args: [pickerPayload, runId]
        }),
        PICKER_INJECT_TIMEOUT_MS,
        null
      ),
      withTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          // picker-ui.js 先注入（提供 window.openFolderPicker），content-folder-picker.js 再调用它。
          files: ["picker-ui.js", "content-folder-picker.js"]
        }),
        PICKER_INJECT_TIMEOUT_MS,
        null
      )
    ]);
    if (!Array.isArray(uiInjected)) return false;
    if (!Array.isArray(payloadInjected)) return false;
    if (pickerRunByTab.get(tab.id) !== runId) return false;

    // executeScript 成功只代表文件执行完，不代表浮层一定留在页面上。
    // 页面恰好导航、DOM 被站点重建、共享 UI 初始化失败时，主动确认宿主确实存在；
    // 看不到就返回 false，由调用方再尝试一次同一种网页内浮层。
    const verified = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => !!document.getElementById("lateron-folder-picker")?.shadowRoot
      }),
      PICKER_VERIFY_TIMEOUT_MS,
      null
    );
    return Array.isArray(verified) && verified.some((entry) => entry?.result === true);
  } catch {
    // 页面受保护 / 权限不足 / 标签已关闭：返回失败，不创建其它形态的选择窗口。
    return false;
  }
}

// 新建项目（浮层和收藏库共用同一份数据，形状保持一致）。
async function createProject(name) {
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 28);
  if (!clean) return { ok: false, error: (await usesEnglish()) ? "Project name can’t be empty" : "项目名称不能为空" };

  // 浮层、收藏库、侧栏三处都会发 CREATE_PROJECT。两个不同名的项目同时新建时，
  // 各自读到的都是旧数组，后写的那个会把前一个覆盖掉。排进和收藏共用的写队列。
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get(PROJECTS_KEY);
    const projects = stored[PROJECTS_KEY] || [];
    // 同名项目不重复创建，直接选用已有那个，避免列表里出现两个「工作」。
    const existing = projects.find((project) => project.name === clean && !project.archived);
    if (existing) return { ok: true, project: existing, existed: true };

    const project = { id: crypto.randomUUID(), name: clean, createdAt: Date.now() };
    await chrome.storage.local.set({ [PROJECTS_KEY]: [...projects, project] });
    return { ok: true, project, existed: false };
  });
}

// 删项目：连带删掉「还在项目里」的收藏；已经进了回收站的不连坐，只摘掉失效的归属
// （它们只由用户手动清空，恢复分支本来也会清掉悬空 projectId）。
// 为什么放在后台写队列里：收藏库手里那份 items / projects 是页面内存里的快照，
// 直接拿它拼整表写回去，会把另一处刚收藏的条目连详情、封面一起抹掉（不可撤销的真删除）。
// 这里在读队列里重新读一遍存储再算，页面只管重新读回来画。
async function deleteProjectRecord(projectId) {
  if (typeof projectId !== "string" || !projectId) return { ok: false, error: "项目不存在" };
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([
      PROJECTS_KEY, STORAGE_KEY, COVERS_KEY, ORDER_KEY,
      ItemStore.DETAILS_KEY, CURRENT_ITEM_KEY, ACTIVE_PROJECT_KEY
    ]);
    const projects = stored[PROJECTS_KEY] || [];
    const project = projects.find((entry) => entry.id === projectId);
    if (!project) return { ok: false, error: "项目不存在" };

    const items = stored[STORAGE_KEY] || [];
    // 只数「还在项目里、没进回收站」的：确认框里报的数量和真正删掉的数量必须一致。
    const deletedIds = new Set(
      items.filter((item) => item.projectId === projectId && !item.deletedAt).map((item) => item.id)
    );
    const nextItems = items
      .filter((item) => !deletedIds.has(item.id))
      // 回收站里原本属于这个项目的条目：项目没了，归属也留不住，但条目本身要留着。
      .map((item) => (item.projectId === projectId ? { ...item, projectId: null } : item));

    const covers = {};
    for (const [itemId, data] of Object.entries(stored[COVERS_KEY] || {})) {
      if (!deletedIds.has(itemId)) covers[itemId] = data;
    }
    // 详情表同样只去掉真被删的那几条；回收站条目的摘要要留着，恢复后原样回来。
    const details = {};
    for (const [itemId, detail] of Object.entries(stored[ItemStore.DETAILS_KEY] || {})) {
      if (!deletedIds.has(itemId)) details[itemId] = detail;
    }
    const orders = {};
    for (const [scope, ids] of Object.entries(stored[ORDER_KEY] || {})) {
      if (scope === projectId) continue;
      orders[scope] = Array.isArray(ids) ? ids.filter((itemId) => !deletedIds.has(itemId)) : ids;
    }

    // 索引、详情、封面、顺序、项目列表、当前阅读标记、当前项目：一次 set 提交，没有中间态。
    const write = {
      [PROJECTS_KEY]: projects.filter((entry) => entry.id !== projectId),
      ...ItemStore.writePatch(nextItems, details),
      [COVERS_KEY]: covers,
      [ORDER_KEY]: orders
    };
    if (deletedIds.has(stored[CURRENT_ITEM_KEY])) write[CURRENT_ITEM_KEY] = null;
    if (stored[ACTIVE_PROJECT_KEY] === projectId) write[ACTIVE_PROJECT_KEY] = "all";
    await chrome.storage.local.set(write);
    return { ok: true, affected: deletedIds.size, name: project.name };
  });
}

// 导入备份：整表读改写必须和收藏、同步排在同一条队列里。
// 设置页直接写 storage 的话，会有一段「同步刚读完 → 导入写入 → 同步整表写回」的窗口，
// 导入的内容会被同步前的旧快照盖掉。这里在 queueItemWrite 内一次写完。
async function importBackup(parsed) {
  if (!parsed || !Array.isArray(parsed.items)) return { ok: false, error: "importInvalidData" };
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([PROJECTS_KEY, COVERS_KEY, ORDER_KEY, "laterOnReadingPositions"]);
    const { items: existingItems } = await ItemStore.load(chrome.storage.local);
    const merged = LaterOnBackupImport.mergeBackup({
      items: existingItems,
      laterOnProjects: stored[PROJECTS_KEY],
      laterOnCovers: stored[COVERS_KEY],
      laterOnOrder: stored[ORDER_KEY],
      laterOnReadingPositions: stored.laterOnReadingPositions
    }, parsed, normalizeUrl);
    await chrome.storage.local.set({
      ...ItemStore.writePatch(merged.items, {}),
      [PROJECTS_KEY]: merged.projects,
      [COVERS_KEY]: merged.covers,
      [ORDER_KEY]: merged.order,
      laterOnReadingPositions: merged.readingPositions
    });
    return { ok: true, total: merged.items.length, skipped: merged.skipped };
  });
}

// 清空所有收藏：同样排进写队列，并且一次 set 写完。
// 旧实现先 remove 封面/顺序/阅读位置、再 set 空列表，中间那半空状态会被同步
// 当成一次真实删除，多设备上看起来像「删了又删了一次」。
async function wipeAllItems() {
  return queueItemWrite(async () => {
    await chrome.storage.local.set({
      [ItemStore.INDEX_KEY]: [],
      [ItemStore.DETAILS_KEY]: {},
      [COVERS_KEY]: {},
      [ORDER_KEY]: {},
      laterOnReadingPositions: {}
    });
    await chrome.storage.local.remove(CURRENT_ITEM_KEY);
    return { ok: true };
  });
}

// 体积较大的网页执行代码已移到 content-folder-picker.js，仅在实际使用时注入目标网页。

// 读出所有还没过期的待确认批次，顺手把过期槽和旧版单键残留清掉。
// 用 get(null) 一次拿全，是为了让「按窗口找自己那一槽」和「全场只有一个时兜底」都能成立。
async function readPendingBatches() {
  const all = await chrome.storage.session.get(null);
  const live = [];
  const stale = [];
  for (const [key, value] of Object.entries(all || {})) {
    if (key !== PENDING_KEY && !key.startsWith(PENDING_PREFIX)) continue;
    const expired = Date.now() - (value?.createdAt || 0) > PENDING_TTL_MS;
    if (!value?.tabs?.length || expired) stale.push(key);
    else live.push({ key, batch: value });
  }
  // 逐个删而不是传数组：测试桩和真实 Chrome 都认单个 key。
  for (const key of stale) await chrome.storage.session.remove(key);
  return live;
}

// 从「这一批是谁的」角度挑出该处理的槽。
//  · 没带窗口信息（旧调用 / 测试桩）：只有全场恰好一个批次才敢认领，绝不乱挑。
//  · 带了窗口信息：只认自己那个槽；找不到就直接判无，不去碰别的窗口的批次。
//  · 带了批次令牌：还要求槽里的令牌一致。同一窗口再按一次快捷键会把槽换成新批次，
//    旧浮层若不带令牌核对，点「收藏」收的就是新那一批（还进到它上面选的项目里）。
//  · 唯一的例外是旧版单键 PENDING_KEY（没有窗口归属），扩展重载后旧浮层还在时用来收尾。
function pickPendingBatch(live, windowId, token = null) {
  // 带令牌：只认令牌相同的那一批。窗口信息拿不到时也用令牌认——令牌本身已经保证唯一，
  // 这比「全场只有一个批次才敢认领」更精确，也不会把别的窗口的批次认成自己的。
  if (token) {
    return live.find((entry) => entry.batch?.token === token
      && (windowId == null || entry.key === pendingKeyFor(windowId))) || null;
  }
  if (windowId == null) return live.length === 1 ? live[0] : null;
  const exact = live.find((entry) => entry.key === pendingKeyFor(windowId));
  if (exact) return exact;
  const legacy = live.find((entry) => entry.key === PENDING_KEY);
  return legacy && live.length === 1 ? legacy : null;
}

// 取出「等待选择项目」的那一批标签页，并记录用户选的项目。
// 返回 null 表示这个窗口没有待处理的批次（重复点击 / 已过期 / 点在了别的窗口）。
// 返回 { stale: true } 表示：这个槽里已经换成更新的一批了，这次点击属于被顶掉的旧浮层。
async function claimPendingBatch(projectId, windowId = null, token = null) {
  const live = await readPendingBatches();
  const picked = pickPendingBatch(live, windowId, token);
  if (!picked) {
    // 带令牌却挑不到自己的槽：同窗口的槽已经被新批次换了。绝不能顺手把新批次吃掉，
    // 也不能把「没有批次」当成同一种错——用户需要知道该去最新的那个浮层里确认。
    const superseded = !!token && windowId != null
      && live.some((entry) => entry.key === pendingKeyFor(windowId) && entry.batch?.token !== token);
    return superseded ? { stale: true } : null;
  }
  const pending = picked.batch;
  // 只删自己这一槽：其它窗口挂着的浮层不受影响，还能照常点确认。
  await chrome.storage.session.remove(picked.key);

  // 用户选的项目在这段时间里可能被删掉了（浮层最长会停留 10 分钟），
  // 这里再校验一次：不存在就退回「待整理」，不给收藏留下悬空的归属。
  const chosen = await resolveProject(projectId);

  if (chosen.id) await chrome.storage.local.set({ [LAST_PROJECT_KEY]: chosen.id });
  else await chrome.storage.local.remove(LAST_PROJECT_KEY);

  return {
    tabs: pending.tabs,
    source: pending.source || "shortcut",
    notifyTabId: pending.notifyTabId ?? null,
    projectId: chosen.id,
    projectName: chosen.name
  };
}

async function cancelPendingBatch(windowId = null, token = null) {
  const picked = pickPendingBatch(await readPendingBatches(), windowId, token);
  const had = !!picked;
  if (picked) await chrome.storage.session.remove(picked.key);
  if (had) await recordDiag({ lastStage: STAGE.CANCELLED, lastResultAt: Date.now() });
  return { ok: true, cancelled: had };
}

// 确认收藏：先回执（好让选项目的小窗口立刻关闭），再在后台继续一篇一篇地收藏。
async function confirmBatchSave(projectId, onAccepted, windowId = null, token = null) {
  const claimed = await claimPendingBatch(projectId, windowId, token);
  if (claimed?.stale) {
    return {
      ok: false,
      error: (await usesEnglish())
        ? "This window opened a newer picker — confirm in that one instead"
        : "这个窗口又开了一次选择框，这一批已被替换；请到最新的那个选择框里确认"
    };
  }
  if (!claimed) return { ok: false, error: (await usesEnglish()) ? "This batch has already been processed" : "这一批标签页已经处理过了" };
  if (typeof onAccepted === "function") onAccepted({ ok: true, tabCount: claimed.tabs.length });
  return runBatchSave(claimed);
}

// 把通知发到指定标签页；标签已关闭或不是普通网页时，退回「当前活动标签页」。
function notifyTab(tabId, text, kind = "") {
  if (tabId == null) return notifyOnActiveTab(text, kind);
  return chrome.tabs
    .get(tabId)
    .then((tab) => (tab?.id != null && isWebUrl(tab.url) ? showPagePills(tab.id, [{ text, kind }]) : notifyOnActiveTab(text, kind)))
    .catch(() => notifyOnActiveTab(text, kind));
}

// 在当前窗口的「活动标签页」上弹一条药丸通知。
// 若当前停在 Chrome 内部页面（新标签页 / 设置页等）无法注入，则只保留角标提示。
async function notifyOnActiveTab(text, kind = "") {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && isWebUrl(tab.url)) await showPagePills(tab.id, [{ text, kind }]);
  } catch {
    // 内部页面不允许注入，忽略即可。
  }
}

// 给 Promise 加超时：到点就返回兜底值，绝不让整个流程无限期卡住。
// executeScript 遇到卡死的页面（未加载完、被冻结、渲染进程无响应）可能长时间不返回，
// 批量场景下只要有标签卡住，整个「一键收藏」就会石沉大海（用户看到的就是「没反应」）。
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    promise.then(
      (value) => finish(value),
      () => finish(fallback)
    );
  });
}

// 读取单个标签页的标题 / 摘要 / 封面 / 图标。
// 顺序处理时每个标签最多等 3 秒（比原来并发时给得更宽松，尽量把封面/摘要抓全）；
// 超时就退回浏览器已有的信息（标题 + 图标），绝不拖住后面的标签。
const EXTRACT_TIMEOUT_MS = 3000;

// 供弹窗 / 侧栏调用：读取指定标签页的标题 / 摘要 / 封面 / 图标。
// 失败时返回 ok:false，调用方自己退回「标签页基础信息」。
async function extractTabMetadataById(tabId) {
  const en = await usesEnglish();
  if (!tabId) return { ok: false, error: en ? "Missing tab" : "缺少标签页" };
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tab = null;
  }
  if (!tab) return { ok: false, error: en ? "This tab couldn’t be found" : "找不到这个标签页" };
  if (!isWebUrl(tab.url)) return { ok: false, error: en ? "This page can’t be added. Open a regular web page and try again." : "这个页面无法添加，请打开一个普通网页后重试。" };
  const metadata = await extractTabMetadata(tab);
  return { ok: true, metadata: { ...metadata, url: tab.url } };
}

// ── 抖音：滑动切换视频后，先等 DOM「跟上」当前网址再抓 ──────────────
// 抖音是单页应用。实测站内切换视频时各信号的更新时间线（无头 Chrome，逐 100ms 采样）：
//   切换前  网址=76595  面板=76595  标题=第181集  封面=旧
//   +102ms  网址=96420  面板=76595 标题=第181集  封面=旧   ← 网址已换，面板还是上一条
//   +318ms  网址=96420  面板=96420 标题=第182集  封面=新   ← 全部对齐
// 也就是说「只有网址是瞬时正确的」，标题面板与封面滞后 0.15~0.3 秒（网络慢时更久）。
// 用户滑到下一条视频后立刻按快捷键，就会把上一条的标题和封面存进去——
// 这正是「刷新一下页面就好了」的原因（刷新时网址已指向新视频，重渲染后就对了）。
// 所以对抖音先等面板与网址对齐，最多等 1.5 秒；等不到就尽力而为，绝不无限期拖住。
const DOUYIN_SETTLE_MS = 1500;
const DOUYIN_POLL_MS = 100;

function isDouyinUrl(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)douyin\.com$/.test(host) || /(^|\.)iesdouyin\.com$/.test(host);
  } catch {
    return false;
  }
}

// 从网址里取当前视频 id。详情页是 /video/<id> 或 /note/<id>；
// 首页推荐流用 modal_id 参数承载「正在看哪一条」。
// 先验域名：否则任何网站的 /video/<数字> 都会被当成抖音视频 id（那样很危险）。
function douyinVideoIdFromUrl(url) {
  if (!isDouyinUrl(url)) return "";
  const text = String(url || "");
  const matched =
    /\/video\/(\d{10,})/.exec(text) ||
    /\/note\/(\d{10,})/.exec(text) ||
    /[?&]modal_id=(\d{10,})/.exec(text) ||
    /[?&]vid=(\d{10,})/.exec(text);
  return matched ? matched[1] : "";
}

// 注入到页面里执行（必须自包含）：只读两个 id，判断「标题面板是否已经切到当前这条视频」。
// 面板上的 data-e2e-aweme-id 就是它对应的视频 id，拿它跟「网址里的 id / lark 元数据里的 id」
// 一比，就知道画面上的标题到底属于哪一条。
function probeDouyinFreshness() {
  const idOf = (value) => (String(value || "").match(/(\d{10,})/) || [])[1] || "";
  const panel = document.querySelector('[data-e2e="detail-video-info"]');
  const iframe = document.querySelector('meta[name="lark:url:video_iframe_url"]');
  return {
    urlId:
      (/\/video\/(\d{10,})/.exec(location.href) || [])[1] ||
      (/\/note\/(\d{10,})/.exec(location.href) || [])[1] ||
      (/[?&]modal_id=(\d{10,})/.exec(location.href) || [])[1] ||
      "",
    panelId: panel ? panel.getAttribute("data-e2e-aweme-id") || "" : "",
    larkId: iframe ? idOf(iframe.getAttribute("content")) : ""
  };
}

// 等「标题面板」切到当前网址所指向的那条视频。deadline 由调用方给，
// 这样「等待」和「等完再复核」共用同一份时间预算，不会叠加成好几秒。
async function settleDouyinDom(tab, deadline = Date.now() + DOUYIN_SETTLE_MS) {
  if (!isDouyinUrl(tab?.url)) return;
  if (!tab?.id || tab.discarded || tab.status === "unloaded") return;

  const urlId = douyinVideoIdFromUrl(tab.url);

  for (;;) {
    let probe;
    try {
      const out = await withTimeout(
        chrome.scripting.executeScript({ target: { tabId: tab.id }, func: probeDouyinFreshness }),
        900,
        null
      );
      probe = out?.[0]?.result;
    } catch {
      return; // 注入失败（受保护页面等）就直接放弃，交给后面的兜底逻辑。
    }
    // 面板没有 id 属性（或页面上根本没有面板）→ 无法校验，不浪费时间。
    if (!probe || !probe.panelId) return;

    // 网址里的 id 最权威；首页推荐流没有 id 时用 lark 元数据里的 id 兜底。
    const expected = urlId || probe.larkId;
    if (!expected || probe.panelId === expected) return; // 已对齐 → DOM 是新鲜的
    if (Date.now() >= deadline) return; // 等不到就尽力而为
    await new Promise((resolve) => setTimeout(resolve, DOUYIN_POLL_MS));
  }
}

// 一眼就能看出是「站点图标」而不是内容封面的图片地址。
// 用于两处：① 触发服务端兜底（见 refetchMetaFromServer）；② 允许重复收藏时
// 用真正的封面把存成图标的旧封面替换掉。
function isIconLikeImage(url) {
  if (!url) return false;
  try {
    const file = new URL(url).pathname.split("/").pop().toLowerCase();
    return /^(favicon|apple-touch-icon|icon|logo)[.\-_@]/.test(file) || /^(favicon|icon|logo)\./.test(file);
  } catch {
    return false;
  }
}

// ── 服务端 meta 兜底 ──────────────────────────────────────────────
// 场景（topbook.cc 实测）：这类站点点开文章是「弹窗」，网址靠 pushState 变化，
// head 里的 og 标签根本不会更新——页面里能看到的还是列表页那一套
// （og:image 是站点 icon、og:title 是首页标题）。但直接向服务器请求「当前网址」，
// 返回的 HTML 里却带着这篇内容正确的 og 标签（SSR 渲染）。
// 所以当「页面里抓到的明显是站点通用值」时，由 background 重新请求一次网址补救。
const SERVER_META_TIMEOUT_MS = 8000;

// ── 按站点自己的编码解码 HTML ─────────────────────────────────────
// Fetch 的 response.text() 永远按 UTF-8 解，不管响应头写了什么。GBK / Big5 的站点
// （52pojie.cn 就是 charset=gbk）整段中文会塌成「�ᰮ�ƽ�」，标题和摘要全成乱码。
// 所以这里自己读字节、自己解码：先认响应头 charset，再认文档开头的 <meta charset>，
// 最后才退回 UTF-8。
function charsetFromContentType(header) {
  const match = /charset\s*=\s*["']?([\w.:-]+)/i.exec(header || "");
  return match ? match[1].toLowerCase() : "";
}

// 只看前 4KB：编码声明必须在文档很靠前的位置才有意义（浏览器也是这么嗅探的）。
// 用 latin1 读这一段，是因为要读的只是 ASCII 的标签本身，不能先按 UTF-8 解一遍。
function charsetFromHtmlHead(bytes) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return meta ? meta[1].toLowerCase() : "";
}

// 浏览器不认的编码标签会让 TextDecoder 抛错，这里把常见别名换成标准名。
const CHARSET_ALIASES = {
  gb2312: "gbk",
  gb_2312: "gbk",
  "gb_2312-80": "gbk",
  "x-gbk": "gbk",
  cp936: "gbk",
  ms936: "gbk",
  "windows-936": "gbk",
  cp950: "big5",
  "x-x-big5": "big5"
};

function decodeHtmlBuffer(buffer, contentType) {
  const bytes = new Uint8Array(buffer);
  const declared = charsetFromContentType(contentType) || charsetFromHtmlHead(bytes);
  const label = CHARSET_ALIASES[declared] || declared;
  // 逐个候选试：声明可能是不认识的标签，也可能声明错了，最后一定有 UTF-8 兜底。
  for (const candidate of [label, "utf-8"]) {
    if (!candidate) continue;
    try {
      return new TextDecoder(candidate).decode(bytes);
    } catch {
      // 不认这个标签，换下一个
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

async function refetchMetaFromServer(url) {
  if (!/^https?:\/\//i.test(url || "")) return null;
  try {
    const response = await withTimeout(fetch(url, { credentials: "omit" }), SERVER_META_TIMEOUT_MS, null);
    if (!response || !response.ok) return null;
    const contentType = response.headers.get("content-type") || "";
    if (!/text\/html/i.test(contentType)) return null;
    // 读字节而不是 response.text()：后者固定按 UTF-8 解，GBK 站点会整段乱码。
    // og 标签都在文档头部，前 200KB 足够。
    const buffer = await withTimeout(response.arrayBuffer(), SERVER_META_TIMEOUT_MS, null);
    if (!buffer) return null;
    const html = decodeHtmlBuffer(buffer, contentType);
    const head = html.slice(0, 200000);

    const decode = (text) =>
      (text || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&nbsp;/g, " ")
        .trim();

    // og 标签的属性顺序不固定（content 可能写在 property 前面），两种写法都试。
    const metaTag = (name) => {
      const forward = new RegExp(
        `<meta[^>]+(?:property|name)=["']${name}["'][^>]*?content=["']([^"']*)["']`,
        "i"
      ).exec(head);
      const reversed = new RegExp(
        `<meta[^>]+content=["']([^"']*)["'][^>]*?(?:property|name)=["']${name}["']`,
        "i"
      ).exec(head);
      return decode(forward?.[1] || reversed?.[1]);
    };
    const pageTitle = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]);

    // 相对地址（/img/cover.jpg）补全成绝对地址。
    const absolute = (value) => {
      if (!value) return "";
      try {
        return new URL(value, url).href;
      } catch {
        return value;
      }
    };

    return {
      title: metaTag("og:title") || metaTag("twitter:title") || pageTitle,
      description: metaTag("og:description") || metaTag("twitter:description") || metaTag("description"),
      image: absolute(
        metaTag("og:image") || metaTag("og:image:url") || metaTag("og:image:secure_url") || metaTag("twitter:image")
      )
    };
  } catch {
    return null;
  }
}

// 给「明显是站点通用值」的抓取结果做服务端兜底（说明见 refetchMetaFromServer）：
// 标题是标签页/文档标题兜底、或标题里混着站点名（首页 og:title 停在列表页的痕迹）、
// 或封面缺失/是站点图标时，重新请求一次网址，用服务器 HTML 里的 og 标签补齐。
// 原地修改并返回 result。
async function applyServerMetaRescue(result) {
  const titleIsWeak =
    looksMojibake(result.title) ||
    ["tab", "page-title", "none", "page", "meta-title"].includes(result.titleFrom) ||
    (result.titleFrom !== "dom-headline" && titleHasSiteNoise(result.title, result.source));
  const imageIsWeak = !result.image || isIconLikeImage(result.image);
  if (!titleIsWeak && !imageIsWeak) return result;

  const server = await refetchMetaFromServer(result.url);
  if (server) {
    const serverTitleUsable =
      !!server.title &&
      !looksMojibake(server.title) &&
      server.title !== result.title &&
      server.title.toLowerCase() !== String(result.source || "").toLowerCase();
    // 例外：页面自己给的是一个货真价实的标题，而服务器回的却是「视频去哪了呢」这种
    // 失效页提示——这时绝不能换。页面还开着的时候，那上面写的就是用户此刻看到的内容；
    // 服务器返回的已经是「现在的样子」了（B 站视频下架后就是这个走向）。
    const serverTitleIsGone = looksGoneTitle(server.title) && !looksGoneTitle(result.title);
    const pageTitleSolid = isSolidTitle(result.title, result.source);
    if (titleIsWeak && serverTitleUsable && !(serverTitleIsGone && pageTitleSolid)) {
      result.title = server.title;
      result.titleFrom = "server";
    }
    if (imageIsWeak && server.image && !isIconLikeImage(server.image)) {
      result.image = server.image;
      result.imageFrom = "server";
    }
    // 摘要同样只接受能读的：乱码摘要不如没有。
    if (result.description === "暂无摘要" && server.description && !looksMojibake(server.description)) {
      result.description = server.description;
    }
  }
  return result;
}

async function extractTabMetadata(tab) {
  const fallback = {
    title: tab.title || tab.url,
    titleFrom: "tab",
    // 「浏览器里此刻显示的标题」和「页面自己写明的标题」，都在抢救之前先留一份。
    // 标题可能被服务端兜底换掉（见 applyServerMetaRescue），换掉之后这两份仍然保留，
    // 用来告诉用户「你当初看到的是哪一条」。
    pageTitle: (tab.title || "").trim(),
    browserTitle: (tab.title || "").trim(),
    description: "暂无摘要",
    image: "",
    imageFrom: "none",
    favicon: tab.favIconUrl || "",
    source: safeHostname(tab.url),
    url: tab.url
  };

  // 休眠（内存被回收）或从未加载过的标签，注入脚本注定要等到超时，
  // 这种情况直接用浏览器已有的标题和图标，省下几秒白等。
  // 就算注入失败，服务端兜底也还能补救（弹窗类站点的标签页标题同样是错的）。
  if (tab.discarded || tab.status === "unloaded") return applyServerMetaRescue(fallback);

  // 抖音滑动切换视频后，标题面板与封面会滞后于网址；先等它对齐，否则会抓到上一条视频。
  // 等待 + 事后复核共用同一个截止时间，所以最多只耽搁 DOUYIN_SETTLE_MS。
  const expectedId = isDouyinUrl(tab.url) ? douyinVideoIdFromUrl(tab.url) : "";
  const deadline = Date.now() + DOUYIN_SETTLE_MS;
  if (isDouyinUrl(tab.url)) await settleDouyinDom(tab, deadline);

  for (;;) {
    const data = await readTabMetadata(tab);
    if (!data) return applyServerMetaRescue(fallback);

    // 复核：提取脚本会回报它实际读到的视频 id（面板上的那个）。
    // 跟网址一对，就知道读到的标题/封面是不是这条视频的。对不上就趁剩下的时间再读一次。
    if (expectedId && data.videoId && data.videoId !== expectedId && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, DOUYIN_POLL_MS));
      continue;
    }

    // 页面上抓到的标题由浏览器解码，正常情况下一定是好的；万一站点把字节流写坏、
    // 或者抓到的是别的页面的残值，就退回标签页标题（那个来自 Chrome 自身，最可靠）。
    const cleanTitle = data.title && !looksMojibake(data.title) ? data.title : "";
    const cleanDescription = data.description && !looksMojibake(data.description) ? data.description : "";
    const result = {
      title: cleanTitle || fallback.title,
      titleFrom: cleanTitle ? data.titleFrom || "page" : "tab",
      // 抢救前的标题快照：页面里读到的那一条（没读到就用标签页标题）。
      pageTitle: cleanTitle || fallback.pageTitle,
      browserTitle: (tab.title || "").trim(),
      description: cleanDescription || fallback.description,
      image: data.image || "",
      imageFrom: data.imageFrom || "none",
      favicon: data.favicon || fallback.favicon,
      source: data.source || fallback.source,
      url: tab.url
    };
    return applyServerMetaRescue(result);
  }
}

// 往页面注入一次提取脚本，拿回原始结果（注入失败或超时都返回 null）。
async function readTabMetadata(tab) {
  try {
    const injection = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content-metadata.js"]
      }),
      EXTRACT_TIMEOUT_MS,
      null
    );
    return injection?.[0]?.result || null;
  } catch {
    return null;
  }
}

// 一次性迁移清理：1.14.0 起不再保存网页正文，把旧版本可能残留的
// contentHtml / wordCount / byline 字段从已有收藏上移除，释放本地空间。
async function cleanupLegacyContent() {
  const result = await chrome.storage.local.get([STORAGE_KEY, ItemStore.DETAILS_KEY]);
  const items = result[STORAGE_KEY] || [];
  let changed = false;
  const cleaned = items.map((item) => {
    if (!("contentHtml" in item) && !("wordCount" in item) && !("byline" in item)) return item;
    const { contentHtml: _contentHtml, wordCount: _wordCount, byline: _byline, ...rest } = item;
    changed = true;
    return rest;
  });
  // 写回一定走 writePatch：indexOf 会把摘要 / 封面从索引里剥掉，必须同一次 set
  // 把它们落进详情表 —— 否则「清理旧正文」会顺手把老数据里的摘要一起删掉。
  if (changed) await chrome.storage.local.set(ItemStore.writePatch(cleaned, result[ItemStore.DETAILS_KEY]));
}

function safeHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "网页";
  }
}

function isWebUrl(url) {
  return /^https?:\/\//i.test(url || "");
}

async function openLibrary(context = null) {
  const baseUrl = chrome.runtime.getURL("library.html");
  const target = new URL(baseUrl);
  // 只有从侧栏明确点「展开全屏」时才携带现场；工具栏、快捷键等普通入口
  // 继续打开没有参数的首页，因此仍以「全部项目」作为默认落点。
  if (context?.source === "sidepanel") {
    target.searchParams.set("from", "sidepanel");
    if (context.projectId) target.searchParams.set("project", String(context.projectId));
    if (context.filter) target.searchParams.set("filter", String(context.filter));
    if (context.focusItemId) target.searchParams.set("focus", String(context.focusItemId));
  }
  const url = target.href;
  // 调用方所在窗口：侧栏会带上自己所在窗口的 id。没有就交给浏览器默认
  //（tabs.create 开在聚焦窗口），工具栏 / 地址栏入口本来就是人在前台操作。
  const targetWindowId = Number.isInteger(context?.windowId) ? context.windowId : null;
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => {
    const candidate = tab.url || tab.pendingUrl || "";
    return candidate === baseUrl || candidate.startsWith(`${baseUrl}?`) || candidate.startsWith(`${baseUrl}#`);
  });
  if (existing?.id) {
    const patch = { active: true };
    // 已经打开的收藏库也要接住侧栏当前现场；更新 URL 会让它重新初始化，
    // 比在两个页面之间额外维护一条临时消息链更可靠。
    if ((existing.url || existing.pendingUrl) !== url) patch.url = url;
    // 收藏库跟人走：人在 B 窗口的侧栏点「展开全屏」，库页就从 A 挪过来
    //（单实例不变，只挪窗口），而不是把焦点拽回 A——那会像「点了没反应」。
    let moved = false;
    if (targetWindowId != null && existing.windowId !== targetWindowId) {
      try {
        await chrome.tabs.move(existing.id, { windowId: targetWindowId, index: -1 });
        moved = true;
      } catch {
        // 目标窗口可能刚被关掉：回退到「聚焦库页所在窗口」。
      }
    }
    await chrome.tabs.update(existing.id, patch);
    const focusId = moved ? targetWindowId : (existing.windowId ?? targetWindowId);
    if (focusId != null) await chrome.windows.update(focusId, { focused: true }).catch(() => {});
  } else {
    await chrome.tabs.create(targetWindowId != null ? { url, windowId: targetWindowId } : { url });
  }
}

// 在网页里提取标题 / 摘要 / 封面 / 图标（会被注入到页面执行，必须自包含）。
// ⚠️ 性能红线：读 naturalWidth/Height 会触发布局重排，图片多的页面（信息流、图库）
// 若遍历全部图片会把主线程卡到几十秒，进而把整个批量收藏拖死。
// 所以这里一律「限量扫描」：图片最多看前 80 张，段落最多看前 200 个，够用就停。
//
// ⚠️ 单页应用（SPA）陷阱 —— 以 YouTube 为例（已实测确认）：
// 体积较大的网页执行代码已移到 content-metadata.js，仅在实际使用时注入目标网页。

// 体积较大的网页执行代码已移到 content-translation.js，仅在实际使用时注入目标网页。
