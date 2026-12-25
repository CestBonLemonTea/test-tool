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
const { COLLECTIONS } = require(require('path').join(__dirname, '..', 'shared', 'collections.js'));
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
    /* v0.92.3：改为读能力开关 —— 配置声明 sites.formPrefillAsEnv=false，列表页据此预填 */
check(
  '接线：新建站点显式写 asEnv:false（不污染下拉）',
  (() => {
    const sites = COLLECTIONS.find((c) => c.key === 'sites');
    const confOk = !!(sites && sites.capabilities && sites.capabilities.formPrefillAsEnv === false);
    const codeOk = /capabilitiesOf\(conf\)\.formPrefillAsEnv/.test(collSrc);
    return confOk && codeOk;
  })(),
  'formPrefillAsEnv 未接通'
);
    check('接线：prefill 里非字段键（asEnv）会被带进表单数据', /for \(const k of Object\.keys\(extra\)\) if \(!\(k in init\)\) init\[k\] = extra\[k\]/.test(formSrc), 'prefill dropped');
    /* v1.13.1：点完切换这一行会被置顶重排，弹出气泡的节点从鼠标底下移走收不到 mouseleave，
       所以 SiteEnvToggle 的气泡必须受控，并在点击/按键切换时立刻置 false。 */
    const toggleFn = (code(listColumnsSrc).match(/function SiteEnvToggle\b[\s\S]*?\n\}/) || [''])[0];
    /* v1.13.2：未点亮不再用文字按钮，和已点亮一样是「环境」Tag，只是灰色（color default）；两种状态都可点/可键盘切 */
    const toggleTags = toggleFn.match(/<Tag\b[^>]*>[\s\S]*?<\/Tag>/g) || [];
    check(
      '列表：站点列有切换入口（未点亮 = 灰色「环境」标签，不再是「设为环境」文字按钮）',
      toggleTags.length === 2 && /color="green"/.test(toggleTags[0]) && /color="default"/.test(toggleTags[1]) &&
        /site-env-tag-off/.test(toggleTags[1]) && !/<Button\b/.test(toggleFn) && !/^\s*设为环境\s*$/m.test(toggleFn),
      toggleTags.join(' | ') || 'no tag'
    );
    check(
      '列表：已点亮是绿色「环境」标签、未点亮是灰色「环境」标签（两种状态都显示「环境」两个字，且都能点/键盘切）',
      toggleTags.length === 2 && toggleTags.every((t) => />\s*环境\s*<\/Tag>$/.test(t)) &&
        toggleTags.every((t) => /role="button"/.test(t) && /tabIndex=\{0\}/.test(t) && /onClick=\{fire\}/.test(t) && /onKeyDown=\{onKey\}/.test(t)) &&
        /aria-pressed=\{true\}/.test(toggleTags[0]) && /aria-pressed=\{false\}/.test(toggleTags[1]) &&
        /color="green"/.test(toggleTags[0]) && /className="site-env-tag"/.test(toggleTags[0]) &&
        /color="default"/.test(toggleTags[1]) &&
        /site-env-tag-busy/.test(toggleFn) && /aria-busy=\{busy \? true : undefined\}/.test(toggleFn) &&
        !/⭐/.test(code(listColumnsSrc)),
      toggleTags.join(' | ') || 'bad marker'
    );
    const toggleTips = toggleFn.match(/<Tooltip\b[^>]*>/g) || [];
    check(
      '列表：切换入口的气泡是受控的（open + onOpenChange），没有裸 Tooltip',
      toggleTips.length === 2 && toggleTips.every((t) => /open=\{tipOpen\}/.test(t) && /onOpenChange=\{onTipOpenChange\}/.test(t)),
      toggleTips.join(' | ') || 'SiteEnvToggle 里没找到 Tooltip'
    );
    const fireFn = (toggleFn.match(/const fire = [\s\S]*?\n {2}\};/) || [''])[0];
    check(
      '列表：鼠标点切换时先收起气泡（行重排后不会残留）',
      /setTipOpen\(false\)/.test(fireFn) && /onToggle\(site, !on\)/.test(fireFn) && fireFn.indexOf('setTipOpen(false)') < fireFn.indexOf('onToggle(site, !on)'),
      fireFn || '没找到 fire'
    );
    /* 只关自己不够：置顶后别的行滑到鼠标底下，Chrome 会补发 mouseenter 把它的气泡弹出来。
       所以点击时必须落闸（真实 pointermove/mousemove 才放行），闸期间 onOpenChange(true) 被忽略。 */
    const srcCode = code(listColumnsSrc);
    const gateFn = (srcCode.match(/function muteSiteEnvTipUntilPointerMoves\(\)[\s\S]*?\n\}/) || [''])[0];
    check(
      '列表：点击切换时落闸，鼠标真的动了才放行（pointermove + mousemove）',
      /onToggle\(site, !on\)/.test(fireFn) && fireFn.indexOf('muteSiteEnvTipUntilPointerMoves()') >= 0 && fireFn.indexOf('muteSiteEnvTipUntilPointerMoves()') < fireFn.indexOf('onToggle(site, !on)'),
      fireFn || '没找到 fire'
    );
    check(
      '列表：闸期间布局变化补发的 hover 不弹气泡；放行时摘掉两个监听',
      /siteEnvTipMuted\s*=\s*true/.test(gateFn) && /pointermove['"],\s*release/.test(gateFn) && /mousemove['"],\s*release/.test(gateFn) &&
        /if \(next && siteEnvTipMuted\) return;/.test(srcCode) && /setTipOpen\(next\);/.test(srcCode),
      gateFn || '没找到闸'
    );
    const keyFn = (toggleFn.match(/const onKey = [\s\S]*?\n {2}\};/) || [''])[0];
    check(
      '列表：键盘 Enter/空格切换时也收起气泡（键盘不落闸，免得挡住下一次 Tab 的提示）',
      /setTipOpen\(false\)/.test(keyFn) && keyFn.indexOf('setTipOpen(false)') < keyFn.indexOf('onToggle(site, !on)') && !/muteSiteEnvTipUntilPointerMoves/.test(keyFn),
      keyFn || '没找到 onKey'
    );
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
  check('派生：常驻说明是那句「留空自动补域名」', withDomain.hint === BASE_URL_HINT && /留空自动补域名/.test(BASE_URL_HINT), withDomain.hint);
  check('派生：常驻说明提到「接口不在同一域名下才需手填」', /接口不在同一域名下才需手填/.test(BASE_URL_HINT), BASE_URL_HINT);

  const manual = siteBaseUrlState('https://test.example.com/admin', 'https://api.example.com');
  check('手填：手填优先（source=manual，值取手填）', manual.source === 'manual' && manual.effective === 'https://api.example.com', manual);
  check('手填：灰字说明清空回到自动', /清空回到自动/.test(manual.derivedNote), manual.derivedNote);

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
  check('空地址：灰字说「填了地址，这里留空会自动补」，不是红字说缺域名', /填了地址[\s\S]*留空会自动补/.test(emptyUrl.derivedNote), emptyUrl.derivedNote);
  check('空地址：保存不拦（只填名字的站点照样能存）', siteFormBlockers('sites', { url: '', baseUrl: '' }).length === 0, siteFormBlockers('sites', { url: '', baseUrl: '' }));
  check('纯路径仍然必填（规则没被放宽）', siteBaseUrlState('/admin', '').needsManual === true, siteBaseUrlState('/admin', ''));

  check('地址框下方：「填完整地址或路径」只对 sites.url 生效', siteFieldHint('sites', 'url') === URL_FIELD_HINT && siteFieldHint('sites', 'baseUrl') === '' && siteFieldHint('apis', 'url') === '', [
    siteFieldHint('sites', 'url'),
    siteFieldHint('sites', 'baseUrl')
  ]);
  /* v0.92.3：根地址派生行改由 capabilities.envUrlHint 驱动 */
