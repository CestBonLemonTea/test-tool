'use strict';
/**
 * IPC 错误整形（v0.91.8）—— 纯行为测试，不读源码文本。
 *
 * 为什么单独一个套件：这些断言必须 await（createHandle 包出来的是 async 函数）。
 * 塞进 test-ipc-unique.cjs 那种「末尾直接 process.exit」的同步文件里，
 * 异步断言永远跑不到 —— 那就是典型的假测试（我插过一次，验证时发现的）。
 *
 * 验的是三件事：
 *   1. 正常返回值原样透传（不许被包成 {ok:true,...}）；
 *   2. 抛错统一带 [CODE] 前缀且 err.code 保留（前端靠 code 分支，不靠中文）；
 *   3. LOCKED 原样抛出（解锁守卫靠它识别，不能被整形）。
 */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { toIpcError } = require(path.join(ROOT, 'electron', 'ipc', 'ipc-errors.js'));
const guard = require(path.join(ROOT, 'electron', 'ipc-guard.js'));

const results = [];
const check = (name, ok, extra) => {
  results.push({ name, ok: !!ok, extra: ok ? '' : extra === undefined ? '' : String(extra) });
};

async function main() {
  /* ---------- 1. toIpcError 纯函数 ---------- */
  {
    const e1 = toIpcError(Object.assign(new Error('文件读不到'), { code: 'ENOENT' }), 'IPC_FAILED');
    check('toIpcError 用异常自带的 code', e1.code === 'ENOENT', e1.code);
    check('toIpcError 加 [CODE] 前缀', /^\[ENOENT\] 文件读不到$/.test(e1.message), e1.message);

    const e2 = toIpcError(new Error('纯文本错误'), 'IPC_FAILED');
    check('没有 code 时回落 fallback', e2.code === 'IPC_FAILED', e2.code);

    const e3 = toIpcError('字符串异常', 'IPC_FAILED');
    check('非 Error 输入也能整形（不抛二次异常）', e3.code === 'IPC_FAILED' && /纯|字符串异常/.test(e3.message), e3.message);

    const already = toIpcError(new Error('[ENOENT] 已经带前缀了'), 'IPC_FAILED');
    check('已经带前缀的不重复加（幂等）', (already.message.match(/\[ENOENT\]/g) || []).length === 1, already.message);
  }

  /* ---------- 2. createHandle 收口 ---------- */
  {
    const handlers = new Map();
    const fakeIpc = { handle: (ch, fn) => handlers.set(ch, fn) };
    const handle = guard.createHandle({ ipcMain: fakeIpc, assertUnlocked: () => {} });

    handle('t:ok', async () => ({ ok: true, data: 1 }));
    handle('t:boom', async () => {
      throw Object.assign(new Error('文件读不到'), { code: 'ENOENT' });
    });
    handle('t:bare', async () => {
      throw new Error('纯文本错误');
    });
    handle('t:locked', async () => {
      throw Object.assign(new Error('已锁定'), { code: 'LOCKED' });
    });
    handle('t:throw-sync', () => {
      throw new Error('同步就抛了');
    });

    const call = async (ch) => {
      try {
        return { value: await handlers.get(ch)() };
      } catch (e) {
        return { error: e };
      }
    };

    const ok = await call('t:ok');
    check('正常路径原样返回（不额外包壳）', ok.value && ok.value.ok === true && ok.value.data === 1, JSON.stringify(ok));

    const boom = await call('t:boom');
    check('抛错带 [CODE] 前缀', !!boom.error && /^\[ENOENT\]/.test(boom.error.message), boom.error && boom.error.message);
    check('err.code 被保留', !!boom.error && boom.error.code === 'ENOENT', boom.error && boom.error.code);

    const bare = await call('t:bare');
    check('裸错兜底成 IPC_FAILED', !!bare.error && bare.error.code === 'IPC_FAILED', bare.error && bare.error.code);

    const syncThrow = await call('t:throw-sync');
    check('同步抛错也被兜住（不是只接 async）', !!syncThrow.error && syncThrow.error.code === 'IPC_FAILED', syncThrow.error && syncThrow.error.message);

    const locked = await call('t:locked');
    check('LOCKED 原样抛出（不加前缀）', !!locked.error && locked.error.message === '已锁定' && locked.error.code === 'LOCKED', locked.error && locked.error.message);
  }

  /* ---------- 3. dialog:pick 的共用实现（v0.92.3 通道收敛第一阶段） ---------- */
  {
    const { pickPaths, sanitizeFilters } = require(path.join(ROOT, 'electron', 'ipc', 'dialog-pick.js'));

    const okDeps = { dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['D:/a'] }) }, getWindow: () => null };
    const cancelDeps = { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }, getWindow: () => null };

    const picked = await pickPaths(okDeps, { kind: 'dir', title: '选择目录' });
    check('选到路径 → ok:true 且带 paths', picked.ok === true && picked.paths[0] === 'D:/a', JSON.stringify(picked));

    const canceled = await pickPaths(cancelDeps, {});
    check('用户取消 → ok:false + canceled:true（不是错误）', canceled.ok === false && canceled.canceled === true, JSON.stringify(canceled));

    const f1 = sanitizeFilters([{ name: '图片', extensions: ['PNG', '.jpg'] }]);
    check('过滤器扩展名被规范化（小写、去点）', !!f1 && f1[0].extensions.join(',') === 'png,jpg', JSON.stringify(f1));

    const f2 = sanitizeFilters([{ name: '全都要', extensions: ['*'] }, { name: 'x', extensions: [] }]);
    check('通配/空过滤器被丢掉（不允许 *）', f2 === undefined, JSON.stringify(f2));

    const f3 = sanitizeFilters('not-an-array');
    check('脏输入不炸（返回 undefined）', f3 === undefined, JSON.stringify(f3));
  }
  
  const failed = results.filter((r) => !r.ok);
  console.log('===== IPC 错误整形（行为测试）=====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('套件自身炸了:', e && e.stack ? e.stack : e);
  process.exit(1);
});
