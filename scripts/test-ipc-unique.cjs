/* IPC 通道不能重复注册（重复会让应用启动直接崩）
 * + v0.43.0 新增：白名单之外的通道必须全部经 ipc-guard 的 handle() 注册（防回潮护栏） */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ELECTRON_DIR = path.join(__dirname, '..', 'electron');
/** 搬迁前 main.js 里的通道总数，搬迁只换位置、不换数量 */
/**
 * 期望的 handler 总数。
 *
 * 102 = IPC 域拆分搬迁前 main.js 的数量（搬迁本身不增不减）；
 * 之后每加一个通道必须同步改这个数，否则「重复注册」这条防线的分母就飘了。
 *   +5 回收站：records:trash-list / -count / -restore / -purge / -clear
 *   +1 代码体检规则表：codescan:rules（v0.41.3 规则表数据化）
 *   +2 同期其它改造（ipc-records / ipc-runner 新增）→ 当前实际 110
 *   +1 jmx 只读详情：jmx:detail（v0.45.0 L1）→ 当前实际 111
 *   +1 Allure 归档：allure:archive（v0.46.1 报告 → 测试执行）→ 当前实际 112
 *   +2 失败用例定位源码（v0.51.0 P1-1，新域 electron/ipc/ipc-projects.js）：
 *       projects:locateTest / projects:reveal → 当前实际 114
 *   +1 jmx 局部编辑写回（v0.52.0 L2）：jmx:writeback → 当前实际 115
 *   +5 页面元素实时校验（v0.54.0，新域 electron/ipc/ipc-sniff.js）：
 *       sniff:status / -start / -highlight / -reopen / -stop → 当前实际 120
 *   +1 拉起 Playwright codegen（v0.54.1）：sniff:codegen → 当前实际 121
 *
 *   v0.73（2026-11-29 评审修复轮）：
 *   +1 data:persistState（D2 写盘失败要在界面上看得见，只读通道）
 *   +1 runs:cases（S5 用例级执行结果落库后读回来）
 *   → 当前实际 124
 *
 *   v10 配置台账（2026-11-30）：
 *   +2 config:outputs / config:outputs:remove（config:save 落盘后记账，
 *      代码生成页「选择已有配置」读 + 忘掉一条）
 *   → 当前实际 130
 *
 *   输出截断收尾（runner 背压改造的收口）：
 *   +1 runner:openLog（截断后给用户打开完整日志的入口，只读 + 专用白名单）
 *   → 当前实际 131
 *
 *   接口记录的批量能力（数据层，前端后续接入）：
 *   +2 records:removeMany（批量软删除，一个事务）/ records:conflicts（导入前冲突预检，只读）
 *   → 当前实际 133
 *
 * 注意：这个数字是**整个 electron/ 目录的通道总数**，多人并行改不同域时
 * 以最后一次实测为准（合并后跑一遍 node scripts/test-ipc-unique.cjs 对一下）。
 */
/* v0.80.0：加命令行压测两条通道（jmx:run / jmx:runCancel）→ 133 + 2 = 135 */
/* v0.81.1：加 sites:createFromServers（OpenAPI servers 一键建环境）→ 135 + 1 = 136
 * v0.84.0：加 AI 接入三通道（ai:config / ai:save / ai:test）→ 136 + 3 = 139 */
/* v0.85.0：加 ai:explain → 139 + 1 = 140 */
/* v0.86.0：加 ai:suggestAssertions → 140 + 1 = 141 */
/* v0.87.0：加 ai:clusterNotes（阶段 5 压测报告解读）→ 141 + 1 = 142
 * v0.87.0：再加 ai:suggestLocators（阶段 4 元素定位建议）→ 142 + 1 = 143 */
// +2 用例通过状态（v1.15.0）：cases:statusAll / cases:statusSet（写本地 meta，不碰用例 md）
// +2 标签删除（v1.15.4）：tags:usage / tags:purge（先查用量再决定只移候选还是连记录一起清）
// +1 接口记录「发一次」（v1.16.0，批 A）：api:send
// +1 缺陷清单保存（v1.16.0，批 C）：bugs:exportFile
// （v1.16.0 合并时实测：155 + 2 = 157；批 C 只加了 bugs:exportFile 这一个通道）
const EXPECTED_CHANNELS = 157;