check(
  '表单：根地址字段换成派生行组件（不再是普通输入框）',
  (() => {
    const sites = COLLECTIONS.find((c) => c.key === 'sites');
    const confOk = !!(sites && sites.capabilities && sites.capabilities.envUrlHint === true);
    const codeOk = /envUrlHint && f\.key === 'baseUrl'/.test(formSrc) && /SiteBaseUrlField/.test(formSrc);
    return confOk && codeOk;
  })(),
  'envUrlHint 未接通'
);
  check('表单：地址字段那行灰字已挂上', /siteFieldHint\(conf\.key, f\.key\)/.test(formSrc), 'hint not wired');
  check('表单：保存前跑 siteFormBlockers（纯路径不写空根地址）', /siteFormBlockers\(conf\.key, data\)/.test(formSrc), 'no blocker');

  /*
   * v0.81.3 评审：警告行 + 常驻说明原来各占一行，加上派生说明就是三行灰字。
   * 现在必须合并成同一个节点里的两段（警告用内联 span 上色）。
   * 源级断言：scripts 里没有 DOM 渲染能力，只能钉住结构契约。
   */
  const baseUrlSrc = read('src/components/SiteBaseUrlField.tsx');
  check(
    '说明行：警告与常驻说明合并成一个节点（不许再各占一行）',
    (baseUrlSrc.match(/className="site-baseurl-hint"/g) || []).length === 1,
    'hint node count'
  );
  check('说明行：警告以内联 span 出现（不是独立一行）', /<span className="site-baseurl-warn">/.test(baseUrlSrc), 'warn not inline');
  check(
    '说明行：不用「；」去接一个已经以句号结尾的警告（会拼出「。；」）',
    !/st\.warn \+ '；' \+ st\.hint/.test(baseUrlSrc),
    'bad separator'
  );
  check(
    '说明行：还没填地址时不渲染常驻说明（它与派生说明完全重复）',
    /st\.source === 'none' \? null/.test(baseUrlSrc),
    'hint still rendered on empty url'
  );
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

