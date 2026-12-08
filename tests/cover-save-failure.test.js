// 换封面必须是「一次写」。
//
// 背景：封面本体是 base64 大图，存在独立的 laterOnCovers 里，条目上只记 local://<id> 指针。
// 以前这俩分两次写（先写 covers，再走更新队列改指针），第二次失败就会留下
// 「图在 covers 里、条目还指着旧值」的孤儿大图（几十上百 KB，没有任何清理入口），
// 或者反过来的破图。现在由 background.js 的 mutateItems 同一次 set 提交。
//
// 这个测试切的是 background.js 里的真实 mutateItems（不是在桩里重写一遍），盯四件事：
//   ① 一次 update 只发一次 storage.local.set，索引 / 详情 / 封面都在同一个 patch 里
//   ② 移除封面时，同一个 patch 里把 covers 那条去掉
//   ③ set 失败时整体不落盘（没有半成品），也不返回 ok
//   ④ 失败不会把写队列卡死：紧接着的一次写仍能执行
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const source = read('background.js');
// 和 tests/helpers/item-mutation.js 相同的切片方式：函数头到下一个函数之前。
const mutation = source.slice(source.indexOf('async function mutateItems('), source.indexOf('async function usesEnglish()'));

function boot(initial) {
  const store = JSON.parse(JSON.stringify(initial));
  const writes = [];
  let failing = false;
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const key of [].concat(keys)) if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
          return out;
        },
        async set(patch) {
          if (failing) throw new Error('write failure');
          // 记下这次 set 都带了哪些键：换封面必须是一个 patch，不是两个。
          writes.push(Object.keys(patch).sort());
          Object.assign(store, JSON.parse(JSON.stringify(patch)));
        }
      }
    }
  };
  const context = vm.createContext({
    chrome, Date, Set,
    STORAGE_KEY: 'laterOnItems', COVERS_KEY: 'laterOnCovers', ORDER_KEY: 'laterOnOrder',
    CURRENT_ITEM_KEY: 'laterOnCurrentItem', PROJECTS_KEY: 'laterOnProjects'
  });
  vm.runInContext(`${read('item-store.js')}
const ItemStore = globalThis.LaterOnItemStore;
let queue = Promise.resolve();
function queueItemWrite(task) { const result = queue.then(task); queue = result.catch(() => {}); return result; }
${mutation}`, context);
  return { context, store, writes, setFailing: (value) => { failing = value; } };
}

(async () => {
  const seed = {
    laterOnItems: [{ id: 'i1', title: '一篇', url: 'https://a.com/1', savedAt: 1, projectId: null, status: 'unread' }],
    laterOnCovers: { i1: 'data:image/jpeg;base64,OLD' },
    laterOnOrder: { all: ['i1'] },
    laterOnCurrentItem: null
  };

  // ① 换封面：一次 set，三个键一起到
  const upload = boot(seed);
  const uploaded = await upload.context.mutateItems({
    operation: 'update',
    ids: ['i1'],
    patch: { image: 'local://i1', imageEdited: true },
    cover: { id: 'i1', dataUrl: 'data:image/jpeg;base64,NEW' }
  });
  assert.strictEqual(upload.writes.length, 1, `换封面发了 ${upload.writes.length} 次 set`);
  assert.deepStrictEqual(upload.writes[0], ['laterOnCovers', 'laterOnItemDetails', 'laterOnItems'],
    `这次 set 带的键：${upload.writes[0].join(',')}`);
  assert.strictEqual(upload.store.laterOnCovers.i1, 'data:image/jpeg;base64,NEW');
  assert.strictEqual(upload.store.laterOnItemDetails.i1.image, 'local://i1');
  assert.strictEqual(uploaded.covers.i1, 'data:image/jpeg;base64,NEW');
  assert.strictEqual(uploaded.ok, true);

  // ② 移除封面：同一个 patch 里 covers 那条被删掉，条目上的指针清空
  const remove = boot(seed);
  const removed = await remove.context.mutateItems({
    operation: 'update',
    ids: ['i1'],
    patch: { image: '', imageEdited: true },
    cover: { id: 'i1', dataUrl: '' }
  });
  assert.strictEqual(remove.writes.length, 1);
  assert.ok(!('i1' in remove.store.laterOnCovers), `covers 里还留着：${JSON.stringify(remove.store.laterOnCovers)}`);
  assert.strictEqual(remove.store.laterOnItemDetails.i1.image, '');
  assert.strictEqual(removed.covers.i1, undefined);

  // ③ 写失败：整体不落盘，调用方拿到 reject（页面只会弹「操作失败」，不会画出半成品）
  const broken = boot(seed);
  broken.setFailing(true);
  let threw = false;
  try {
    await broken.context.mutateItems({
      operation: 'update',
      ids: ['i1'],
      patch: { image: 'local://i1', imageEdited: true },
      cover: { id: 'i1', dataUrl: 'data:image/jpeg;base64,NEW' }
    });
  } catch { threw = true; }
  assert.ok(threw, '写失败时没有抛出');
  assert.strictEqual(broken.store.laterOnCovers.i1, 'data:image/jpeg;base64,OLD', '失败后封面被改掉了（孤儿图或破图的来源）');
  assert.strictEqual(broken.store.laterOnItemDetails?.i1?.image, undefined, '失败后条目指针被改掉了');

  // ④ 队列不能因为这次失败卡死：紧接着的一次写仍要能执行
  broken.setFailing(false);
  const retried = await broken.context.mutateItems({
    operation: 'update', ids: ['i1'], patch: { image: 'local://i1', imageEdited: true },
    cover: { id: 'i1', dataUrl: 'data:image/jpeg;base64,NEW' }
  });
  assert.strictEqual(retried.ok, true);
  assert.strictEqual(broken.store.laterOnCovers.i1, 'data:image/jpeg;base64,NEW');

  console.log('PASS 换封面一次写完：索引 / 详情 / 封面同一个 patch，失败不落盘且队列可继续');
})().catch((error) => { console.error(error); process.exitCode = 1; });
