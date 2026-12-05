// 导入备份的纯数据合并（backup-import.js）。
// 这张表现在由后台在 queueItemWrite 内一次写完，所以这里只验「合并算得对」：
// 网址去重、非法条目跳过、项目不重复、本机阅读位置优先。
const fs = require("fs");
const path = require("path");
require("../backup-import.js");
const { isImportableItem, mergeBackup } = globalThis.LaterOnBackupImport;

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const item = (id, patch = {}) => ({ id, url: `https://example.com/${id}`, title: `标题 ${id}`, ...patch });
const normalize = (url) => {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.host = parsed.host.replace(/^www\./, "");
    return parsed.toString().replace(/\/$/, "");
  } catch { return url; }
};

console.log("── ① 条目校验 ──");
check("正常 https 条目可导入", isImportableItem(item("a")));
check("缺 id 拒绝", !isImportableItem({ url: "https://example.com/x" }));
check("非 http(s) 协议拒绝", !isImportableItem(item("b", { url: "javascript:alert(1)" })));
check("坏网址拒绝", !isImportableItem(item("c", { url: "不是网址" })));
check("deletedAt 是字符串拒绝", !isImportableItem(item("d", { deletedAt: "oops" })));
check("deletedAt 是负整数拒绝", !isImportableItem(item("e", { deletedAt: -1 })));
check("deletedAt 是合法时间戳允许", isImportableItem(item("f", { deletedAt: 123 })));
check("deletedAt 缺省允许", isImportableItem(item("g")));

console.log("\n── ② 按网址去重，本机已有的赢 ──");
const existing = {
  items: [item("keep", { title: "本机的版本", url: "https://www.example.com/same" })],
  laterOnProjects: [{ id: "p1", name: "工作" }],
  laterOnCovers: { keep: "data:image/png;base64,AAA" },
  laterOnOrder: { all: ["keep"] },
  laterOnReadingPositions: { keep: 42 }
};
const parsed = {
  items: [
    item("dup", { title: "备份里的版本", url: "https://example.com/same" }),
    item("new", { title: "新来的" }),
    item("bad", { url: "ftp://example.com/x" })
  ],
  projects: [{ id: "p1", name: "备份里的工作" }, { id: "p2", name: "生活" }],
  covers: { new: "data:image/png;base64,BBB" },
  order: { all: ["new"] },
  readingPositions: { keep: 7, new: 3 }
};
const merged = mergeBackup(existing, parsed, normalize);
check("www / 无 www 视为同一网址，不重复",
  merged.items.filter((entry) => entry.url.includes("/same")).length === 1,
  String(merged.items.filter((entry) => entry.url.includes("/same")).length));
check("重复网址保留本机那条（本机优先）",
  merged.items.find((entry) => entry.url.includes("/same"))?.title === "本机的版本",
  merged.items.find((entry) => entry.url.includes("/same"))?.title);
check("新条目被加进来", merged.items.some((entry) => entry.id === "new"));
check("非法条目被跳过并计数", merged.skipped === 1, String(merged.skipped));
check("同 id 项目不重复创建", merged.projects.filter((project) => project.id === "p1").length === 1);
check("新项目被加进来", merged.projects.some((project) => project.id === "p2"));
check("封面合并", merged.covers.keep?.endsWith("AAA") && merged.covers.new?.endsWith("BBB"));
// 顺序是按视图分键存的（all / unfiled / 项目 id），同一个键以备份为准——沿用旧导入语义，
// 不把两个数组拼起来（拼接会造成重复 id）。
check("顺序按原有语义合并（同键以备份为准）",
  JSON.stringify(merged.order.all) === JSON.stringify(["new"]), JSON.stringify(merged.order.all));
check("阅读位置本机优先", merged.readingPositions.keep === 42, String(merged.readingPositions.keep));
check("备份里新增的阅读位置也保留", merged.readingPositions.new === 3, String(merged.readingPositions.new));

console.log("\n── ③ 手工改坏的文件不能把导入整个打断 ──");
const weird = mergeBackup(existing, {
  items: [item("ok")],
  projects: "不是数组",
  covers: ["不是对象"],
  order: null,
  readingPositions: 7
}, normalize);
check("projects 不是数组时忽略而不是崩", weird.projects.length === 1);
check("covers 形状不对时保留本机封面", weird.covers.keep?.endsWith("AAA"));
check("order 为 null 时保留本机顺序", Array.isArray(weird.order.all) && weird.order.all.includes("keep"));
check("readingPositions 形状不对时保留本机值", weird.readingPositions.keep === 42);
check("正常那条仍然导进来", weird.items.some((entry) => entry.id === "ok"));

console.log("\n── ④ 整表写必须走后台队列 ──");
// 合并算得再对，如果在设置页直接 set 整张表，仍会和正在进行的同步互相覆盖。
// 这两条是结构性回归：函数体里必须排进 queueItemWrite，页面不许再自己写。
{
  const bg = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  const settingsSrc = fs.readFileSync(path.join(__dirname, "..", "settings.js"), "utf8");
  const bodyOf = (name) => {
    const start = bg.indexOf(`async function ${name}`);
    const next = bg.indexOf("\nasync function ", start + 1);
    return start < 0 ? "" : bg.slice(start, next < 0 ? bg.length : next);
  };
  check("后台 importBackup 排进 queueItemWrite", bodyOf("importBackup").includes("queueItemWrite"));
  check("后台 wipeAllItems 排进 queueItemWrite", bodyOf("wipeAllItems").includes("queueItemWrite"));
  check("设置页不再自己整表写收藏", !/writePatch\(mergedItems/.test(settingsSrc));
  check("设置页通过消息导入 / 清空",
    /IMPORT_BACKUP/.test(settingsSrc) && /WIPE_ALL/.test(settingsSrc));
}

console.log(failures ? `\n有 ${failures} 项失败` : "\n全部检查通过 🎉");
process.exit(failures ? 1 : 0);