/**
 * 递归列出 electron/ 下所有 .js。
 *
 * 为什么不再只扫 main.js：
 *   handler 已按域拆到 electron/ipc/*.js，main.js 只剩启动流程。
 *   只扫 main.js 会「一个通道都扫不到」，这条测试就变成永远绿的空壳；
 *   扫整个目录才不会漏掉任何一个域（包括以后新加的）。
 */
function listJs(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJs(full));
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

/**
 * 扫所有通道注册，找重复的通道名，并区分**注册方式**。
 *
 * 为什么这条重要（踩坑 #103）：
 *   用户装 0.41.0 后启动直接弹「启动失败」，
 *   因为 `data:openDir` 被注册了两次——
 *   原来的「打开数据目录」和后来加的「打开工作区」撞了名。
 *   Electron 第二次注册会直接抛异常，整个 app 起不来。
 *
 * 为什么要区分 `handle('x')` 和 `ipcMain.handle('x')`（v0.43.0）：
 *   前者是 main.js 里包了解锁守卫的统一入口（electron/ipc-guard.js），
 *   后者是裸注册 —— 锁定态也能调，等于「锁屏不是安全边界」。
 *   下面有一条护栏断言：**白名单之外，一个裸注册都不许有**。
 */
/*
 * v0.97.0：收紧到「裸 handle( 或 ipcMain.handle(」。
 * 原来只写 `(?:ipcMain\.)?handle(`，会把 `protoApi.handle('app', …)` 这种**别的对象**的
 * handle 也算成 IPC 通道（app:// 协议上线后立刻误报 +1）。
 * 用负向后瞻排除「前面紧跟 . 但不是 ipcMain.」的成员调用。
 */
const re = /(?<![.\w])(?:ipcMain\.)?handle\('([^']+)'/g;
const seen = new Map();
const dups = [];
/** 通道 → 注册方式：'guarded'（带守卫）/ 'raw'（裸 ipcMain.handle） */
const registration = new Map();
for (const file of listJs(ELECTRON_DIR)) {
  const src = fs.readFileSync(file, 'utf8');
  re.lastIndex = 0; // 全局正则跨文件复用，每换一个文件必须归零
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    const line = src.slice(0, m.index).split('\n').length;
    const where = path.relative(ELECTRON_DIR, file) + ':' + line;
    if (seen.has(name)) {
      dups.push({ name, first: seen.get(name), second: where });
    } else {
      seen.set(name, where);
    }
    // 看这一处注册前面是不是带了 ipcMain.
    const isRaw = src.slice(Math.max(0, m.index - 10), m.index).indexOf('ipcMain.') >= 0;
    registration.set(name, isRaw ? 'raw' : 'guarded');
  }
}

check('没有重复的 IPC 通道', dups.length === 0, dups);
check('方法总数 = ' + EXPECTED_CHANNELS + '（v1.16.0 新增 api:send / bugs:exportFile 后应为 157）', seen.size === EXPECTED_CHANNELS, seen.size);

/* 反向验证：故意造一个重复能被抓出来 */
{
  const fake = "ipcMain.handle('a:b', f);\nipcMain.handle('c:d', f);\nipcMain.handle('a:b', f);";
  const r2 = /(?:ipcMain\.)?handle\('([^']+)'/g;
  const s2 = new Set();
  let found = false;
  let x;
  while ((x = r2.exec(fake)) !== null) {
    if (s2.has(x[1])) found = true;
    s2.add(x[1]);
  }
  check('能抓住重复通道的坏样本', found, 'not caught');
}

