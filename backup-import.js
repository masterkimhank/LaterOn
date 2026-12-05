// 导入备份的纯数据合并。
//
// 为什么放在共享模块里、由后台执行：导入是一整张表的读-改-写。设置页自己
// `chrome.storage.local.set()` 会绕过 `queueItemWrite`，和同一时刻正在进行的
// WebDAV 提交互相覆盖——最坏的情况是刚导入的内容被同步写回旧的快照。
// 现在设置页只发一条消息，真正的读写由后台排进和收藏、同步共用的那条队列。
//
// 这里只做纯函数，不碰 chrome.*，方便单测。
(function () {
  "use strict";

  const objectOr = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

  // 和同步内核 webdav-sync-core.js 的 validValue 同一条规矩。缺了它，一个写坏的
  // deletedAt（比如 "oops"）能导进来，之后同步时整份数据被判脏、所有设备都不同步；
  // 界面上它还会因为真值判断被当成「已删」，活跃列表和回收站里都找不到。
  function isImportableItem(item) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id) return false;
    try {
      const url = new URL(item.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    } catch {
      return false;
    }
    if (item.deletedAt != null && !(Number.isSafeInteger(item.deletedAt) && item.deletedAt >= 0)) return false;
    return true;
  }

  // existing: { items, laterOnProjects, laterOnCovers, laterOnOrder, laterOnReadingPositions }
  // parsed:   备份文件 JSON（items 已由调用方确认是数组）
  // normalize: 网址归一化函数（和收藏去重共用同一套，避免两边算出不同的 key）
  function mergeBackup(existing, parsed, normalize) {
    const base = existing || {};
    const byUrl = new Map((Array.isArray(base.items) ? base.items : []).map((item) => [normalize(item.url), item]));
    let skipped = 0;
    for (const item of parsed.items) {
      if (!isImportableItem(item)) { skipped += 1; continue; }
      const key = normalize(item.url);
      if (!byUrl.has(key)) byUrl.set(key, item);
    }
    const mergedItems = [...byUrl.values()];

    const projects = new Map(
      (Array.isArray(base.laterOnProjects) ? base.laterOnProjects : []).map((project) => [project.id, project])
    );
    for (const project of Array.isArray(parsed.projects) ? parsed.projects : []) {
      if (project && typeof project.id === "string" && !projects.has(project.id)) projects.set(project.id, project);
    }

    return {
      items: mergedItems,
      projects: [...projects.values()],
      covers: { ...objectOr(base.laterOnCovers), ...objectOr(parsed.covers) },
      order: { ...objectOr(base.laterOnOrder), ...objectOr(parsed.order) },
      // 阅读位置：本机已有的优先——已经在读的那一篇不该被旧备份带回开头。
      readingPositions: { ...objectOr(parsed.readingPositions), ...objectOr(base.laterOnReadingPositions) },
      skipped
    };
  }

  globalThis.LaterOnBackupImport = { isImportableItem, mergeBackup };
})();