/* ============================================================
 * 6. 两个「环境」列不再撞名 + 根地址分得出「自动 / 手填」（v0.82.0）
 *
 * 撞名的代价不是报错，是**用户扫表头时读不懂**：站点列表上「环境开关」
 * （算不算当前环境）和字段列「环境」（测试/预发/生产）挨着，两边都含「环境」，
 * 于是「这条站点属于哪个环境」这件事谁也没说清。所以这里守两件事：
 *   ① 两个表头的可见文字不能再都含「环境」；
 *   ② 表头必须挂 Tooltip 把「这一列管什么」写下来（文字短了，解释不能少）。
 * 另外守住「只改列表表头」：shared/collections.js 里字段的 label 还得是「环境」，
 * 表单/详情/导入导出都还靠它。
 * ============================================================ */
{
  const seg = (key, len) => {
    const i = listColumnsSrc.indexOf("key: '" + key + "'");
    return i < 0 ? '' : listColumnsSrc.slice(i, i + (len || 1400));
  };

  check('表头：站点「算不算环境」那列不再叫「环境开关」', !/环境开关/.test(code(listColumnsSrc)), 'old title came back');
  const asEnvSeg = seg('envAsEnv');
  check('表头：改叫「可切换」且不含「环境」两字（与「环境类型」去撞）', /可切换/.test(asEnvSeg) && !/<span>环境/.test(asEnvSeg), asEnvSeg.slice(0, 220));
  check(
    '表头：可切换挂 Tooltip，说清「进不进右上角环境下拉」+ 怎么取消/加入',
    /会不会出现在右上角「当前环境」下拉里/.test(asEnvSeg) && /灰色「环境」点一下加入/.test(asEnvSeg) && /绿色「环境」点一下取消/.test(asEnvSeg),
    asEnvSeg.slice(0, 320)
  );
  check('表头：Tooltip 包在列 title 的 ReactNode 里（antd 列 title 吃 ReactNode）', /key: 'envAsEnv',[\s\S]{0,160}?title: \(\s*[\s\S]{0,120}?<Tooltip/.test(listColumnsSrc), 'title is not a ReactNode tooltip');

  /*
   * v0.82.0 复评：一开始把字段列表头改成「环境类型」，1000px 窗口实测那列只有约 60px，
   * 四字表头直接被截成「环境...」—— 比原来的问题更难看。
   * 现在改成：字段表头保持「环境」，靠「可切换」这个名字 + 两处 Tooltip 区分语义。
   * 断言方向也随之改成「不许再出现环境类型这个更长的名字」。
   */
  check(
    '表头：字段列表头保持「环境」（不再改成被截断的「环境类型」）',
    !/环境类型/.test(code(collSrc)),
    'list header override came back'
  );
  check(
    '表头：两列去撞靠「可切换」+ Tooltip，不靠加长字段表头',
    /可切换/.test(listColumnsSrc) && /会不会出现在右上角「当前环境」下拉里/.test(listColumnsSrc),
    'semantics not disambiguated'
  );
  const collDefSrc = read('shared/collections.js');
  check(
    '表头：只改列表表头，shared/collections.js 的字段 label 仍是「环境」',
    /\{\s*key:\s*'env',\s*label:\s*'环境'/.test(collDefSrc),
    'form label was renamed too'
  );

  /* 接口记录页的「环境」（绑定站点）列：文字不变，但要有 Tooltip */
  const boundSeg = seg('envBound');
  check('接口记录「环境」列：可见文字仍是「环境」（绑定站点，不是环境类型）', /<span>环境<\/span>/.test(boundSeg), boundSeg.slice(0, 220));
  check('接口记录「环境」列：Tooltip 说清「绑定哪个站点；留空=跟随当前环境」', /留空=跟随右上角当前环境/.test(boundSeg), boundSeg.slice(0, 320));

  /* 根地址列：手填 vs 派生 */
  const baseSeg = seg('envBaseUrl', 3000);
  const baseCode = code(baseSeg);
  check('根地址：派生判定只认 shared 的 siteBaseUrlSourceOf', /siteBaseUrlSourceOf\(row\)/.test(baseCode), 'not using shared judge');
  check('根地址：前端不再自己拼 origin（mod 就分叉两套拼法）', !/originOf|new URL\(/.test(baseCode), 'own origin parsing came back');
  check('根地址：派生的值弱化为灰字并加「自动」后缀', /className="muted"/.test(baseSeg) && /<span className="muted">自动<\/span>/.test(baseSeg), 'no auto suffix');
  check('根地址：Tooltip 写清「留空 = 按地址域名自动补」', /留空 = 按地址域名自动补/.test(baseSeg), 'no hint');

  /* 判定函数本身（行为级，不只盯字符串） */
  const { siteBaseUrlSourceOf } = require(path.join(ROOT, 'shared', 'envResolve.js'));
  check('根地址来源：手填 → manual', siteBaseUrlSourceOf({ data: { url: 'https://a.com/x', baseUrl: 'https://b.com' } }) === 'manual', siteBaseUrlSourceOf({ data: { url: 'https://a.com/x', baseUrl: 'https://b.com' } }));
  check('根地址来源：留空 + 地址有域名 → auto', siteBaseUrlSourceOf({ data: { url: 'https://a.com/x', baseUrl: '' } }) === 'auto', siteBaseUrlSourceOf({ data: { url: 'https://a.com/x', baseUrl: '' } }));
  check('根地址来源：地址是纯路径 → none（派生不出来，别谎称自动）', siteBaseUrlSourceOf({ data: { url: '/admin', baseUrl: '' } }) === 'none', siteBaseUrlSourceOf({ data: { url: '/admin', baseUrl: '' } }));

  /*
   * v0.82.1 用户报的四件事（另外两件在 test-detail-placeholder.cjs 的 8.10）：
   *   · 列表一长，弹窗里的「保存」被推到最底下，得先翻到底才点得到；
   *   · 「可切换」列夹在两个字段列中间，读起来断句；
   *   · 环境条上那条地址是灰字，想复制得手动选中；
   *   · 接口「环境」格的提示一出来就盖住表头，还只能悬停在文字那一小段。
   *
   * 全是「布局问题」——不会报错、不会白屏，只有真点真量才看得见。
   * 所以这里按「约定」断：
   *   · 限高必须收在全局 `.ant-modal-body` 一处（逐个弹窗配就等于把约定抄 20 份）；
   *   · 「可切换」必须由列自述 tail，不许让 CollectionPage 按 key 特判；
   *   · 宽度计算仍要用完整 envCols —— 只按两段之一算，百分比总和就不到 100%（v0.81.3 踩过）。
   */
  const cssSrc = read('src/styles.css');
  check(
    '弹窗：正文限高收在全局 .ant-modal-body（一条规则管所有弹窗）',
    /\.ant-modal-body\s*\{[^}]*max-height:\s*calc\(100vh - 220px\)[^}]*overflow-y:\s*auto/.test(cssSrc),
    'no global modal body limit'
  );
  check(
    '弹窗：滚到尽头不把滚动传给背后的页面（overscroll-behavior: contain）',
    /\.ant-modal-body\s*\{[^}]*overscroll-behavior:\s*contain/.test(cssSrc),
    'no overscroll containment'
  );
  check(
    '弹窗：220 这个数写清了来路（表头 + 按钮区 + 边距），不是拍脑袋',
    /220[^\n]*\n?[\s\S]{0,400}?表头/.test(cssSrc) || /表头[\s\S]{0,200}?220/.test(cssSrc),
    'magic number undocumented'
  );
  check(
    '环境条：地址可点复制要有可点的外观（cursor: pointer）',
    /\.env-bar-base--copy\s*\{[^}]*cursor:\s*pointer/.test(cssSrc),
    'no copy affordance'
  );
  check(
    '环境条：生产黄底也要有单独的 hover 底色（普通底色在黄底上看不出来）',
    /\.env-bar--prod\s+\.env-bar-base--copy:hover/.test(cssSrc),
    'no prod hover variant'
  );
  check(
    '环境条：可复制的那段不许加 padding（会撑跳整条环境条的宽度）',
    !/\.env-bar-base--copy\s*\{[^}]*padding/.test(cssSrc),
    'padding added to copy span'
  );
  check(
    '环境条：键盘走到这里要看得见焦点环',
    /\.env-bar-base--copy:focus-visible/.test(cssSrc),
    'no focus ring'
  );

  const switcherSrc = read('src/features/env/EnvSwitcher.tsx');
  const switcherCode = code(switcherSrc); // 注释里会提到 navigator.clipboard 反例，断言只看代码
  check(
    '环境条：复制走 api.copy（file:// 下 navigator.clipboard 静默失败，v0.76.1 踩过）',
    /api\.copy\(\s*baseUrl/.test(switcherCode) && !/navigator\.clipboard/.test(switcherCode),
    'wrong clipboard path'
  );
  check(
    '环境条：复制那段有 role + aria-label（键盘 / 读屏可用）',
    /role="button"/.test(switcherCode) && /复制当前环境根地址/.test(switcherCode),
    'not accessible'
  );
  check(
    '环境条：没地址时不给可点外观（空态分支不能被一起改成可点）',
    /baseUrl\s*\?\s*\(/.test(switcherCode) && /env-bar-base--empty/.test(switcherCode),
    'empty branch not guarded'
  );

  check(
    '列序：「可切换」由列自述 tail（CollectionPage 不按 key 特判）',
    /tail:\s*true/.test(listColumnsSrc) && /envColsTail/.test(collSrc),
    'tail flag missing'
  );
  check(
    '列序：tail 列插在「更新时间」之后、「操作」之前',
    /envColsMid\s*=\s*[\s\S]{0,200}?envColsTail\s*=/.test(collSrc) &&
      /showUpdatedCol[\s\S]{0,400}?envColsTail\.map[\s\S]{0,400}?key:\s*'op'/.test(collSrc),
    'tail inserted at wrong place'
  );
  check(
    '列序：宽度计算仍用完整 envCols（只算两段之一会让百分比总和 < 100%）',
    /const envCols\b/.test(collSrc) && /totalWeight[\s\S]{0,160}envCols/.test(collSrc),
    'width allocator switched to a subset'
  );
  check(
    '接口「环境」格：hover 锚点是满宽块级（否则只有文字那一小段能悬停）',
    /CELL_ANCHOR_STYLE/.test(listColumnsSrc) && /display:\s*'block'/.test(listColumnsSrc),
    'no block anchor'
  );
  check(
    '接口「环境」格：提示朝下左开，别盖住表头',
    /placement="bottomLeft"/.test(listColumnsSrc),
    'tooltip still opens upward'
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
