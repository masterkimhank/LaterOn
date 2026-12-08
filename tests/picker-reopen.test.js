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
// 浮层挂在 shadow DOM 里（样式不被页面污染），所以按钮和文案都得从 shadowRoot 上找。
const pickerHost = () => window.document.getElementById("lateron-folder-picker");
const $p = (selector) => pickerHost()?.shadowRoot?.querySelector(selector) || null;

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

  console.log("\n── ④ onPick 回 ok:false 时留在浮层里说明原因 ──");
  // 事故形态：调用方失败后 return（没有返回值），浮层当成「成功」一并关掉，
  // 已经选好的项目和这次点击就都白做了，页面上一点反馈都没有。
  let failedCalls = 0;
  window.openFolderPicker({
    folders,
    onPick: () => { failedCalls += 1; return { ok: false }; }
  });
  $p(".lon-primary").click();
  // 关闭有 260ms 退场动画才真正移除宿主；等够再断言，否则「关掉了」也会看得见。
  await tick(320);
  check("失败时浮层没有关掉", !!pickerHost());
  // 断言具体文案，不只断言「非空」：summary 本来就有「共 1 个标签页…」的说明，
  // 只要不是空白，写坏了也能混过去（这轮的第一版断言就是这么假绿的）。
  check("提示换成了失败文案",
    ($p(".lon-summary")?.textContent || "").trim() === "操作失败，请重试。",
    $p(".lon-summary")?.textContent);
  check("确认按钮恢复可点（能再试一次）", $p(".lon-primary")?.disabled === false);
  check("只回调了一次", failedCalls === 1, String(failedCalls));
  key("Escape");
  await tick();

  console.log("\n── ⑤ 扩展重新加载后网页里残留的浮层：确认失败不能当成功 ──");
  // 事故形态：扩展重新加载 / 更新后，旧网页里的浮层还能点，但 chrome.runtime 已失效。
  // sendMessage 同步抛错被安全包装吞成 null，浮层于是安静地关掉——用户以为这一批收藏好了，
  // 实际一篇都没保存，也没有任何提示。
  window.chrome = {
    runtime: {
      sendMessage: () => { throw new Error("Extension context invalidated"); },
      getURL: () => ""
    }
  };
  const payloadNode = window.document.createElement("script");
  payloadNode.id = "lateron-picker-payload-data";
  payloadNode.type = "application/json";
  payloadNode.textContent = JSON.stringify({
    language: "zh-CN",
    folders: [{ id: "p1", name: "项目一", count: 0 }],
    selected: "p1",
    pages: [{ title: "待收藏的文章" }],
    savedCount: 1
  });
  window.document.body.append(payloadNode);
  window.eval(fs.readFileSync(path.join(ROOT, "content-folder-picker.js"), "utf8"));
  await tick(30);
  check("浮层按 payload 打开了", !!pickerHost());
  $p(".lon-primary").click();
  await tick(320);
  check("上下文失效时浮层没有关掉", !!pickerHost());
  check("并且把提示换成了失败文案",
    ($p(".lon-summary")?.textContent || "").trim() === "操作失败，请重试。",
    $p(".lon-summary")?.textContent);

  console.log(failures ? `\n有 ${failures} 项失败` : "\n全部检查通过 🎉");
  process.exit(failures ? 1 : 0);
})();
