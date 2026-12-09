// 自检阶段标记（stage.*）与 fire-and-forget 写入兜底 ——
//  1) 后台 lastStage 存的是稳定键而不是中文原文（en 用户设置页不再看到中文）
//  2) i18n 两个语言里每个 stage.* 键都有译文，且译文不是键名本身
//  3) settings.js 显示侧对 stage.* 前缀走 t()，旧版本存的中文原文原样回显
//  4) 终端态键（stage.done / stage.failed）是等待逻辑认得的「跑完了」信号
//  5) 主题模块的异步读取失败不产生 Uncaught (in promise)
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");
const background = read("background.js");
const settingsSource = read("settings.js");
const i18nSource = read("i18n.js");

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${ok ? "" : "  → " + extra}`);
  if (!ok) failures += 1;
};

const STAGE_KEYS = [
  "stage.waitingPicker", "stage.start", "stage.readTabs", "stage.nothingTodo",
  "stage.startSave", "stage.failed", "stage.pickerNotOpen", "stage.saving",
  "stage.done", "stage.cancelled"
];

(async () => {
  // ── ① 后台存稳定键 ──
  console.log("\n── ① 后台存稳定键，不再存中文原文 ──");
  check("background 里不再有中文阶段字面量",
    !/lastStage:\s*"[^"]*[\u4e00-\u9fff]/.test(background),
    (background.match(/lastStage:\s*"[^"]*[\u4e00-\u9fff][^"]*"/g) || []).join(" | "));
  for (const key of STAGE_KEYS) {
    check(`阶段键 ${key} 在 STAGE 表里`, background.includes(`"${key}"`));
  }
  check("终端态（done/failed）有常量引用", /lastStage:\s*STAGE\.DONE/.test(background) && /lastStage:\s*STAGE\.FAILED/.test(background));

  // ── ② i18n 双语都有译文 ──
  console.log("\n── ② i18n 双语译文 ──");
  const dom = new JSDOM("<!doctype html><body></body></html>", { runScripts: "outside-only", url: "chrome-extension://lateron/settings.html" });
  const { window } = dom;
  window.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
  window.eval(i18nSource);
  const I18n = window.LaterOnI18n;
  await I18n.ready;
  for (const key of STAGE_KEYS) {
    const zh = I18n.t(key);
    check(`zh 有译文：${key}`, zh !== key && zh.length > 0, zh);
  }
  await I18n.setLanguage("en");
  for (const key of STAGE_KEYS) {
    const en = I18n.t(key);
    check(`en 有译文：${key}`, en !== key && en.length > 0 && !/[\u4e00-\u9fff]/.test(en), en);
  }
  await I18n.setLanguage("zh-CN");

  // ── ③ settings 显示侧映射 + 旧数据回显 ──
  console.log("\n── ③ settings 显示侧 ──");
  check("settings 对 stage.* 前缀走 t() 翻译", /startsWith\("stage\."\)\s*\?\s*t\(/.test(settingsSource));
  check("settings 对无前缀旧值原样回显（不强行猜）", /:\s*diag\.lastStage[,;]/.test(settingsSource));

  // ── ④ 主题模块读失败不留未处理 rejection ──
  console.log("\n── ④ theme 异步兜底 ──");
  const themeSource = read("theme.js");
  check("初始读取有 catch", /\.then\(\(settings\)\s*=>\s*applyTheme\(settings\.theme\)\)\.catch\(/.test(themeSource));
  check("系统主题变化的读取有 catch", /applyTheme\("system"\);\s*\}\)\.catch\(/.test(themeSource));

  console.log(failures ? `\n❌ 有 ${failures} 项没通过` : "\n🎉 全部通过");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
