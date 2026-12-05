// 选项目浮层重复打开：旧实例必须真正关闭，不能只移除 DOM。
// 事故形态：连续点两张卡片的「所属项目」，旧浮层的 keydown 还挂在 window 上，
// 按一次回车会同时提交两次——轻则移动两遍，重则两次确认同一批标签页。
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const dom = new JSDOM("<!doctype html><html lang=\"zh-CN\"><body></body></html>", {
  runScripts: "outside-only",
  pretendToBeVisual: true,
  url: "chrome-extension://lateron/library.html"
});
const { window } = dom;
window.matchMedia = () => ({
  matches: false, addListener() {}, removeListener() {},
  addEventListener() {}, removeEventListener() {}
});
Object.defineProperty(window, "crypto", {
  configurable: true,
  value: { randomUUID: () => `test-${Math.random().toString(36).slice(2)}` }
});
window.eval(fs.readFileSync(path.join(ROOT, "picker-ui.js"), "utf8"));

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  → " + extra : ""}`);
  if (!ok) failures += 1;
};
const tick = (ms = 40) => new Promise((resolve) => window.setTimeout(resolve, ms));
const key = (name) => window.dispatchEvent(new window.KeyboardEvent("keydown", {
  key: name, bubbles: true, cancelable: true
}));
const folders = [{ id: "p1", name: "项目一", count: 0 }];

(async () => {
  console.log("── ① 连续打开两次，只按一次回车 ──");
  const picks = [];
  window.openFolderPicker({ folders, onPick: () => picks.push("第一次") });
  window.openFolderPicker({ folders, onPick: () => picks.push("第二次") });
  key("Enter");
  await tick();
  check("只提交一次", picks.length === 1, picks.join(","));
  check("提交的是最新那个浮层", picks[0] === "第二次", picks.join(","));
  check("页面上只剩一个浮层宿主",
    window.document.querySelectorAll("#lateron-folder-picker").length === 1,
    String(window.document.querySelectorAll("#lateron-folder-picker").length));

  console.log("\n── ② 关闭后再打开：Esc 不会误触发新浮层，也不会重复取消 ──");
  const actions = [];
  window.openFolderPicker({ folders, onPick: () => actions.push("旧-选"), onCancel: () => actions.push("旧-取消") });
  key("Escape");
  await tick();
  check("第一次 Esc 只取消一次", actions.filter((a) => a === "旧-取消").length === 1, actions.join(","));
  window.openFolderPicker({ folders, onPick: () => actions.push("新-选"), onCancel: () => actions.push("新-取消") });
  key("Escape");
  await tick();
  check("新浮层自己取消一次", actions.filter((a) => a === "新-取消").length === 1, actions.join(","));
  check("旧实例没有跟着再取消一次", actions.filter((a) => a === "旧-取消").length === 1, actions.join(","));
  check("整个过程没有误选", !actions.some((a) => a.endsWith("-选")), actions.join(","));

  console.log("\n── ③ 回车提交后自动关闭，再次打开仍只有一次回调 ──");
  const again = [];
  window.openFolderPicker({ folders, onPick: () => again.push("a") });
  key("Enter");
  await tick();
  window.openFolderPicker({ folders, onPick: () => again.push("b") });
  key("Enter");
  await tick();
  check("两次打开各自提交一次，共两次", again.join(",") === "a,b", again.join(","));

  console.log(failures ? `\n有 ${failures} 项失败` : "\n全部检查通过 🎉");
  process.exit(failures ? 1 : 0);
})();