/* 关键通道逐一点名（防止改名时漏了 preload） */
{
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
  const invokes = [...preloadSrc.matchAll(/invoke\('([^']+)'/g)].map((x) => x[1]);
  const missing = [...new Set(invokes)].filter((ch) => !seen.has(ch));
  /*
 * v0.94.0：通道收敛后 preload 只 invoke 一条 rpc:invoke，而它注册在 main.js 里
 * （router.route(..., { ipc: true })），所以 handler 集合要把 main.js 算进来。
 */
(() => {
    const mainSrcP = fs.readFileSync(path.join(ELECTRON_DIR, 'main.js'), 'utf8');
    const ipcChannels = new Set([...[...mainSrcP.matchAll(/\.route\('([^']+)'[\s\S]{0,80}?\{ ipc: true \}/g)].map((x) => x[1])]);
    /*
     * 只看**真正跨进程**的调用（ipcRenderer.invoke）。
     * preload 里那 146 个 invoke('app:init') 之类是内部方法名，都已经被
     * 唯一收口改写成 ipcRenderer.invoke('rpc:invoke', { method, payload })。
     */
    const preloadSrcP = fs.readFileSync(path.join(ELECTRON_DIR, 'preload.js'), 'utf8');
    const preloadChannels = [...new Set([...preloadSrcP.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((x) => x[1]))];
    check('preload 只走 rpc:invoke（唯一 IPC 通道）', preloadChannels.length === 1 && preloadChannels[0] === 'rpc:invoke', preloadChannels.join(','));
    const missingIpc = preloadChannels.filter((ch) => !ipcChannels.has(ch));
    check('preload 里每个 invoke 都有真实通道注册', missingIpc.length === 0, missingIpc);
    check('主进程只注册了一条业务通道（其余全是方法）', ipcChannels.size === 1 && ipcChannels.has('rpc:invoke'), [...ipcChannels].join(','));
  })()
}

/* ============================================================
 * 解锁守卫护栏（v0.43.0）
 *
 * 断言两件事：
 *   1. 白名单之外的通道**没有一个**是裸 ipcMain.handle 注册的；
 *   2. 守卫的判定逻辑本身是对的（直接 require 真实的 ipc-guard.js）。
 * 以后谁图省事写回 ipcMain.handle，这条会立刻红。
 * ============================================================ */
{
  const guard = require(path.join(ELECTRON_DIR, 'ipc-guard.js'));
  const whitelist = new Set(guard.UNLOCK_WHITELIST);

  const bypass = [];
  for (const [ch, how] of registration) {
    if (how === 'raw') bypass.push(ch);
  }
  check('没有裸 ipcMain.handle 注册（全部走守卫入口）', bypass.length === 0, bypass);

  const unguarded = [...seen.keys()].filter((ch) => !whitelist.has(ch) && registration.get(ch) !== 'guarded');
  check('白名单之外的通道全部在守卫内', unguarded.length === 0, unguarded);

  // 白名单里的通道必须真实存在（防止白名单写成孤儿、放行了不存在的名字）
  const missingWhite = [...whitelist].filter((ch) => !seen.has(ch));
  /*
 * v0.93.0：rpc:invoke 与 debug:ipcStats 注册在 main.js 里（不是某个域文件），
 * 所以对账要同时扫「域文件 + main.js」。仍然要求真实注册，不是把它从清单里抹掉。
 */
(() => {
    const mainSrc2 = fs.readFileSync(path.join(ELECTRON_DIR, 'main.js'), 'utf8');
    const registeredEverywhere = new Set([...seen.keys(), ...[...mainSrc2.matchAll(/\.route\('([^']+)'/g)].map((x) => x[1])]);
    const miss = guard.UNLOCK_WHITELIST.filter((ch) => !registeredEverywhere.has(ch));
    check('白名单里的通道都真实注册了（域文件 + main.js）', miss.length === 0, miss);
  })()

  // 判定逻辑：敏感通道必须要求解锁
  const mustLock = [
    'data:export',
    'data:import',
    'data:exportDb',
    'backup:now',
    'backup:restore',
    'data:openDir',
    'data:clear',
    'data:genFile',
    'settings:set',
    'clipboard:copy',
    'update:download',
    'update:install',
    'records:list',
    'skin:getImage'
  ];
  const notLocked = mustLock.filter((ch) => guard.needsUnlock(ch) !== true);
  check('敏感通道都要求解锁', notLocked.length === 0, notLocked);

  // 判定逻辑：白名单必须放行（否则锁屏页/解锁流程直接断）
  const mustFree = [...whitelist].concat(['pin:set', 'pin:clear']);
  const wronglyLocked = mustFree.filter((ch) => guard.needsUnlock(ch) !== false);
  check('白名单（含 pin:*）不需要解锁', wronglyLocked.length === 0, wronglyLocked);

  // pin 前缀匹配不能误伤（pin:xxx 放行，但 pinzip:x 不算）
  check('pin:* 前缀放行', guard.needsUnlock('pin:anything') === false);
  check('前缀只匹配 pin: 本身', guard.needsUnlock('pinned:set') === true);
  // 空通道名按「需要解锁」处理（宁可拒绝）
  check('空通道名默认要求解锁', guard.needsUnlock('') === true);
}

const failed = results.filter((r) => !r.ok);
console.log('===== IPC 通道唯一性检查 =====');
console.log('扫描目录:', path.relative(path.join(__dirname, '..'), ELECTRON_DIR));
console.log('handler 总数:', seen.size);
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
