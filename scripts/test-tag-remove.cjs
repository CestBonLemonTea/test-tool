/*
 * 标签删除语义 + 保存记录不回填旧标签（v1.15.4）
 *
 * 五块：
 *   1. 真实 store（better-sqlite3，临时目录）：tagUsage 计数口径、purgeTag 的备份/只清未删除记录/不动字段/
 *      候选去重/幂等/空标签/备份失败兜底/重开库后的持久化、回收站还原后编辑不回填
 *   2. 保存记录只把「本次新加的标签」并回候选（旧标签不回填；显式新加仍并入；新建仍并入）
 *   3. IPC 装配（ipc-records.js / preload.js / mockApi.ts）静态接线
 *   4. OptionEditor.tsx 删除确认弹窗 + CSS
 *   5. mock（esbuild 现场打包后真跑）：预览模式的 tagUsage / tagPurge / saveRecord 同语义
 *
 * 为什么删标签要分两步：标签是记录上的数据，候选列表只是「下次能直接选」的快捷项。
 * 早先的 removeString 直接 persist，会把还在用的标签从候选里悄悄删掉、记录上却还带着；
 * 现在先查用量：没人在用直接移出候选；有 N 条在用就弹确认，二选一（只移候选 / 连同记录摘掉，写前备份）。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const proj = path.join(__dirname, '..');
const tmp = path.join(os.tmpdir(), 'tt-tagremove-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });

/* --- stub electron（store -> security 需要 safeStorage）--- */
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
      }
    };
  }
  return origLoad.apply(this, arguments);
};

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const read = (rel) => fs.readFileSync(path.join(proj, rel), 'utf8');

const store = require(path.join(proj, 'electron', 'store'));

