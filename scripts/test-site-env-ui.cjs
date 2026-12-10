'use strict';
/**
 * test-site-env-ui.cjs —— v0.81.3「站点设为环境 / 根地址不再填两次 / 接口记录一眼看完 / 菜单文案精简」
 *
 * 为什么单独一个套件：
 *   这四件事的共同点是**判错了不报错，只是界面悄悄说谎**：
 *     · 环境下拉退回全列 → 用户以为「取消环境」没生效，实际是列出来没过滤；
 *     · 根地址留空没派生 → 每条记录少一段地址，接口全打到域名根；
 *     · 地址是纯路径还放行 → 存下一份空根地址，事后没人知道错在哪；
 *     · 菜单文案又长回去 → 没人会报 bug，只是菜单越来越宽。
 *   所以这里按「契约」断言，而不是按像素断言。
 *
 * 纯 unit 档：只读仓库文件 + 内存运算，不碰磁盘、不碰 electron、不渲染 React。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const results = [];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/**
 * 去掉注释再做「源码里不该出现某物」的断言。
 * 否则一条「别用 ⭐（星标是收藏）」的注释就会把断言弄红 —— 注释解释规则，不代表规则被违反。
 */
const code = (src) => String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/**
 * 加载一个纯 TS 模块（无 React、无 electron 依赖）。
 *
 * esbuild 转成 cjs 后，`import '../../../shared/envResolve'` 会变成
 * `require("../../../shared/envResolve")` —— 但 require 的解析基准是**本测试文件**
 * （scripts/），路径会跑到项目外面去。所以转译后把相对 specifier 改写成绝对路径，
 * 顺便按 Node 的规则补 `.js`（TS 里省略了扩展名）。
 */
function loadTs(rel, exportNames) {
  const src = read(rel);
  const out = esbuild.transformSync(src + '\nmodule.exports = { ' + exportNames.join(', ') + ' };', {
    loader: 'tsx',
    format: 'cjs'
  });
  const code = out.code.replace(/require\("([^"]+)"\)/g, (_m, spec) => {
    if (!spec.startsWith('.')) return 'require(' + JSON.stringify(spec) + ')';
    const abs = path.resolve(path.dirname(path.join(ROOT, rel)), spec);
    const withJs = fs.existsSync(abs + '.js') ? abs + '.js' : abs;
    return 'require(' + JSON.stringify(withJs) + ')';
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
}

/* ---------- 0. 改过的文件至少还得能转译（项目里没有 tsc，这条就是语法闸） ---------- */
for (const rel of [
  'src/components/CollectionPage.tsx',
  'src/components/RecordForm.tsx',
  'src/components/SiteBaseUrlField.tsx',
  'src/components/IoIntroModal.tsx',
  'src/features/env/EnvSwitcher.tsx',
  'src/features/env/listColumns.tsx',
  'src/features/env/resolve.ts'
]) {
  let ok = true;
  let err = '';
  try {
    esbuild.transformSync(read(rel), { loader: 'tsx' });
  } catch (e) {
    ok = false;
    err = e.message;
  }
  check('语法：' + path.basename(rel) + ' 能转译', ok, err);
}

const { siteIsEnv } = require(path.join(ROOT, 'shared', 'envResolve.js'));
const { siteBaseUrlState, siteFormBlockers, siteFieldHint, BASE_URL_HINT, URL_FIELD_HINT, NO_DOMAIN_HINT, LOOKS_WRONG_HINT } = loadTs(
  'src/features/env/siteBaseUrl.ts',
  ['siteBaseUrlState', 'siteFormBlockers', 'siteFieldHint', 'BASE_URL_HINT', 'URL_FIELD_HINT', 'NO_DOMAIN_HINT', 'LOOKS_WRONG_HINT']
);
const { planSiteEnvToggle, applySiteEnvToggle, siteIsEnvRow } = loadTs('src/features/env/siteEnvToggle.ts', [
  'planSiteEnvToggle',
  'applySiteEnvToggle',
  'siteIsEnvRow'
]);
const { apiCellMeta, countHeaderLines, countApiParams, bodyTypeLabel } = loadTs('src/features/env/apiCell.ts', [
  'apiCellMeta',
  'countHeaderLines',
  'countApiParams',
  'bodyTypeLabel'
]);
const { HEADER_ACTION_DESC, OPTION_MANAGE_DESC, MENU_DESC_MAX, menuDescLen, menuDescOf, manageDescOf } = loadTs(
  'src/components/headerActionText.ts',
  ['HEADER_ACTION_DESC', 'OPTION_MANAGE_DESC', 'MENU_DESC_MAX', 'menuDescLen', 'menuDescOf', 'manageDescOf']
);

