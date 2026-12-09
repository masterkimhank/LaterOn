// 后台冷启动体积回归：网页内执行的大函数必须留在独立文件里，不能重新塞回 service worker。
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");
const background = read("background.js");
const metadata = read("content-metadata.js");
const translation = read("content-translation.js");
const picker = read("content-folder-picker.js");

assert.ok(!background.includes("function extractPageMetadataForShortcut"), "网页提取函数不应在后台冷启动时解析");
assert.ok(!background.includes("function togglePageTranslation"), "翻译函数不应在后台冷启动时解析");
assert.ok(!background.includes("function showFolderPickerOverlay"), "批量选择浮层不应在后台冷启动时解析");

// 体积怎么算：先归一换行再数字节。
// Windows 上 core.autocrlf=true 会把工作区的 LF 变成 CRLF，凭空多出约 1.7KB；
// 那是 checkout 的产物，不是真的把代码写胖了，拿它当超限依据会误报。
const backgroundBytes = Buffer.byteLength(background.replace(/\r\n/g, "\n"));
// 预算 80000 → 90000：1.69.0 的「添加时原标题」快照、1.70.0 的服务端 meta 编码嗅探
// （GBK / Big5 站点按站点自己的编码解码）都在这个文件里，加了约 6.8KB。
// 预算 90000 → 96000：1.71.0 起「收藏时看到的标题」要一直留着（titleAtSave 快照 +
// 失效页标题的识别与拦截），又加了约 3.9KB。
// 预算 96000 → 102000：同一篇文章认人（siteKey / titleKey / pathsAlike 三道判断、
// 四处调用点统一）与「索引 / 详情分开存」的读写改造，加了约 5.1KB。
// 预算 102000 → 110000：1.75.0 的「添加进度」——进度广播（含 GET_SAVE_PROGRESS 补票）、
// 串行化的图标绿点合成，又加了约 7.2KB；比前几次都肥，所以留了约 1KB 余量。
// 预算 110000 → 124000：检查更新（双来源兜底 + 状态机 + 角标基准态）与
// 「数据格式迁移先探测再问」两块接线加了约 10.7KB。
// 预算 124000 → 126000：待确认批次按窗口分槽加了约 1.2KB（改完只剩 956B 余量），
// 顺手给后续改动留出空间。
// 预算 126000 → 129000：回收站（软删除 / 恢复 / 彻底删除三分支 + 各处 deletedAt 过滤、
// 重新收藏时把条目从回收站捞回来）加了约 1.4KB。留 2.4KB 余量。
// 预算 129000 → 133000：导入备份 / 清空所有收藏从设置页搬进后台写队列
// （importBackup / wipeAllItems 两个整表操作，约 2.2KB）。这是修复「页面直接 set
// 绕过 queueItemWrite、和同步互相覆盖」必须付的冷启动成本，不是把网页函数搬回来。
// 预算 133000 → 140000：待确认批次加「批次令牌」——生成、写进槽位、跟浮层 payload
// 下发、确认 / 取消回传核对、被顶掉时给出可读理由（约 5.2KB；注释按本仓风格写全了
// 来龙去脉，代码本身不到 1KB）。仍然守住的底线是：网页内执行的大函数一律不许搬回来。
// 预算 140000 → 146000：自检阶段标记改稳定键（stage.*）——STAGE 常量表 + 13 处改键，
// 约 2.4KB，同样是注释为主；换来的是 en 用户设置页不再是中文原文。
assert.ok(backgroundBytes < 146000, `background.js 重新膨胀到 ${backgroundBytes} bytes`);

assert.ok(metadata.includes("function extractPageMetadataForShortcut"));
assert.ok(translation.includes("function togglePageTranslation"));
assert.ok(picker.includes("function showFolderPickerOverlay"));
assert.match(background, /files:\s*\["content-metadata\.js"\]/);
assert.match(background, /files:\s*\["content-translation\.js"\]/);
assert.match(background, /files:\s*\["picker-ui\.js",\s*"content-folder-picker\.js"\]/);
assert.match(picker, /function safeRuntimeMessage\(message\)/);
assert.match(picker, /try \{ return Promise\.resolve\(chrome\.runtime\.sendMessage\(message\)\)\.catch\(\(\) => null\); \}\s*catch \{ return Promise\.resolve\(null\); \}/);

console.log("PASS background 模块按需注入，冷启动脚本", backgroundBytes, "bytes");