(async () => {
  const dataDir = path.join(tmp, 'store');
  await store.init(dataDir);

  /* ================================================================== *
   * 1. 真实 store：落库、用量、清理
   * ================================================================== */
  const r1 = store.save({ collection: 'sqls', data: { name: 'A', sql: 'select 1' }, tags: ['冒烟', '回归'], favorite: true });
  const r2 = store.save({ collection: 'apis', data: { name: 'B', method: 'GET', url: '/x' }, tags: ['冒烟'] });
  const r3 = store.save({ collection: 'sites', data: { name: 'C', url: 'https://x' }, tags: ['冒烟', '带空格'] });
  store.remove(r3.id); // 进回收站：不算「在用」
  const r4 = store.save({ collection: 'sqls', data: { name: 'D', sql: 'select 2' }, tags: ['回归', '支付'] });

  check('新建记录带多个标签：全部并入候选', ['冒烟', '回归', '支付', '带空格'].every((t) => store.getOptions().tags.includes(t)), store.getOptions().tags);
  check('tagUsage(冒烟) 只数未删除记录 = 2（回收站里的不算）', store.tagUsage('冒烟').count === 2 && store.tagUsage('冒烟').tag === '冒烟', store.tagUsage('冒烟'));
  check('tagUsage(回归) = 2', store.tagUsage('回归').count === 2, store.tagUsage('回归'));
  check('tagUsage(不存在) = 0', store.tagUsage('不存在的标签').count === 0, store.tagUsage('不存在的标签'));
  check('tagUsage 空串/纯空格 = 0', store.tagUsage('').count === 0 && store.tagUsage('   ').count === 0, [store.tagUsage(''), store.tagUsage('   ')]);
  check('tagUsage 前后空格按同一标签算', store.tagUsage(' 冒烟 ').count === 2, store.tagUsage(' 冒烟 '));
  check('tagUsage 返回体只有 tag/count 两个键', JSON.stringify(Object.keys(store.tagUsage('冒烟')).sort()) === '["count","tag"]', Object.keys(store.tagUsage('冒烟')));

  /* ---- 只从候选移除（用户选「仅从候选列表移除」时前端只调 saveOptions）---- */
  store.saveOptions('tags', store.getOptions().tags.filter((t) => t !== '冒烟'));
  check('仅移出候选后：记录上的标签还在', store.get(r1.id, { includeDeleted: true }).tags.includes('冒烟') && store.get(r2.id).tags.includes('冒烟'));
  check('仅移出候选后：tagUsage 仍能统计到', store.tagUsage('冒烟').count === 2, store.tagUsage('冒烟'));

  /* ---- 编辑记录：旧标签不回填，本次新加的才并入 ---- */
  const r1b = store.save({ id: r1.id, collection: 'sqls', data: { name: 'A改', sql: 'select 1' }, tags: ['冒烟', '回归'], favorite: true });
  check('编辑记录保留旧标签：旧标签不会被放回候选', !store.getOptions().tags.includes('冒烟'), store.getOptions().tags);
  check('编辑记录保留旧标签：记录上标签原样保留', r1b.tags.includes('冒烟') && r1b.tags.includes('回归'), r1b.tags);
  const r1c = store.save({ id: r1.id, collection: 'sqls', data: { name: 'A改', sql: 'select 1' }, tags: ['冒烟', '回归', '新标签'], favorite: true });
  check('编辑记录时手输的新标签会并入候选', store.getOptions().tags.includes('新标签') && !store.getOptions().tags.includes('冒烟'), store.getOptions().tags);
  check('编辑新增后记录标签 = 旧标签 + 新标签', r1c.tags.length === 3 && r1c.tags.includes('新标签'), r1c.tags);

  const r2b = store.save({ id: r2.id, collection: 'apis', data: { name: 'B改', method: 'GET', url: '/x' }, tags: ['冒烟'] });
  check('编辑另一条带旧标签的记录：仍不回填', !store.getOptions().tags.includes('冒烟') && r2b.tags.includes('冒烟'), store.getOptions().tags);

  const r4b = store.save({ id: r4.id, collection: 'sqls', data: { name: 'D', sql: 'select 2' }, tags: ['回归', '支付', '冒烟'] });
  check('给原本没这个标签的记录手动加「冒烟」：会并回候选', store.getOptions().tags.includes('冒烟') && r4b.tags.includes('冒烟'), store.getOptions().tags);

  const r5 = store.save({ collection: 'sqls', data: { name: 'E', sql: 'select 3' }, tags: ['回收后新建'] });
  check('新建记录带一个已移出候选的旧名字：仍按新建并入', store.getOptions().tags.includes('回收后新建'));

  /* ---- 清理：[冒烟] 在 r1 / r2 / r4 三条未删除记录上；r3 在回收站也带 ---- */
  const before = store.get(r1.id);
  const beforeData = JSON.stringify(before.data);
  const candidatesBefore = store.getOptions().tags.slice();
  const r = store.purgeTag('冒烟');
  check('purgeTag 成功且 removed = 3', r.ok === true && r.removed === 3 && !r.noop, r);
  check('purgeTag 返回 tag 与剩余候选', r.tag === '冒烟' && Array.isArray(r.tags) && !r.tags.includes('冒烟') && r.tags.includes('回归'), r.tags);
  check('purgeTag 返回备份路径（data-before-tag-*.db）', typeof r.backup === 'string' && /data-before-tag-\d{4}-\d{2}-\d{2}/.test(r.backup) && r.backup.indexOf('backup') >= 0, r.backup);
  check('清理前备份文件真实存在且有内容', !!r.backup && fs.existsSync(r.backup) && fs.statSync(r.backup).size > 0, r.backup);
  const r1d = store.get(r1.id);
  const r2d = store.get(r2.id);
  const r4d = store.get(r4.id);
  check('r1 摘掉「冒烟」，保留「回归」和「新标签」', r1d.tags.length === 2 && r1d.tags.includes('回归') && r1d.tags.includes('新标签'), r1d.tags);
  check('r2 只剩空标签数组', Array.isArray(r2d.tags) && r2d.tags.length === 0, r2d.tags);
  check('r4 摘掉「冒烟」，保留「回归」「支付」', r4d.tags.length === 2 && r4d.tags.includes('回归') && r4d.tags.includes('支付'), r4d.tags);
  check('清理不改 updated_at（不会把记录顶到最前）', r1d.updated_at === before.updated_at && r1d.created_at === before.created_at, [before.updated_at, r1d.updated_at]);
  check('清理不动其它字段（favorite / data 原样）', r1d.favorite === true && JSON.stringify(r1d.data) === beforeData, [r1d.favorite, r1d.data]);
  check('回收站里的记录不动（r3 仍带「冒烟」）', store.get(r3.id, { includeDeleted: true }).tags.includes('冒烟'), store.get(r3.id, { includeDeleted: true }).tags);
  check('清理后 tagUsage(冒烟) = 0', store.tagUsage('冒烟').count === 0, store.tagUsage('冒烟'));
  check('清理后候选列表不再有「冒烟」，其它候选保留', !store.getOptions().tags.includes('冒烟') && ['回归', '支付', '带空格', '新标签', '回收后新建'].every((t) => store.getOptions().tags.includes(t)), store.getOptions().tags);
  check('候选里的「回收后新建」没被误删', store.getOptions().tags.includes('回收后新建') && store.get(r5.id).tags.includes('回收后新建'));

  /* ---- 备份里是清理前的样子 ---- */
  let backupTags = null;
  try {
    const Database = require(path.join(proj, 'node_modules', 'better-sqlite3'));
    const db = new Database(r.backup, { readonly: true });
    backupTags = db.prepare('SELECT id, tags FROM records').all();
    db.close();
  } catch (e) {
    backupTags = null;
  }
  if (backupTags) {
    const tagOf = (id) => {
      const row = backupTags.find((x) => x.id === id);
      return row ? String(row.tags || '') : null;
    };
    check('备份是清理前的整库：r1/r2 在备份里仍带「冒烟」', /冒烟/.test(String(tagOf(r1.id))) && /冒烟/.test(String(tagOf(r2.id))), backupTags.map((x) => x.tags));
  } else {
    check('备份可被 sqlite 打开并核对清理前标签', false, 'better-sqlite3 不可用');
  }

  /* ---- 幂等 ---- */
  const again = store.purgeTag('冒烟');
  check('再清一次：空操作（noop，removed 0，不再造备份）', again.ok === true && again.removed === 0 && again.noop === true && again.backup === '', again);

  /* ---- 记录上还带着、但候选里已经没了的标签：照样能清 ---- */
  const r6 = store.save({ collection: 'sqls', data: { name: 'F', sql: 'select 4' }, tags: ['隐形的'] });
  store.saveOptions('tags', store.getOptions().tags.filter((t) => t !== '隐形的'));
  check('前置：隐形的只挂在记录上（候选没有，tagUsage = 1）', !store.getOptions().tags.includes('隐形的') && store.tagUsage('隐形的').count === 1);
  const r6p = store.purgeTag('隐形的');
  check('清「只在记录上」的标签：removed = 1，记录摘干净', r6p.ok === true && r6p.removed === 1 && store.get(r6.id).tags.length === 0, r6p);
  check('清「只在记录上」的标签：也留了备份', !!r6p.backup && fs.existsSync(r6p.backup), r6p.backup);

  /* ---- 只在候选里、没任何记录在用 ---- */
  store.saveOptions('tags', [...store.getOptions().tags, '空壳标签']);
  const emptyP = store.purgeTag('空壳标签');
  check('候选里有、没记录在用：直接移除候选（removed 0，不是 noop）', emptyP.ok === true && emptyP.removed === 0 && emptyP.noop !== true && !store.getOptions().tags.includes('空壳标签'), emptyP);

  /* ---- 空标签 ---- */
  const bad1 = store.purgeTag('');
  const bad2 = store.purgeTag('   ');
  check('空标签拒绝：BAD_TAG（不写任何东西）', bad1.ok === false && bad1.code === 'BAD_TAG' && bad2.ok === false && bad2.code === 'BAD_TAG', [bad1, bad2]);

  /* ---- 备份失败：不改任何记录 ---- */
  const realCopy = fs.copyFileSync;
  let stubbed = 0;
  fs.copyFileSync = function (src, dst) {
    if (String(dst).indexOf('data-before-tag-') >= 0) {
      stubbed++;
      throw new Error('disk full (simulated)');
    }
    return realCopy.apply(this, arguments);
  };
  let failedBackup;
  try {
    failedBackup = store.purgeTag('回归');
  } finally {
    fs.copyFileSync = realCopy;
  }
  check('备份失败 → BACKUP_FAILED（确实尝试过备份）', stubbed > 0 && failedBackup.ok === false && failedBackup.code === 'BACKUP_FAILED', failedBackup);
  check('备份失败时记录一条没动（r1 仍带回归、r4 仍带回归/支付）', store.get(r1.id).tags.includes('回归') && store.get(r4.id).tags.includes('回归'), [store.get(r1.id).tags, store.get(r4.id).tags]);
  check('备份失败时候选没动（仍含回归）', store.getOptions().tags.includes('回归'), store.getOptions().tags);

  /* ---- 关库重开：清理结果已落盘 ---- */
  const candBeforeReopen = store.getOptions().tags.slice().sort();
  store.close();
  await store.init(dataDir);
  const candAfterReopen = store.getOptions().tags.slice().sort();
  check('重开库后候选列表一致（清理结果已持久化）', JSON.stringify(candAfterReopen) === JSON.stringify(candBeforeReopen) && !candAfterReopen.includes('冒烟'), candAfterReopen);
  check('重开库后记录标签已持久化（r1 无冒烟；r6 已空）', !store.get(r1.id).tags.includes('冒烟') && store.get(r6.id).tags.length === 0, [store.get(r1.id).tags, store.get(r6.id).tags]);

  /* ---- 重开后继续清另一个标签 ---- */
  const afterReopen = store.purgeTag('回归');
  check('重开后清「回归」：r1 只剩「新标签」、r4 只剩「支付」', afterReopen.ok === true && afterReopen.removed === 2 && store.get(r1.id).tags.join(',') === '新标签' && store.get(r4.id).tags.join(',') === '支付', [afterReopen, store.get(r1.id).tags, store.get(r4.id).tags]);
  check('重开后清「回归」：同样留了备份', !!afterReopen.backup && fs.existsSync(afterReopen.backup), afterReopen.backup);

  /* ---- 回收站还原：旧标签跟着回来，但不会回填候选；编辑它也不会 ---- */
  store.restore(r3.id);
  const r3back = store.get(r3.id);
  check('回收站还原：记录上的旧标签还在（冒烟/带空格）', r3back.tags.includes('冒烟') && r3back.tags.includes('带空格'), r3back.tags);
  check('回收站还原：不会把已删的「冒烟」并回候选', !store.getOptions().tags.includes('冒烟'), store.getOptions().tags);
  // 注：save 会因字段校验走完整流程，sites 需要 name/url；tags 里带的是旧标签（记录本来就有的）
  // restore 后原样保存一次：prev 里已经有这些标签 → 一个都不该并入
  const candBeforeEdit = store.getOptions().tags.slice();
  let editedAfterRestore = null;
  try {
    editedAfterRestore = store.save({ id: r3.id, collection: 'sites', data: { name: 'C', url: 'https://x' }, tags: r3back.tags });
  } catch (e) {
    editedAfterRestore = { error: String(e && e.message) };
  }
  check('回收站还原后再编辑它：不会把已删标签放回候选', !store.getOptions().tags.includes('冒烟') && JSON.stringify(store.getOptions().tags.slice()) === JSON.stringify(candBeforeEdit), { tags: store.getOptions().tags, editedAfterRestore });
  check('tagUsage 重新把还原的记录算进来（冒烟 = 1）', store.tagUsage('冒烟').count === 1, store.tagUsage('冒烟'));

  store.close();

  /* ================================================================== *
   * 2. IPC 装配 + 源码接线
   * ================================================================== */
  const storeSrc = read('electron/store.js');
  const ipcSrc = read('electron/ipc/ipc-records.js');
  const preloadSrc = read('electron/preload.js');
  const mockSrc = read('src/mockApi.ts');

  const saveSrc = storeSrc.slice(storeSrc.indexOf('function save('), storeSrc.indexOf('function save(') + 9000);
  check('store.save 只合并「本次新加」的标签（addedTags）', /const addedTags = incomingTags\.filter/.test(saveSrc) && /if \(addedTags\.length\) mergeTags\(addedTags\)/.test(saveSrc), 'no addedTags');
  check('store.save 不再无条件 mergeTags(tags)', !/if \(Array\.isArray\(tags\) && tags\.length\) mergeTags\(tags\)/.test(storeSrc));
  check('store.js 导出 tagUsage / purgeTag', (() => {
    const ex = storeSrc.slice(storeSrc.lastIndexOf('module.exports'));
    return /\btagUsage\b/.test(ex) && /\bpurgeTag\b/.test(ex);
  })());
  const purgeSrc = storeSrc.slice(storeSrc.indexOf('function purgeTag('), storeSrc.indexOf('function purgeTag(') + 4200);
  check('purgeTag：先备份再改记录（backupWithName(\'data-before-tag\') 在 UPDATE 之前）', (() => {
    const iB = purgeSrc.indexOf("backupWithName('data-before-tag')");
    const iU = purgeSrc.indexOf('UPDATE records SET tags = ? WHERE id = ?');
    return iB > 0 && iU > iB;
  })(), 'order wrong');
  check('purgeTag：只改 tags 列，不动 updated_at', !/UPDATE records SET[^`'"]*updated_at/.test(purgeSrc) && /UPDATE records SET tags = \? WHERE id = \?/.test(purgeSrc));
  check('purgeTag：只扫 deleted_at = 0 的记录', /WHERE deleted_at = 0/.test(purgeSrc));
  check('purgeTag：备份失败直接返回 BACKUP_FAILED', /if \(!backupFile\)[\s\S]{0,200}BACKUP_FAILED/.test(purgeSrc));

  check('IPC tags:usage：有 assertUnlocked，调 store.tagUsage(tag)', /handle\(\s*'tags:usage'[\s\S]{0,220}assertUnlocked\(\)[\s\S]{0,160}store\.tagUsage\(tag\)/.test(ipcSrc), 'tags:usage wiring');
  check('IPC tags:purge：有 assertUnlocked，调 store.purgeTag(tag)', /handle\(\s*'tags:purge'[\s\S]{0,220}assertUnlocked\(\)[\s\S]{0,160}store\.purgeTag\(tag\)/.test(ipcSrc), 'tags:purge wiring');
  check('preload 暴露 tagUsage / tagPurge（走 invoke 同名通道、参数 {tag}）', /tagUsage:\s*\(tag\)\s*=>\s*invoke\('tags:usage',\s*\{\s*tag\s*\}\)/.test(preloadSrc) && /tagPurge:\s*\(tag\)\s*=>\s*invoke\('tags:purge',\s*\{\s*tag\s*\}\)/.test(preloadSrc), 'preload wiring');
  check('mockApi 有 tagUsage / tagPurge 同名实现', /\btagUsage:\s*async/.test(mockSrc) && /\btagPurge:\s*async/.test(mockSrc));
  check('mock saveRecord 只并入本次新加的标签（prevTags.indexOf(s) < 0）', /prevTags\.indexOf\(s\) < 0/.test(mockSrc));
  check('标签删除不再有旧的 removeString 直删旁路（只剩环境/配置用的 removeStringOption）', !/const removeString = /.test(read('src/components/OptionEditor.tsx')));

  /* ================================================================== *
   * 3. OptionEditor.tsx：确认弹窗
   * ================================================================== */
  const oe = read('src/components/OptionEditor.tsx');
  check('OptionEditor 从 antd 引入 Modal', /import\s*\{[^}]*\bModal\b[^}]*\}\s*from\s*'antd'/.test(oe), 'no Modal import');
  check('删标签走 askRemoveTag：先 api.tagUsage(tag)', /const askRemoveTag = async \(tag: string\)[\s\S]{0,400}api\.tagUsage\(tag\)/.test(oe));
  check('用量 > 0 → 打开确认弹窗（setTagPending）', /count > 0[\s\S]{0,120}setTagPending\(\{\s*tag,\s*count\s*\}\)/.test(oe));
  check('用量 = 0 → 直接从候选移除并落盘（带提示文案）', /setTags\(next\);\s*persist\('tags', next, '标签', '已从候选列表移除/.test(oe));
  check('确认弹窗：标题带标签名，说明还有 N 条记录在用', /title=\{?'删除标签「' \+ tagPending\.tag \+ '」？'/.test(oe) && /还有 <b>\{tagPending\.count\}<\/b> 条记录带着这个标签/.test(oe));
  check('确认弹窗：宽度 480（四档之一）', /<Modal\s+open\s+width=\{480\}\s+className="tag-remove-modal"/.test(oe));
  check('确认弹窗三个按钮：取消 / 同时从 N 条记录里移除（危险） / 仅从候选列表移除（主按钮）', /onClick=\{\(\) => setTagPending\(null\)\}>\s*取消\s*<\/Button>/.test(oe) && /danger loading=\{purgingTag\} onClick=\{\(\) => purgeTagEverywhere\(tagPending\.tag\)\}>\s*\{'同时从 ' \+ tagPending\.count \+ ' 条记录里移除'\}\s*<\/Button>/.test(oe) && /type="primary" disabled=\{purgingTag\} onClick=\{\(\) => dropTagFromCandidates\(tagPending\.tag\)\}>\s*仅从候选列表移除\s*<\/Button>/.test(oe));
  check('默认安全动作：主按钮是「仅从候选列表移除」，危险动作不抢主焦点', (() => {
    const iSafe = oe.indexOf('仅从候选列表移除\n');
    const iDanger = oe.indexOf("'同时从 ' + tagPending.count + ' 条记录里移除'");
    return iSafe > 0 && iDanger > 0 && /type="primary" disabled=\{purgingTag\} onClick=\{\(\) => dropTagFromCandidates/.test(oe) && /danger loading=\{purgingTag\}/.test(oe) && !/type="primary"[^>]*purgeTagEverywhere/.test(oe);
  })());
  check('「仅从候选列表移除」：只 persist 候选，不动记录', /const dropTagFromCandidates = \(tag: string\)[\s\S]{0,420}persist\('tags', next, '标签', '已从候选列表移除「' \+ tag \+ '」，记录上的标签保留'\)/.test(oe));
  check('「同时从 N 条记录里移除」：调 api.tagPurge，成功后 toast 带备份说明并 invalidateOptions', /const purgeTagEverywhere = async \(tag: string\)[\s\S]{0,360}await api\.tagPurge\(tag\)[\s\S]{0,520}invalidateOptions\(\)[\s\S]{0,160}清理前已自动备份/.test(oe));
  check('清理进行中：按钮 loading/禁用、弹窗不可点遮罩关闭', /maskClosable=\{!purgingTag\}\s+closable=\{!purgingTag\}/.test(oe) && /if \(!purgingTag\) setTagPending\(null\)/.test(oe) && /if \(purgingTag\) return;/.test(oe));
  check('标签上的关闭 × 不再直接删，改走 askRemoveTag', /onClose=\{\(e\) => \{[\s\S]{0,200}if \(purgingTag\) return;[\s\S]{0,80}askRemoveTag\(t\)/.test(oe));
  check('界面提示文案说明删除规则（只移候选 / 连记录清 / 写前备份）', /删标签时若还有记录在用[\s\S]{0,80}只移出候选[\s\S]{0,80}连记录一起清（清理前自动备份）/.test(oe) && /记录上原有的旧标签保存时不会回填/.test(oe));
  check('保留旧 persist 签名兼容（可选 okText）', /const persist = async \(key: string, items: any\[\], label: string, okText\?: string\)/.test(oe));

  const cssSrc = read('src/styles/03-pages.css');
  const stylesAgg = read('src/styles.css');
  check('样式源含 .tag-remove-actions / .tag-remove-lead / .tag-remove-options', /\.tag-remove-actions\s*\{/.test(cssSrc) && /\.tag-remove-lead\s*\{/.test(cssSrc) && /\.tag-remove-options\s*\{/.test(cssSrc));
  check('聚合 styles.css 已重建（含 .tag-remove-actions .ant-btn）', /\.tag-remove-actions \.ant-btn\s*\{/.test(stylesAgg));

  /* ================================================================== *
   * 4. mock（esbuild 现场打包 → Node 里真跑）
   * ================================================================== */
  const esbuild = require(path.join(proj, 'node_modules', 'esbuild'));
  // 打包在内存里做（write:false）：沙箱里 esbuild 子进程往系统临时目录写文件会被拒
  const built = await esbuild.build({
    entryPoints: [path.join(proj, 'src', 'mockApi.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent'
  });
  const outfile = path.join(tmp, 'mock-bundle.cjs');
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
  globalThis.window = globalThis.window || {};
  const api = mod.exports.installMockIfNeeded();

  const m1 = await api.saveRecord({ collection: 'sqls', data: { name: 'M1', sql: 'select 1' }, tags: ['核心', '预览新标签'] });
  let mopts = await api.getOptions();
  check('mock：新建记录把新标签并入候选一次（「核心」不重复）', mopts.tags.filter((t) => t === '预览新标签').length === 1 && mopts.tags.filter((t) => t === '核心').length === 1, mopts.tags);
  const m2 = await api.saveRecord({ collection: 'sqls', data: { name: 'M2', sql: 'select 2' }, tags: ['预览新标签'] });
  check('mock：第二条记录用同一个新标签不再重复追加', (await api.getOptions()).tags.filter((t) => t === '预览新标签').length === 1);
  const usageM = await api.tagUsage('预览新标签');
  check('mock：tagUsage(预览新标签) = 2', usageM && usageM.count === 2 && usageM.tag === '预览新标签', usageM);
  check('mock：tagUsage(不存在) = 0', (await api.tagUsage('不存在的标签')).count === 0);
  check('mock：tagUsage 空串 = 0', (await api.tagUsage('')).count === 0 && (await api.tagUsage('  ')).count === 0);

  // 仅移出候选
  await api.saveOptions('tags', (await api.getOptions()).tags.filter((t) => t !== '预览新标签'));
  const m1keep = await api.saveRecord({ id: m1.id, collection: 'sqls', data: { name: 'M1改', sql: 'select 1' }, tags: ['核心', '预览新标签'] });
  mopts = await api.getOptions();
  check('mock：仅移出候选后，编辑保留旧标签不会回填', !mopts.tags.includes('预览新标签') && m1keep.tags.includes('预览新标签'), mopts.tags);
  const m1add = await api.saveRecord({ id: m1.id, collection: 'sqls', data: { name: 'M1改', sql: 'select 1' }, tags: ['核心', '预览新标签', '编辑新增'] });
  mopts = await api.getOptions();
  check('mock：编辑时本次新加的标签会并入候选', mopts.tags.includes('编辑新增') && !mopts.tags.includes('预览新标签'), mopts.tags);
  check('mock：编辑新增后记录标签包含编辑新增', m1add.tags.includes('编辑新增'));

  // 清理
  await api.saveOptions('tags', [...(await api.getOptions()).tags, '预览新标签', '别的']);
  const mp = await api.tagPurge('预览新标签');
  check('mock：tagPurge 成功，removed = 2，返回备份占位说明', mp && mp.ok === true && mp.removed === 2 && /预览模式/.test(String(mp.backup)), mp);
  check('mock：tagPurge 后候选去掉该标签、其它保留', !(await api.getOptions()).tags.includes('预览新标签') && (await api.getOptions()).tags.includes('别的'));
  {
    const list1 = await api.records('sqls');
    const arr1 = Array.isArray(list1) ? list1 : (list1 && list1.items) || [];
    const row1 = arr1.find((x) => x.id === m1.id);
    const row2 = arr1.find((x) => x.id === m2.id);
    check('mock：tagPurge 后两条记录都不再带「预览新标签」', !!row1 && !!row2 && !row1.tags.includes('预览新标签') && !row2.tags.includes('预览新标签'), [row1 && row1.tags, row2 && row2.tags]);
  }
  const mpAgain = await api.tagPurge('预览新标签');
  check('mock：再清一次是 noop', mpAgain.ok === true && mpAgain.removed === 0 && mpAgain.noop === true, mpAgain);
  const mpBad = await api.tagPurge('');
  check('mock：空标签 → BAD_TAG', mpBad.ok === false && mpBad.code === 'BAD_TAG', mpBad);

  /* ---- 汇总 ---- */
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter((x) => !x.ok);
  console.log('\n===== 标签删除语义 + 保存不回填旧标签 =====');
  for (const x of results) console.log((x.ok ? '  PASS  ' : '  FAIL  ') + x.name + (x.extra ? '  -> ' + x.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  try { store.close(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  process.exit(2);
});
