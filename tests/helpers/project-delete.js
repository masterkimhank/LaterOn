// 把 background.js 里真正的「删项目」代码切出来，跑在 DOM 测试用的假 chrome 上。
// 为什么这么做：页面现在只负责弹确认框和发消息，整表读改写都在后台的写队列里，
// 测试如果自己在桩里再写一遍过滤逻辑，就变成「测桩」了——后台真改坏了它照样绿。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (name) => fs.readFileSync(path.join(__dirname, '../../', name), 'utf8');

const source = read('background.js');
// 切片边界：从函数头到「导入备份」那段注释（下一节的开始）。
const record = source.slice(
  source.indexOf('async function deleteProjectRecord('),
  source.indexOf('// 导入备份：整表读改写必须和收藏、同步排在同一条队列里。')
);

module.exports = function install(window) {
  if (!window.chrome?.runtime || window.__projectDeleteMock) return;
  window.__projectDeleteMock = true;
  const context = vm.createContext({
    chrome: window.chrome,
    Date,
    Set,
    STORAGE_KEY: 'laterOnItems',
    COVERS_KEY: 'laterOnCovers',
    ORDER_KEY: 'laterOnOrder',
    CURRENT_ITEM_KEY: 'laterOnCurrentItem',
    PROJECTS_KEY: 'laterOnProjects',
    // 主文件里的常量不会跟着切片过来，漏一个就是 ReferenceError，
    // 页面只会弹「操作失败」——看起来像功能写错，其实是桩缺料。
    ACTIVE_PROJECT_KEY: 'laterOnActiveProject'
  });
  vm.runInContext(`${read('item-store.js')}
const ItemStore = globalThis.LaterOnItemStore;
let queue = Promise.resolve();
function queueItemWrite(task) { const result = queue.then(task); queue = result.catch(() => {}); return result; }
${record}`, context);

  const original = window.chrome.runtime.sendMessage;
  window.chrome.runtime.sendMessage = async function (message, ...args) {
    if (message?.type !== 'DELETE_PROJECT') return original?.call(this, message, ...args);
    try {
      return await context.deleteProjectRecord(message.projectId);
    } catch (error) {
      if (process.env.LATERON_DEBUG) console.error('DELETE_PROJECT failed:', error);
      return { ok: false, error: error.message };
    }
  };
};