const envSwitcherSrc = read('src/features/env/EnvSwitcher.tsx');
const listColumnsSrc = read('src/features/env/listColumns.tsx');
const collSrc = read('src/components/CollectionPage.tsx');
const formSrc = read('src/components/RecordForm.tsx');

/** 「设为环境」那条异步链路的结果（等所有同步断言跑完再收尾） */
let pending = Promise.resolve();

/* ============================================================
 * 1. EnvSwitcher：只列环境、空态说清、不悄悄退回全列
 * ============================================================ */
{
  const withAsEnv = [{ id: 'a', data: { asEnv: true } }];
  const off = [{ id: 'b', data: { asEnv: false } }];
  const legacy = [{ id: 'c', data: { name: '老记录' } }];
  const mixed = [{ id: 'a', data: { asEnv: true } }, { id: 'b', data: { asEnv: false } }, ...legacy];

  check('过滤：asEnv===true 算环境', siteIsEnv(withAsEnv[0]) === true, siteIsEnv(withAsEnv[0]));
  check('过滤：asEnv===false 不算环境', siteIsEnv(off[0]) === false, siteIsEnv(off[0]));
  check('过滤：老记录（缺 asEnv）继续算环境（升级不一夜清空）', siteIsEnv(legacy[0]) === true, siteIsEnv(legacy[0]));
  check(
    '过滤：混合三条只留下 true 与老记录两条',
    mixed.filter((s) => siteIsEnv(s)).map((s) => s.id).join(',') === 'a,c',
    mixed.filter((s) => siteIsEnv(s)).map((s) => s.id)
  );

  check('组件：options 由 envSites 生成（不是 env.sites 全列）', /envSites\.map\(/.test(envSwitcherSrc), 'no envSites.map');
  check(
    '组件：过滤用的是 shared 的 siteIsEnv（没有第二份判断）',
    /env\.sites\.filter\(\(s: any\) => siteIsEnv\(s\)\)/.test(envSwitcherSrc),
    'no filter'
  );
  check('组件：没有退回全列（不存在 env.sites.map 直接建 options）', !/env\.sites\.map\(/.test(envSwitcherSrc), 'fallback found');
  check(
    '组件：空态文案说「还没有站点被设为环境」',
    /还没有站点被设为环境/.test(envSwitcherSrc),
    'no empty text'
  );
  check('组件：空态挂在 notFoundContent 上（不是一个永远塞不满的占位）', /notFoundContent=\{emptyText\}/.test(envSwitcherSrc), 'no wire');
  check('组件：没有环境时下拉禁用（点开也是空，别让人点）', /disabled=\{saving \|\| !envSites\.length\}/.test(envSwitcherSrc), 'not disabled');
  check('组件：当前环境指向非环境站点时，胶囊说「已取消」而不是照旧显示根地址', /当前环境已取消/.test(envSwitcherSrc), 'no orphan text');
}

/* ============================================================
 * 2. 「设为环境」的落盘通道：只翻一位、整份 data 回写、走 saveRecord
 * ============================================================ */
{
  const site = { id: 's1', updated_at: 1700000000000, data: { name: 'CRM 测试', url: 'https://test.example.com', baseUrl: '', asEnv: false } };
  const plan = planSiteEnvToggle(site, true);
  check('plan：ok 且指向 sites 集合', plan.ok === true && plan.payload && plan.payload.collection === 'sites', plan);
  check('plan：只把 asEnv 翻成 true', plan.payload.data.asEnv === true, plan.payload && plan.payload.data);
  check(
    'plan：其它字段原样带回（只传 {asEnv} 会把名字/地址清空）',
    plan.payload.data.name === 'CRM 测试' && plan.payload.data.url === 'https://test.example.com' && plan.payload.data.baseUrl === '',
    plan.payload.data
  );
  check('plan：带 baseUpdatedAt 做乐观锁', plan.payload.baseUpdatedAt === 1700000000000, plan.payload.baseUpdatedAt);
  check('plan：没有 id → 拒绝并给人话原因', planSiteEnvToggle({ data: {} }, true).ok === false, planSiteEnvToggle({ data: {} }, true));

  const src = read('src/features/env/siteEnvToggle.ts');
  check('通道：默认走 api.saveRecord（仓库里没有 api.records("update")）', /api\.saveRecord\(payload\)/.test(src), 'no saveRecord');
  check('通道：没有偷偷改成整表重存', !/api\.(records|replaceAll)\(/.test(code(src)), 'unexpected channel');
  check('行状态：统一转给 shared 的 siteIsEnv', siteIsEnvRow({ data: { asEnv: false } }) === false && siteIsEnvRow({ data: {} }) === true, 'bad row state');

  /* 真的跑一遍（注入假 saver），确认「传出去的就是 plan 里的 payload」+ conflict 不被当错误 */
  const calls = [];
  const fakeSave = (p) => {
    calls.push(p);
    return Promise.resolve({ id: p.id });
  };
  const p1 = applySiteEnvToggle(site, true, fakeSave);
  const p2 = applySiteEnvToggle(site, false, () => Promise.resolve({ conflict: true }));
  // 注意：不能在这里 `return`（CJS 顶层 return 会把整个模块提前结束，后面的断言全不跑）
  pending = Promise.all([p1, p2]).then(([a, b]) => {
    check('调用：save 收到的就是 plan 的 payload', calls.length === 1 && calls[0].data.asEnv === true && calls[0].collection === 'sites', calls);
    check('调用：成功 → ok', a.ok === true && a.conflict === false, a);
    check('调用：conflict 单独标记（提示刷新，不弹红）', b.ok === false && b.conflict === true, b);

    /* CollectionPage 的接线：handler 存在、只翻一位、改完刷新 */
    check('接线：列表页有 onToggleEnv 且交给 useEnvColumns', /onToggleEnv/.test(collSrc) && /useEnvColumns\(conf\.key, all, \{ onToggleEnv, busyEnvId \}\)/.test(collSrc), 'not wired');
    check('接线：切换后刷新列表 + 环境缓存', /applySiteEnvToggle\(site, next\)/.test(collSrc) && /refreshEnv\(\)/.test(collSrc), 'no refresh');
    check('接线：新建站点显式写 asEnv:false（不污染下拉）', /setFormPrefill\(conf\.key === 'sites' \? \{ asEnv: false \} : null\)/.test(collSrc), 'no explicit default');
    check('接线：prefill 里非字段键（asEnv）会被带进表单数据', /for \(const k of Object\.keys\(extra\)\) if \(!\(k in init\)\) init\[k\] = extra\[k\]/.test(formSrc), 'prefill dropped');
    check('列表：站点列有切换入口（未点亮 = 文字按钮「设为环境」）', /设为环境/.test(listColumnsSrc), 'no button');
    check('列表：已点亮显示绿色小标签「环境」，且不是 ⭐', /site-env-tag/.test(listColumnsSrc) && !/⭐/.test(code(listColumnsSrc)), 'bad marker');
  });
}

/* ============================================================
 * 3. 根地址：留空派生 / 纯路径转必填 / 手填不带协议要提醒
 * ============================================================ */
function runRest() {
  const withDomain = siteBaseUrlState('https://test.example.com/admin', '');
  check('派生：地址有域名 + 根地址留空 → auto 且值 = 域名', withDomain.source === 'auto' && withDomain.effective === 'https://test.example.com', withDomain);
  check('派生：placeholder 就是这个自动值（用户看得到「不填会是什么」）', withDomain.placeholder === 'https://test.example.com', withDomain.placeholder);
  check('派生：灰字写明「自动：…」', /自动：https:\/\/test\.example\.com/.test(withDomain.derivedNote), withDomain.derivedNote);
  check('派生：留空是否合格 —— 不拦（needsManual=false）', withDomain.needsManual === false, withDomain.needsManual);
  check('派生：常驻说明是那句「留空 = 按地址的域名自动补」', withDomain.hint === BASE_URL_HINT && /留空 = 按地址的域名自动补/.test(BASE_URL_HINT), withDomain.hint);
  check('派生：常驻说明提到「只有接口不在同一个域名下才需要手填」', /同一个域名下才需要手填/.test(BASE_URL_HINT), BASE_URL_HINT);

  const manual = siteBaseUrlState('https://test.example.com/admin', 'https://api.example.com');
  check('手填：手填优先（source=manual，值取手填）', manual.source === 'manual' && manual.effective === 'https://api.example.com', manual);
  check('手填：灰字说明清空就回到自动', /清空就回到自动/.test(manual.derivedNote), manual.derivedNote);

  const purePath = siteBaseUrlState('/admin', '');
  check('纯路径：算不出域名（noDomain）', purePath.noDomain === true && purePath.auto === '', purePath);
  check('纯路径：根地址转必填（needsManual）', purePath.needsManual === true, purePath.needsManual);
  check('纯路径：提示「地址里没有域名，根地址得自己填」', purePath.derivedNote === NO_DOMAIN_HINT, purePath.derivedNote);
  check('纯路径：保存前拦截返回同一条提示', eq(siteFormBlockers('sites', { url: '/admin', baseUrl: '' }), [NO_DOMAIN_HINT]), siteFormBlockers('sites', { url: '/admin', baseUrl: '' }));
  check('纯路径 + 已手填根地址 → 放行', siteFormBlockers('sites', { url: '/admin', baseUrl: 'https://a.com' }).length === 0, siteFormBlockers('sites', { url: '/admin', baseUrl: 'https://a.com' }));
  check('拦截只管 sites（别的集合不受影响）', siteFormBlockers('apis', { url: '/admin', baseUrl: '' }).length === 0, siteFormBlockers('apis', { url: '/admin' }));

  const noProto = siteBaseUrlState('https://test.example.com', 'test.com');
  check('手填不带协议：「看着不像完整地址」要提醒', noProto.looksWrong === true && noProto.warn === LOOKS_WRONG_HINT, noProto);
  check('手填不带协议：不谎称为自动值（source 仍是 manual）', noProto.source === 'manual', noProto.source);

  /*
   * 中间态：地址还一个字没填（新建站点只填了名字就想保存）。
   * 这不是「填错了」，不能判红 —— 冒烟脚本的「新增网站」就是这条路径，
   * 拦下来会把「先建站点、地址稍后补」这条路堵死。
   */
  const emptyUrl = siteBaseUrlState('', '');
  check('空地址：不转必填（那只是还没填，不是填错）', emptyUrl.needsManual === false, emptyUrl);
  check('空地址：灰字说「地址填好之后自动补」，不是红字说缺域名', /地址填好之后[\s\S]*自动补/.test(emptyUrl.derivedNote), emptyUrl.derivedNote);
  check('空地址：保存不拦（只填名字的站点照样能存）', siteFormBlockers('sites', { url: '', baseUrl: '' }).length === 0, siteFormBlockers('sites', { url: '', baseUrl: '' }));
  check('纯路径仍然必填（规则没被放宽）', siteBaseUrlState('/admin', '').needsManual === true, siteBaseUrlState('/admin', ''));

  check('地址框下方：「填完整地址或路径」只对 sites.url 生效', siteFieldHint('sites', 'url') === URL_FIELD_HINT && siteFieldHint('sites', 'baseUrl') === '' && siteFieldHint('apis', 'url') === '', [
    siteFieldHint('sites', 'url'),
    siteFieldHint('sites', 'baseUrl')
  ]);
  check('表单：根地址字段换成派生行组件（不再是普通输入框）', /conf\.key === 'sites' && f\.key === 'baseUrl'/.test(formSrc) && /SiteBaseUrlField/.test(formSrc), 'not replaced');
  check('表单：地址字段那行灰字已挂上', /siteFieldHint\(conf\.key, f\.key\)/.test(formSrc), 'hint not wired');
  check('表单：保存前跑 siteFormBlockers（纯路径不写空根地址）', /siteFormBlockers\(conf\.key, data\)/.test(formSrc), 'no blocker');
}

/* ============================================================
 * 4. 接口记录「一眼看完」：方法徽标 + 现算的第二行
 * ============================================================ */
{
  const rec = {
    id: 'api1',
    data: {
      name: '退款接口',
      method: 'post',
      url: 'https://test.example.com/pay/refund?x=1',
      headers: 'Content-Type: application/json\nAuthorization: Bearer x\n\n',
      bodyType: 'json',
      body: '{"a":1}',
      paramTable: [{ name: 'orderId' }, { name: '' }, { name: 'amount' }]
    }
  };
  const meta = apiCellMeta(rec);
  check('接口格：方法大写', meta.method === 'POST', meta.method);
  check('接口格：方法色跟随 METHOD_OPTIONS（不另起配色）', typeof meta.color === 'string' && meta.color.length > 0, meta.color);
  check('接口格：路径从完整地址里剥出来（带查询串）', meta.path === '/pay/refund?x=1', meta.path);
  check('接口格：参数数按 paramTable 数（空行不算）', meta.paramCount === 2, meta.paramCount);
  check('接口格：头数按行数（空行不算）', meta.headerCount === 2, meta.headerCount);
  check('接口格：body 类型短标签 JSON', meta.bodyLabel === 'JSON', meta.bodyLabel);
  check(
    '接口格：第二行整句 = 路径 · N 参数 · N 头 · body',
    meta.meta === '/pay/refund?x=1 · 2 参数 · 2 头 · JSON',
    meta.meta
  );
  check('接口格：没填方法 → GET（和表单默认一致）', apiCellMeta({ data: {} }).method === 'GET', apiCellMeta({ data: {} }).method);
  check('接口格：bodyType=none 且无正文 → 「无」', bodyTypeLabel({ bodyType: 'none', body: '' }) === '无', bodyTypeLabel({ data: {} }));
  check('接口格：bodyType 空但有正文（老记录）→ 不谎称「无」', bodyTypeLabel({ body: '{"a":1}' }) === 'raw', bodyTypeLabel({ body: '{"a":1}' }));
  check('接口格：没有路径时给「（没有路径）」而不是空白', apiCellMeta({ data: {} }).path === '（没有路径）', apiCellMeta({ data: {} }).path);
  check('接口格：params 文本兜底按非空行数', countApiParams({ params: 'a=1\n\nb=2\n' }) === 2, countApiParams({ params: 'a=1\n\nb=2\n' }));
  check('接口格：headers 数组形态也能数', countHeaderLines(['a: 1', '  ', 'b: 2']) === 2, countHeaderLines(['a: 1', '  ', 'b: 2']));

  check('列表页：接口格走 apiCellMeta', /apiCellMeta\(r\)/.test(collSrc), 'not used');
  check('列表页：第二行挂 .title-meta', /title-meta muted/.test(collSrc), 'no meta row');

  /* 「环境」列：绑定站点的三种文案 */
  check('环境列：没绑 → 灰字「跟随」', /跟随/.test(listColumnsSrc), 'no follow');
  check('环境列：绑定的站点不是环境 → 灰「非环境」+ 名字', /非环境/.test(listColumnsSrc), 'no non-env');
  check('环境列：绑定站点用 shared 的 siteIsEnv 判，不自己写 === true', /siteIsEnv\(bound\)/.test(listColumnsSrc), 'own check');
  /* 「用例」列：跨集合现数 */
  check('用例列：跨集合现数（api.linkCounts），不缓存成字段', /linkCounts/.test(listColumnsSrc), 'no linkCounts');
  check('用例列：列名就是「用例」', /'用例'/.test(listColumnsSrc), 'no title');
  /* 完整地址降权 */
  const w = /key: 'envFullUrl'[\s\S]{0,400}?weight:\s*([\d.]+)/.exec(listColumnsSrc);
  check('完整地址：weight 降到 1.6 左右（信息与环境列重叠）', !!w && Number(w[1]) >= 1.4 && Number(w[1]) <= 1.8, w && w[1]);
  check('接口没有「健康」列（接口没有体检规则，硬造就是假绿灯）', !/health|健康/.test(listColumnsSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'health column found');
}

/* ============================================================
 * 5. 「⋯」菜单文案：一句话、不超过 12 字，细节挪到点击之后
 * ============================================================ */
{
  const allDesc = Object.assign({}, HEADER_ACTION_DESC, OPTION_MANAGE_DESC);
  for (const k of Object.keys(allDesc)) {
    check('菜单文案 ≤ ' + MENU_DESC_MAX + ' 字：' + k + '（' + allDesc[k] + '）', menuDescLen(allDesc[k]) <= MENU_DESC_MAX, menuDescLen(allDesc[k]));
  }
  check('菜单文案：都只讲「做什么」，不带实现细节（.json/日期/别名）', Object.keys(allDesc).every((k) => !/\.json|日期|别名|不含密码/.test(allDesc[k])), allDesc);
  check('菜单文案：importData 一句话', menuDescOf('importData') === HEADER_ACTION_DESC.importData, menuDescOf('importData'));
  check('菜单文案：未知动作给兜底（不会渲染成空）', menuDescOf('nope') === HEADER_ACTION_DESC.refresh, menuDescOf('nope'));
  check('菜单文案：管理项也有说明且受同一上限约束', menuDescLen(manageDescOf('module')) <= MENU_DESC_MAX && menuDescLen(manageDescOf('project')) <= MENU_DESC_MAX, [
    manageDescOf('module'),
    manageDescOf('project')
  ]);

  check('菜单：CollectionPage 不再自带长段说明', /const headerActionDesc = \(action: HeaderAction\): React\.ReactNode => <div>\{menuDescOf\(action\)\}<\/div>/.test(collSrc), 'old desc still there');
  check('菜单：管理项说明也走 manageDescOf', /manageDescOf\(optionManageKind\)/.test(collSrc), 'not wired');

  /* 细节挪到点击之后的弹窗第一屏（并且旧测试仍认得的那些话还在） */
  check('弹窗：三个 I/O 动作都先过说明弹窗', /setIoIntro\('import'\)/.test(collSrc) && /setIoIntro\('template'\)/.test(collSrc) && /setIoIntro\('export'\)/.test(collSrc), 'no intro modal');
  check('弹窗：导入说明含「从 JSON 备份文件」「合并」「只认 .json」', /从 JSON 备份文件/.test(collSrc) && /合并/.test(collSrc) && /只认 \.json/.test(collSrc), 'import details missing');
  check('弹窗：导出说明含条数、「存到桌面」「不含密码明文」「导出含密码」', /把「\{conf\.name\}」的[\s\S]{0,80}?条/.test(collSrc) && /存到桌面/.test(collSrc) && /不含密码明文/.test(collSrc) && /导出含密码/.test(collSrc), 'export details missing');
  check('弹窗：模板说明含「导入模板」', /导入模板/.test(collSrc), 'template details missing');

  /*
   * 接口列表「一眼看完」落地后的两条反向守卫（v0.81.3）：
   *
   * ① 方法徽标已经在名称格里了，就别再单出一列「方法」白占宽度 —— 有人把
   *    shared/collections.js 的 listFields 加回 'method' 就会在这里红。
   * ② 「是不是接口记录」必须按字段声明判断：写死 conf.key === 'apis' 会让下一个
   *    带 method 字段的集合再翻一次车（test-module-field.cjs 也有同类守卫）。
   */
  const collDef = read('shared/collections.js');
  const apisBlock = collDef.slice(collDef.indexOf("key: 'apis'"), collDef.indexOf("key: 'pages'"));
  check(
    '接口集合不再单独出「方法」列（徽标已在名称格里）',
    /listFields:\s*\[\s*\]/.test(apisBlock) && !/listFields:\s*\[[^\]]*'method'/.test(apisBlock),
    'method list column came back'
  );
  /* 注释里常把这句当反例写出来（\"不写 conf.key === 'apis'\"），判定前先剥注释 */
  const collCode = collSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  check(
    '「是不是接口记录」按字段声明判断（不写死集合 key）',
    /hasApiMethod/.test(collCode) && !/conf\.key === 'apis'/.test(collCode),
    'collection key hardcoded again'
  );
}

/* ---------- 汇总 ---------- */
pending
  .then(() => {
    runRest();
  })
  .catch((e) => {
    check('异步链路没炸', false, e && e.message ? e.message : String(e));
  })
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log('===== 站点环境 UI 测试 =====');
    for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
    console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
    process.exit(failed.length ? 1 : 0);
  });
