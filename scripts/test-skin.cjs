/* 皮肤收口：只剩主题色 5 选 1（背景图/蒙版/透明度/文字深浅全部下线） */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

/* ============================================================
 * 0. WCAG 对比度：真算，不写死数字
 * ============================================================ */
const channel = (v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const luminance = (hex) => {
  const s = String(hex).replace('#', '');
  const n = parseInt(s, 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};
/** 对比度（1:1 ~ 21:1） */
const contrast = (a, b) => {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
};
const AA = 4.5;
const WHITE = '#ffffff';
const fmt = (r) => r.toFixed(2) + ':1';

/**
 * 去掉注释后再做「不许出现」的判断。
 *
 * 为什么要去注释：删功能时留下的说明注释里会写「背景蒙版 / --panel-alpha 已下线」，
 * 那是解释，不是引用。断言应该盯代码，别被注释误伤；反过来，
 * 注释里写什么都不影响「代码里确实没有」这个结论。
 */
const codeOnly = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');

/* ---------- 1. 主题定义：5 种，砍掉 cyan / orange ---------- */
const { THEMES, THEME_MAP, DEFAULT_THEME, getTheme } = require('../shared/themes.js');

check('主题只有 5 种', THEMES.length === 5, THEMES.map((t) => t.key));
check('主题键不重复', new Set(THEMES.map((t) => t.key)).size === THEMES.length, THEMES.map((t) => t.key));
check('已下线 cyan', !THEMES.some((t) => t.key === 'cyan'), THEMES.map((t) => t.key));
check('已下线 orange', !THEMES.some((t) => t.key === 'orange'), THEMES.map((t) => t.key));
check('THEME_MAP 里也没有 cyan 实体', !THEME_MAP.cyan, Object.keys(THEME_MAP));
check('THEME_MAP 里也没有 orange 实体', !THEME_MAP.orange, Object.keys(THEME_MAP));
check('默认仍是紫色', DEFAULT_THEME === 'purple', DEFAULT_THEME);

// 每个主题必须有三档颜色
for (const t of THEMES) {
  check(`${t.key} 有 primary/primaryText/soft`, !!(t.primary && t.primaryText && t.soft), {
    primary: t.primary,
    primaryText: t.primaryText,
    soft: t.soft
  });
  check(`${t.key} 三个颜色都是 hex`, [t.primary, t.primaryText, t.soft].every((c) => /^#[0-9a-f]{6}$/i.test(c)), t);
}

/* ---------- 2. 对比度守卫（这条是真算的） ---------- */
for (const t of THEMES) {
  const fill = contrast(t.primary, WHITE);
  check(`${t.key} primary 配白字 ≥4.5（实际 ${fmt(fill)}）`, fill >= AA, fmt(fill));

  const text = contrast(t.primaryText, WHITE);
  check(`${t.key} primaryText 压白底 ≥4.5（实际 ${fmt(text)}）`, text >= AA, fmt(text));

  // primaryText 必须比 primary 深一档，否则「文字色」和「填充色」分不出层级
  check(`${t.key} primaryText 深于 primary`, luminance(t.primaryText) < luminance(t.primary), {
    primary: t.primary,
    primaryText: t.primaryText
  });
}

/* ---------- 3. 老 key 迁移：按色相就近，不许掉回紫色 ---------- */
check('cyan 迁移到 blue', getTheme('cyan').key === 'blue', getTheme('cyan').key);
check('orange 迁移到 red', getTheme('orange').key === 'red', getTheme('orange').key);
check('迁移没掉回默认紫', getTheme('cyan').key !== DEFAULT_THEME && getTheme('orange').key !== DEFAULT_THEME, {
  cyan: getTheme('cyan').key,
  orange: getTheme('orange').key
});
check('未知 key 仍兜底默认', getTheme('nonexistent').key === DEFAULT_THEME, getTheme('nonexistent').key);
check('getTheme 正常返回', getTheme('blue').primary === THEME_MAP.blue.primary, getTheme('blue').primary);

/* ---------- 4. CSS 文字色 token ---------- */
const css = read('src', 'styles.css');
/** 去掉注释的 CSS，用于「不许出现」类断言 */
const cssCode = codeOnly(css);

/** 从 :root 里抠一个颜色 token，抠不到返回 null */
const cssToken = (name) => {
  const m = css.match(new RegExp('--' + name + ':\\s*(#[0-9a-f]{6})', 'i'));
  return m ? m[1] : null;
};
const bg = cssToken('bg');
const lineSoft = cssToken('line-soft');
const muted = cssToken('muted');
const text3 = cssToken('text-3');

check('有 --muted token', !!muted, muted);
check('有 --text-3 token', !!text3, text3);
check('有 --bg / --line-soft（对比度要用）', !!bg && !!lineSoft, { bg, lineSoft });

if (muted && text3 && bg && lineSoft) {
  check(`--muted 压白底 ≥4.5（实际 ${fmt(contrast(muted, WHITE))}）`, contrast(muted, WHITE) >= AA, muted);
  check(`--muted 压 --bg ≥4.5（实际 ${fmt(contrast(muted, bg))}）`, contrast(muted, bg) >= AA, muted);
  check(`--text-3 压白底 ≥4.5（实际 ${fmt(contrast(text3, WHITE))}）`, contrast(text3, WHITE) >= AA, text3);
  check(`--text-3 压 --bg ≥4.5（实际 ${fmt(contrast(text3, bg))}）`, contrast(text3, bg) >= AA, text3);
  check(`--text-3 压 --line-soft ≥4.5（实际 ${fmt(contrast(text3, lineSoft))}）`, contrast(text3, lineSoft) >= AA, text3);
  // 两档必须拉开差距，否则「次级 / 第三级」没有层级
  check('--text-3 比 --muted 浅（保留层级）', luminance(text3) > luminance(muted), { muted, text3 });
}

/* ---------- 5. 全站文本字号/文字色守卫 ---------- */
/** 递归收集 src 下的 tsx / ts */
const walk = (dir, out) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.(tsx|ts)$/.test(ent.name)) out.push(full);
  }
  return out;
};
const codeFiles = walk(path.join(root, 'src'), []).concat([path.join(root, 'src', 'styles.css')]);
const scan = (re) => {
  const hits = [];
  for (const f of codeFiles) {
    const src = fs.readFileSync(f, 'utf8');
    const n = (src.match(re) || []).length;
    if (n) hits.push(path.relative(root, f) + ' ×' + n);
  }
  return hits;
};

/* 守卫 5：全站不含 11.5px（12px 是底线） */
check('全站没有 11.5px 字号', scan(/11\.5px/g).length === 0, scan(/11\.5px/g));
/* 守卫：过淡的硬编码文字色不再出现 */
check('全站没有 #9aa1b4（2.58:1）', scan(/#9aa1b4/gi).length === 0, scan(/#9aa1b4/gi));
check('全站没有 #7b8296（3.84:1）', scan(/#7b8296/gi).length === 0, scan(/#7b8296/gi));

/* ---------- 6. CSS：背景图那套结构必须清干净 ---------- */
/* 守卫 1：没有毛玻璃 */
check('styles.css 不含 backdrop-filter', !/backdrop-filter/.test(cssCode), 'still has blur');
/* 守卫 2：没有背景图开关类 */
check('styles.css 不含 body.has-bg', !/body\.has-bg/.test(cssCode), 'still has has-bg');
check('styles.css 不含背景蒙版层', !/has-bg::before/.test(cssCode), 'still has overlay layer');
check('styles.css 不含 --panel-alpha', !/--panel-alpha/.test(cssCode), 'still has panel alpha');
check('styles.css 不含 --bg-overlay', !/--bg-overlay/.test(cssCode), 'still has overlay var');
check('styles.css 不含 --skin-text-shadow', !/--skin-text-shadow/.test(cssCode), 'still has text shadow var');
check('styles.css 不含半透明面板', !/rgba\(var\(--panel-rgb/.test(cssCode), 'still translucent panel');
/* 只留下主题色相关的那几个选择器 */
check('CSS 保留 .skin-swatch', /\.skin-swatch/.test(cssCode), 'no swatch');
check('CSS 保留 .skin-themes', /\.skin-themes/.test(cssCode), 'no themes row');
check('CSS 删掉 .skin-bg-preview', !/\.skin-bg-preview/.test(cssCode), 'preview css remains');
check('CSS 删掉 .skin-bg-empty', !/\.skin-bg-empty/.test(cssCode), 'empty css remains');
check('CSS 删掉 .skin-opacity', !/\.skin-opacity/.test(cssCode), 'opacity css remains');
/* 主题色变量跟着 5 色收口 */
check('CSS 有 --primary-text（文字档）', /--primary-text:/.test(cssCode), 'no primary-text');
check('CSS 没有 --primary-deep（旧命名）', !/--primary-deep/.test(cssCode), 'old var remains');

/* ---------- 7. SkinCard：只剩主题色 ---------- */
const skinSrc = read('src', 'components', 'SkinCard.tsx');
/** 去掉注释的组件源码，用于「不许出现」类断言 */
const skinCode = codeOnly(skinSrc);
check('SkinCard 有主题色选择', /THEMES\.map/.test(skinCode), 'no themes');
check('SkinCard 用 t.primary 上色', /t\.primary/.test(skinCode), 'no primary color');
/* 老配置存 cyan/orange 时，高亮要落在迁移后的 blue/red 上，否则一个勾都不亮 */
check('SkinCard 用 getTheme 反查生效主题', /getTheme\(/.test(skinCode), 'no getTheme');
check('SkinCard 不再读背景图', !/skinGetImage|skinPickImage|skinClearImage/.test(skinCode), 'still reads image');
check('SkinCard 没有透明度滑块', !/Slider/.test(skinCode) && !/min=\{0\}/.test(skinCode) && !/max=\{100\}/.test(skinCode), 'slider remains');
check('SkinCard 没有拖动草稿状态', !/opacityDraft|overlayDraft/.test(skinCode), 'draft remains');
check('SkinCard 没有保存 bgOpacity/bgOverlay', !/bgOpacity|bgOverlay/.test(skinCode), 'still saves bg settings');
check('SkinCard 没有文字深浅三档', !/bgTextMode|文字颜色|Segmented/.test(skinCode), 'text mode remains');
check('SkinCard 没有背景蒙版控件', !/背景蒙版|previewOverlay|蒙版/.test(skinCode), 'overlay control remains');
check('SkinCard 没有背景图预览块', !/skin-bg|PictureOutlined/.test(skinCode), 'bg block remains');

/* ---------- 8. App：useSkin 只注入主题色 ---------- */
const appSrc = read('src', 'App.tsx');
/** 去掉注释的 App 源码，用于「不许出现」类断言 */
const appCode = codeOnly(appSrc);
check('App 有 useSkin', /function useSkin/.test(appCode), 'no useSkin');
check('App 注入 --primary', /setProperty\('--primary'/.test(appCode), 'no primary');
check('App 注入 --primary-text', /setProperty\('--primary-text'/.test(appCode), 'no primary-text');
check('App 注入 --primary-soft', /setProperty\('--primary-soft'/.test(appCode), 'no soft');
check('App 不再注入 --panel-alpha', !/--panel-alpha/.test(appCode), 'panel alpha remains');
check('App 不再注入 --bg-overlay', !/--bg-overlay/.test(appCode), 'overlay var remains');
check('App 不再注入文字阴影', !/--skin-text-shadow/.test(appCode), 'shadow remains');
check('App 不再设置背景图', !/backgroundImage/.test(appCode), 'still sets bg image');
check('App 不再加 has-bg class', !/has-bg/.test(appCode), 'still adds class');
check('App 不再读 bgOpacity/bgOverlay/bgTextMode', !/bgOpacity|bgOverlay|bgTextMode/.test(appCode), 'bg settings remain');
check('App 不再有文字加深逻辑', !/needDeep/.test(appCode), 'needDeep remains');
check('App 调用 useSkin', /useSkin\(boot/.test(appCode), 'not called');

/* ---------- 9. 设置层：主题色这一个字段不能跟着误删 ----------
 * v0.95.0：键清单 / 默认值 / 归一搬到了 shared/settings-schema.js，
 * 原来这三条 grep 的是 electron/ 里的三份手写清单，清单搬家后必然失效。
 * 改成直接断言 schema 里的对应条目 + 实际下发结果（更强，连归一一起验）。
 */
const mainSrc = require('./_electron-src.cjs').readElectronSource();
const settingsSchema = require(path.join(root, 'shared', 'settings-schema.js'));
check('schema 默认值有 themeColor', settingsSchema.DEFAULTS.themeColor === 'purple', settingsSchema.DEFAULTS.themeColor);
check('publicSettings 暴露 themeColor（脏值回落 purple）', settingsSchema.publicSettingsOf({ themeColor: '' }).themeColor === 'purple', 'not exposed');
check('ALLOWED_KEYS 含 themeColor', settingsSchema.ALLOWED_KEYS.indexOf('themeColor') >= 0, 'not allowed');
check('main.js 没有又抄一份手写默认值清单', !/const DEFAULT_SETTINGS = \{/.test(mainSrc), 'hand-written DEFAULT_SETTINGS came back');

/* ---------- 10. 设置页接入 ---------- */
const settingsSrc = read('src', 'pages', 'SettingsPage.tsx');
check('设置页接入 SkinCard', /<SkinCard/.test(settingsSrc), 'not used');
check('有 sec-skin 锚点', /id="sec-skin"/.test(settingsSrc), 'no anchor');
check('导航有「外观」', /label: '外观'/.test(settingsSrc), 'no nav item');

/* ============================================================
 * 11. 观感复兴（v0.89.0）：侧栏竖条 / 卡片 / 顶部渐变条
 *
 * 这三处是用户看过原型后拍板的数值，不是随手调的：
 *   侧栏  3px 竖条 + 行高 32px
 *   卡片  12px 圆角 + #eceef6 极淡边 + 两层投影
 *   顶部条 72px ↔ 36px 两档可折叠（工具行住在条内）
 *
 * 为什么要钉死数值而不是只钉「存在」：
 *   下一轮很容易为了「再好看一点」把 3px 改成 4px、72 改成 64。
 *   原型是用户亲眼验过的，改了就等于重新设计 —— 所以这里连注释一起比。
 * ============================================================ */
/** 从去注释的 CSS 里抠一条规则体；抠不到返回 null（写成 null 而不是 '' 才能和「规则存在但为空」区分）
 *  选择器必须从行首开始匹配：否则找 `.pg-bar` 会先命中 `.pg--folded .pg-bar { display:none }`。 */
const ruleBody = (sel) => {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|\\n)\\s*' + esc + '\\s*\\{([^}]*)\\}').exec(cssCode);
  return m ? m[1] : null;
};
/**
 * 从一段声明里取色值，支持写死 hex 与 var(--token) 两种写法。
 *
 * 为什么需要：v0.92.3 起环境标签的配色搬进了令牌（--env-test-bg 等）。
 * 断言只认 `#xxxxxx` 就会拿到空串、对比度算成 0 —— 那是假红，不是真问题。
 * 这里把 var(--x) 解析成 :root 里的实际值，断言继续成立。
 */
const resolveColorValue = (decl, prop) => {
  const m = new RegExp(prop + '\\s*:\\s*([^;}]+)').exec(decl || '');
  if (!m) return "";
  const raw = m[1].trim();
  const hex = /^#[0-9a-fA-F]{3,8}$/.exec(raw);
  if (hex) return hex[0];
  const varName = /^var\(\s*--([a-z0-9-]+)\s*\)$/i.exec(raw);
  if (!varName) return "";
  const def = new RegExp('--' + varName[1] + '\\s*:\\s*(#[0-9a-fA-F]{3,8})').exec(cssCode);
  return def ? def[1] : "";
};
const hasToken = (name, value) => new RegExp('--' + name + ':\\s*' + value + '\\s*;').test(cssCode);

/* ---------- 11.1 令牌：原型数值只允许在这里出现一次 ---------- */
check('有 --radius-card: 12px（卡片圆角）', hasToken('radius-card', '12px'), cssToken('radius-card'));
check('有 --line-card: #eceef6（卡片极淡边）', hasToken('line-card', '#eceef6'), cssToken('line-card'));
check(
  '--shadow-card 是 0 1px 3px rgba(24,28,40,.06)',
  hasToken('shadow-card', '0\\s+1px\\s+3px\\s+rgba\\(24,\\s*28,\\s*40,\\s*0?\\.06\\)'),
  'shadow-card'
);
check(
  '--shadow-card-hover 是 0 4px 14px rgba(24,28,40,.1)',
  hasToken('shadow-card-hover', '0\\s+4px\\s+14px\\s+rgba\\(24,\\s*28,\\s*40,\\s*0?\\.1\\)'),
  'shadow-card-hover'
);

/* ---------- 11.2 侧栏选中态：3px 主色竖条 ---------- */
const navBody = ruleBody('.nav-item') || '';
const navActiveBar = ruleBody('.nav-item.active::before');
check('侧栏行高统一 32px（切选中项时不跳）', /height:\s*32px/.test(navBody), navBody);
check('侧栏行是竖条的定位基准（position: relative）', /position:\s*relative/.test(navBody), navBody);
check('选中项有 ::before 竖条', !!navActiveBar, 'no .nav-item.active::before');
check('竖条宽 3px', !!navActiveBar && /width:\s*3px/.test(navActiveBar), navActiveBar);
check('竖条贴在侧栏内边距之外（left: -var(--sp-2)）', !!navActiveBar && /left:\s*calc\(-1\s*\*\s*var\(--sp-2\)\)/.test(navActiveBar), navActiveBar);
check('竖条上下各内缩 6px', !!navActiveBar && /top:\s*6px/.test(navActiveBar) && /bottom:\s*6px/.test(navActiveBar), navActiveBar);
check('竖条只有朝内两角圆（0 3px 3px 0）', !!navActiveBar && /border-radius:\s*0\s+3px\s+3px\s+0/.test(navActiveBar), navActiveBar);
check('竖条用主题色 --primary（不许写死色值）', !!navActiveBar && /background:\s*var\(--primary\)/.test(navActiveBar), navActiveBar);
check('未选中行有 hover 底（.active 不参与）', !!ruleBody('.nav-item:not(.active):hover'), 'no hover rule');

/* ---------- 11.3 卡片化 ---------- */
const cardBody = ruleBody('.tool-card') || '';
check('.tool-card 圆角走 --radius-card', /border-radius:\s*var\(--radius-card\)/.test(cardBody), cardBody);
check('.tool-card 边线走 --line-card', /border:\s*1px\s+solid\s+var\(--line-card\)/.test(cardBody), cardBody);
check('.tool-card 有 --shadow-card 投影', /box-shadow:\s*var\(--shadow-card\)/.test(cardBody), cardBody);
check('.tool-card 内外边距没动（--sp-3 / --sp-4）', /padding:\s*var\(--sp-3\)\s+var\(--sp-4\)/.test(cardBody), cardBody);
const cardHover = ruleBody('.tool-card:hover') || '';
check('.tool-card hover 抬 1px', /transform:\s*translateY\(-1px\)/.test(cardHover), cardHover);
check('.tool-card hover 换成 --shadow-card-hover', /box-shadow:\s*var\(--shadow-card-hover\)/.test(cardHover), cardHover);
for (const sel of ['.panel', '.pg-surface']) {
  const body = ruleBody(sel) || '';
  check(`${sel} 换成卡片圆角与极淡边`, /border-radius:\s*var\(--radius-card\)/.test(body) && /border:\s*1px\s+solid\s+var\(--line-card\)/.test(body), body);
  check(`${sel} 不加投影（表格容器加了会晃眼）`, !/box-shadow/.test(body), body);
}
check(
  '表格容器也没有 hover 投影（表格不该浮起来）',
  !/\.(panel|pg-surface)(:hover|\s*:hover)/.test(cssCode) && !/\.panel:hover/.test(cssCode),
  'panel hover shadow'
);

/* ---------- 11.4 顶部 72px 渐变条（可折叠到 36px） ---------- */
check('有 --pg-strip-h: 72px', hasToken('pg-strip-h', '72px'), 'strip');
check('有 --pg-strip-h-folded: 36px', hasToken('pg-strip-h-folded', '36px'), 'strip folded');
const headBody = ruleBody('.pg-head') || '';
check('顶部条按 --pg-strip-h 定高', /flex:\s*0\s+0\s+var\(--pg-strip-h\)/.test(headBody), headBody);
check(
  '顶部条是主色浅底渐变（linear-gradient 90deg + --primary-soft + transparent）',
  /linear-gradient\(90deg,\s*var\(--primary-soft\)\s+0%,\s*transparent\s+62%\)/.test(headBody),
  headBody
);
check('顶部条下边线是浅主色', /border-bottom:\s*1px\s+solid\s+var\(--primary-line-soft\)/.test(headBody), headBody);
check('折叠档单独一条规则（.pg--folded .pg-head 用 36px）', /var\(--pg-strip-h-folded\)/.test(ruleBody('.pg--folded .pg-head') || ''), 'no folded rule');

/*
 * v0.91.1：普通页面（索引 / 自动化 / 辅助 三组）也要有同一条渐变窄条。
 *
 * 用户实测：从「网站管理」（集合页，走 .pg-head）点到「测试用例」，顶部突然少一条带子，
 * 观感像换了软件。根因是两套页头只升级了一套 —— .page-head 还停在 44px 无底色。
 * 这条断言要求两套页头在「高度 / 渐变 / 下边线」三件事上必须一致，
 * 以后谁再单独给其中一套改数值就会红。
 */
{
  const normal = ruleBody('.page-head') || '';
  check('普通页页头也按 --pg-strip-h 定高（不再是 44px 那套）', /min-height:\s*var\(--pg-strip-h\)/.test(normal), normal);
  check('普通页页头同一条主色渐变（和 .pg-head 一样）', /linear-gradient\(90deg,\s*var\(--primary-soft\)\s+0%,\s*transparent\s+62%\)/.test(normal), normal);
  check('普通页页头同一条浅主色下边线', /border-bottom:\s*1px\s+solid\s+var\(--primary-line-soft\)/.test(normal), normal);
  check('不许再写回旧的 --pg-head-h（否则两套页头又差 28px）', !/min-height:\s*var\(--pg-head-h\)/.test(normal), normal);
}
check('折叠后工具行隐藏', /display:\s*none/.test(ruleBody('.pg--folded .pg-bar') || ''), 'bar not hidden');
const barBody = ruleBody('.pg-bar') || '';
check('工具行住在顶部条里（透明底、无下边线）', /background:\s*transparent/.test(barBody) && !/border-bottom:\s*1px/.test(barBody), barBody);

/*
 * 灰主题的 soft 必须比「几乎看不见」深一档（v0.89.0）。
 *
 * 顶部条是「--primary-soft → 透明」的渐变。其它四套的 soft 都带色相，1.14:1 也读得出来；
 * 灰是纯中性色，同样的明度差看上去就是「一片白」，用户实测说「渐变像没生效」。
 * 所以这里钉一条下限：灰的 soft 对白底必须 ≥1.25:1。
 * 真有人把它调回 #eef0f4（1.14），这条会红，不必等用户再发现一次。
 */
{
  const gray = THEMES.find((t) => t.key === 'gray');
  const ratio = gray ? contrast(gray.soft, WHITE) : 0;
  check(`灰主题 soft 对白底 ≥1.25（顶部渐变才看得出来；实际 ${fmt(ratio)}）`, ratio >= 1.25, gray && gray.soft);
  const textRatio = gray ? contrast(gray.primaryText, gray.soft) : 0;
  check(`灰主题选中项文字压 soft 仍 ≥4.5（实际 ${fmt(textRatio)}）`, textRatio >= AA, gray && gray.soft);
}

/* ---------- 11.6 环境块配色层级 + 设置页吸顶导航（v0.91.2） ---------- */

/*
 * 用户批注的两件事，都用真算术钉住，不靠肉眼：
 *   ① 测试标签 = 浅蓝胶囊；环境卡片底「比胶囊更浅一度」；生产标签保持原色、卡片底同样更浅。
 *   ② 设置页导航要吸顶 + 当前分区点亮。
 */
{
  const lum = (hex) => {
    const c = String(hex).replace('#', '');
    const v = [0, 2, 4]
      .map((i) => parseInt(c.substr(i, 2), 16) / 255)
      .map((x) => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  };

  const tagTest = /\.env-bar-tag\.is-test\s*\{([^}]*)\}/.exec(cssCode);
  const boxTest = /\.side-env\.is-test\s*\{([^}]*)\}/.exec(cssCode);
  check('测试环境标签有独立配色（is-test）', !!tagTest, 'no is-test tag rule');
  check('测试环境卡片也有（side-env.is-test）', !!boxTest, 'no is-test box rule');

  if (tagTest && boxTest) {
    const tagBg = resolveColorValue(tagTest[1], 'background');
    const tagFg = resolveColorValue(tagTest[1], '(?<![-\\w])color');
    const boxBg = resolveColorValue(boxTest[1], 'background');
    const ratio = tagBg && tagFg ? contrast(tagFg, tagBg) : 0;
    check(`测试标签文字压自己的底 ≥4.5（实际 ${fmt(ratio)}）`, ratio >= AA, tagFg + ' / ' + tagBg);
    check('测试标签底是蓝的（B 通道最大）', /^#[0-9a-f]{2}/i.test(tagBg) && parseInt(tagBg.substr(5, 2), 16) > parseInt(tagBg.substr(1, 2), 16), tagBg);
    check('卡片底比标签胶囊更浅一度（用户明确要求这个层级）', !!boxBg && lum(boxBg) > lum(tagBg), `${boxBg} vs ${tagBg}`);
  }

  const prodBox = /\.side-env\.env-bar--prod\s*\{([^}]*)\}/.exec(cssCode);
  const prodBg = prodBox ? resolveColorValue(prodBox[1], 'background') : '';
  const warningSoft = /--warning-soft:\s*(#[0-9a-fA-F]{6})/.exec(cssCode);
  const warn = warningSoft ? warningSoft[1] : '';
  check('生产卡片底比黄色胶囊更浅（标签保持原色）', !!prodBg && !!warn && lum(prodBg) > lum(warn), `${prodBg} vs ${warn}`);
  check('生产标签仍然用 --warning-soft（警示色没被改掉）', /\.env-bar-tag\.is-prod\s*\{[^}]*background:\s*var\(--warning-soft\)/.test(cssCode), 'prod tag color changed');

  /* 设置页：根节点必须是按内容高，否则 sticky 的包含块只有视口高、滚一屏就粘不住 */
  check('设置页根节点按内容高（flex: 0 0 auto）', /\.main > div\.settings-page\s*\{[^}]*flex:\s*0\s+0\s+auto/.test(cssCode), 'still flex 1 1 0%');
  check('设置导航是 sticky', /\.settings-nav\s*\{[^}]*position:\s*sticky/.test(cssCode), 'not sticky');
  check('设置导航有「当前分区」样式', /\.settings-nav-item\.is-active\s*\{[^}]*background:\s*var\(--primary-soft\)/.test(cssCode), 'no active style');

  const settingsSrc = read('src', 'pages', 'SettingsPage.tsx');  check('分区清单只有一份（导航与高亮共用 SETTINGS_SECTIONS）', /const SETTINGS_SECTIONS = \[/.test(settingsSrc) && !/sec-dirs', label: '目录配置'\}\s*,\s*\{ id: 'sec-env'/.test(settingsSrc.replace(/const SETTINGS_SECTIONS[\s\S]*?\];/, '')), 'duplicated list');
  check('滚动高亮真的算位置（rAF 节流的 scroll 监听）', /addEventListener\('scroll'/.test(settingsSrc) && /requestAnimationFrame/.test(settingsSrc), 'no scroll spy');
  check('点击导航立刻点亮（不等滚动结束）', /setActiveSec\(it\.id\)/.test(settingsSrc), 'no immediate highlight');
  check('高亮带 aria-current（读屏也能知道在哪一节）', /aria-current=\{activeSec === it\.id/.test(settingsSrc), 'no aria-current');

  /*
   * 页头右侧竖列（v0.91.3 用户批注：按钮要在整条页头里垂直居中）。
   * 做法是把 actions + 折叠钮包进 .pg-head-side 绝对定位，上下撑满后居中。
   */
  const shellSrc = read('src', 'components', 'shell', 'PageShell.tsx');
  check('页头右侧竖列存在（actions + 折叠钮同在一个容器里）', /className="pg-head-side"/.test(shellSrc) && /pg-head-side[\s\S]{0,600}?pg-fold/.test(shellSrc), 'no head side');
  check('竖列绝对定位、上下撑满（这样中线才是整条页头的中线）', /\.pg-head-side\s*\{[^}]*position:\s*absolute[^}]*\}?/.test(cssCode) && /\.pg-head-side\s*\{[^}]*top:\s*0[^}]*bottom:\s*0/.test(cssCode.replace(/\.pg-head-side\s*\{([^}]*)\}/, (m, g) => '.pg-head-side {' + g + '}')), 'not absolute');
  check('页头给了定位上下文（position: relative）', /\.pg-head\s*\{[^}]*position:\s*relative/.test(cssCode), 'no containing block');
  check('标题行给右侧留了位置（:has 才加 padding，无按钮的页不多留）', /\.pg-head:has\(\.pg-head-side\)\s+\.pg-head-row\s*\{[^}]*padding-right/.test(cssCode), 'no padding guard');

  /*
   * 折叠箭头必须是图标，不能是 ⌄ 那种字形（字体缺字时会显示成方块）。
   *
   * v0.64：筛选卡抽成了 src/components/FilterCard.tsx（集合页与索引页共用），
   * 箭头跟着搬过去 —— 断言改看新文件，但意图一条不变：上下都是 antd 图标，且两份源码里都不许出现字形。
   */
  const collectionSrc2 = read('src', 'components', 'CollectionPage.tsx');
  const filterCardSrc2 = read('src', 'components', 'FilterCard.tsx');
  /*
   * 否定断言只认「当字符串用的字形」——注释里写着「原来是 ⌄ 这个字符」是解释，不是违规。
   */
  const glyphLiteral = /['"\u0060]\u2304['"\u0060]|['"\u0060]\u2303['"\u0060]/;
  check(
    '筛选折叠箭头用 antd 图标（不再用 ⌄ / ⌃ 字形）',
    /<DownOutlined \/>/.test(filterCardSrc2) &&
      /<UpOutlined \/>/.test(filterCardSrc2) &&
      !glyphLiteral.test(filterCardSrc2) &&
      !glyphLiteral.test(collectionSrc2),
    'glyph caret back'
  );
}

/*
 * 这三条都是用户实拍发现的：
 *   1. 折叠后标题缩到 15px，而「N 条」和描述还是 12.5px，两个字号挤一行像「标题没生效」；
 *   2. 小屏分栏时左边是圆角卡片、右边是直边板子，两块材料不一样 → 割裂；
 *   3. 换一条记录时详情「啪」地整块换掉，没有过渡。
 */
{
  const folded = ruleBody('.pg--folded .pg-title') || '';
  /*
   * v0.91.8：原来 `folded === "(空)" || !/font-size/` 在**规则被改名/删掉**时直接通过 ——
   * 恰恰是最该红的时候它绿了。现在把「折叠机制本身存在」当前置条件：
   * 折叠选择器没了，这条就先红（而不是假装"没有 font-size 所以很好"）。
   */
  const foldedHead = ruleBody('.pg--folded .pg-head');
  check('折叠机制本身存在（否则下面的否定断言是假绿）', foldedHead !== null && /var\(--pg-strip-h-folded\)/.test(foldedHead), foldedHead);
  check('折叠态不再单独缩小标题（否则和 12.5px 的计数撞在一起）', foldedHead !== null && !/font-size/.test(ruleBody('.pg--folded .pg-title') || ''), ruleBody('.pg--folded .pg-title'));
  const foldedDesc = ruleBody('.pg--folded .pg-desc') || '';
  const foldedCount = ruleBody('.pg--folded .pg-count') || '';
  check('折叠态把描述收掉', /display:\s*none/.test(foldedDesc), foldedDesc);
  check('折叠态把「N 条」收掉', /display:\s*none/.test(foldedCount), foldedCount);

  const detailCard = /\.collection-detail\s*\{[^}]*border-radius:\s*var\(--radius-card\)[^}]*\}/.test(cssCode);
  check('分栏右栏是圆角卡片（和左边同一套材料）', detailCard, 'no radius on .collection-detail');
  check(
    '分栏右栏有整圈淡边（不再只有一条 border-left）',
    /\.collection-detail\s*\{[^}]*border:\s*1px\s+solid\s+var\(--line-card\)/.test(cssCode) &&
      !/\.collection-detail\s*\{[^}]*border-left:\s*1px/.test(cssCode),
    'border-left came back'
  );
  check('分栏右栏和左列表等高（否则上齐下悬空，还是两张不一样的卡）', /\.collection-detail\s*\{[^}]*align-self:\s*stretch/.test(cssCode), 'no stretch');
  check('分栏右栏不再自己加左边距（外层 .collection-body 已有 gap，加了就是双倍）', !/\.collection-detail\s*\{[^}]*margin-left/.test(cssCode), 'double gap');

  const body = ruleBody('.collection-detail-body') || '';
  check('详情容器挂了入场动画', /animation:\s*detail-in/.test(body), body);
  check('有 detail-in 关键帧', /@keyframes\s+detail-in/.test(cssCode), 'no keyframes');
  /*
   * v0.89.3：用户反馈 0.18s「肉眼没感觉到」。这条钉住「不许再调回看不见的速度」——
   * 时长必须 ≥0.3s，位移必须 ≥6px。
   */
  const durMatch = /animation:\s*detail-in\s+([\d.]+)s/.exec(body);
  const dur = durMatch ? Number(durMatch[1]) : 0;
  check(`入场时长 ≥0.4s（太短就看不见；实际 ${dur}s）`, dur >= 0.4, dur);
  const keyBody = (cssCode.match(/@keyframes\s+detail-in\s*\{[\s\S]*?\n\}/) || [''])[0];
  const shift = /translateY\((\d+)px\)/.exec(keyBody);
  check(`入场位移 ≥8px（太小等于没动；实际 ${shift ? shift[1] : 0}px）`, !!shift && Number(shift[1]) >= 8, shift ? shift[1] : 'none');
  /*
   * 减少动态效果时必须**还有淡入**，不能 animation:none ——
   * 那样这类用户点哪一行都像瞬间替换，等于白做。
   */
  check('减少动态效果时保留淡入（不是彻底不动）', /prefers-reduced-motion[\s\S]{0,160}?animation:\s*detail-fade/.test(cssCode), 'reduced-motion kills all motion');
  check('有 detail-fade 关键帧（只动透明度）', /@keyframes\s+detail-fade/.test(cssCode), 'no fade keyframes');

  const collectionSrc = read('src', 'components', 'CollectionPage.tsx');
  const detailSrc = read('src', 'components', 'RecordDetail.tsx');
  /*
   * v1.1.0：详情从「右侧抽屉」改成「居中窗口」。
   *
   * 原来靠 `key={detail.id}` 强制重挂载来重放淡入动画；
   * 现在 Modal 用 `destroyOnClose` —— 关闭即销毁、下次打开重建，天然重放。
   * 断言改成验新机制（保留「换记录才重放」这个原本的意图）。
   */
  check('详情窗口关闭即销毁（换记录才重放动画）', /destroyOnClose/.test(detailSrc), 'no destroyOnClose');
  /*
   * v1.1.0：空态不再需要单独的 key（窗口关闭即销毁，不存在「空态残留」）。
   * 改成验旧类名已彻底退场，防止两套实现并存。
   */
  check('详情不再依赖 collection-detail-body 旧类名', !/collection-detail-body/.test(collectionSrc), 'stale class');
}

/* PageShell：折叠状态只在组件内存里，不落库 */
const shellSrc = read('src', 'components', 'shell', 'PageShell.tsx');
check('PageShell 用 useState 存折叠（默认展开 = useState(false)）', /useState\(false\)/.test(shellSrc), 'not in component state');
check('PageShell 不读写设置库（折叠状态不落库）', !/window\.api|settings\.get|settings\.set|localStorage/.test(shellSrc), 'persisted');
check('折叠按钮挂在条右端（.pg-fold）', /className="pg-fold"/.test(shellSrc), 'no fold button');
check('折叠后挂 .pg--folded 类', /pg--folded/.test(shellSrc), 'no folded class');
check('顶部条是 .pg-surface 的第一个子元素（渐变被卡片圆角裁住）', /<section className="pg-surface">[\s\S]{0,80}<header className="pg-head">/.test(shellSrc), 'head not inside surface');

/* ============================================================
 * 12. 提示设置（v0.90.0）：停留时长 + 显示倒计时条
 *
 * 这两个键必须**四处**都有，少一处就是「设置了没反应」：
 *   ① 能通过 settings:set 写库（漏了 = 根本存不进去）
 *   ② 有默认值（漏了 = 新装机器读不到默认值）
 *   ③ 下发时归一（漏了 = 脏值原样送到界面）
 *   ④ mockApi 的默认值 + init 回执（漏了 = 浏览器预览里改了没反应，踩坑 #100）
 *
 * v0.95.0：①②③ 原来是三份手写清单（ipc-settings 的 allowed 数组 / main.js 的
 * DEFAULT_SETTINGS / shared-helpers 的 publicSettings 表达式），现在全部由
 * shared/settings-schema.js 派生。所以这三条断言改成**直接打 schema**
 * ——而且验的是实际归一结果，比原来 grep 源码字符串更硬。
 * ============================================================ */
const mockSrc = read('src', 'mockApi.ts');

check('① ALLOWED_KEYS 含 tipDurationSeconds', settingsSchema.ALLOWED_KEYS.indexOf('tipDurationSeconds') >= 0, 'not allowed');
check('① ALLOWED_KEYS 含 tipShowBar', settingsSchema.ALLOWED_KEYS.indexOf('tipShowBar') >= 0, 'not allowed');
check('② 默认 tipDurationSeconds = 5（v0.91.7 从 8 下调）', settingsSchema.DEFAULTS.tipDurationSeconds === 5, settingsSchema.DEFAULTS.tipDurationSeconds);
check('② 默认 tipShowBar = true', settingsSchema.DEFAULTS.tipShowBar === true, settingsSchema.DEFAULTS.tipShowBar);
check('③ 下发 tipDurationSeconds 夹 3~20 秒', settingsSchema.publicSettingsOf({ tipDurationSeconds: 100 }).tipDurationSeconds === 20 && settingsSchema.publicSettingsOf({ tipDurationSeconds: 1 }).tipDurationSeconds === 3, 'not clamped');
check('③ 归一函数把脏值回落 5', settingsSchema.publicSettingsOf({ tipDurationSeconds: 'abc' }).tipDurationSeconds === 5, 'no fallback');
check('③ 归一函数四舍五入成整数秒', settingsSchema.publicSettingsOf({ tipDurationSeconds: '7.6' }).tipDurationSeconds === 8, 'not rounded');
check('③ 下发 tipShowBar（false 与 "false" 都算出关，与改造前逐字一致）', settingsSchema.publicSettingsOf({ tipShowBar: 'false' }).tipShowBar === false && settingsSchema.publicSettingsOf({ tipShowBar: 0 }).tipShowBar === true, 'not normalized');
/**
 * ④ mockApi 的默认值必须**派生自 schema 的 DEFAULTS**（v0.99.0）。
 *
 * 原来这条是 grep `tipDurationSeconds: 5` / `tipShowBar: true` 两个字面量 ——
 * 只证明「这两个键恰好写对了」，不证明它跟得上 schema：schema 加一个新键，
 * mockApi 那份手抄的默认值不会自动更新，而表现只是「真机有、预览没有」。
 *
 * 现在改成**真跑一遍 mockApi**（esbuild 打一份、喂个假 window），断言：
 *   ① 它吐出来的默认值 = schema 的 DEFAULTS（未覆盖的键逐字相等）；
 *   ② 与 DEFAULTS 不同的键，必须逐个出现在 MOCK_PREVIEW_OVERRIDES 里（多一个少一个都红）；
 *   ③ 两个提示键的值确实等于 DEFAULTS（原来那两条的语义，现在由 ①② 覆盖）。
 *
 * 为什么不继续用正则：mockApi 现在只有一张「预览覆盖表」是手写的，
 * 拿正则去 grep 一张表证明不了「其余键都跟着 schema 走」——那正是要防的漂移。
 */
{
  let mockDefaults = null;
  let mockOverrides = null;
  let mockLoadError = '';
  try {
    const esbuild = require('esbuild');
    const out = esbuild.buildSync({
      entryPoints: [path.join(root, 'src', 'mockApi.ts')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent'
    });
    const code = out.outputFiles[0].text;
    const mod = { exports: {} };
    const fakeWindow = {};
    // 只喂 mockApi 顶层真正会碰的全局；document/navigator 留空，用不到就不会炸
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', 'window', code)(mod, mod.exports, require, fakeWindow);
    mockDefaults = mod.exports.MOCK_SETTINGS_DEFAULTS;
    mockOverrides = mod.exports.MOCK_PREVIEW_OVERRIDES;
  } catch (e) {
    mockLoadError = (e && e.message) || String(e);
  }

  check('④ mockApi 能被真实加载（esbuild 打包 + 假 window）', !!mockDefaults && !!mockOverrides, mockLoadError);

  if (mockDefaults && mockOverrides) {
    /*
     * ① 未覆盖的键必须逐字等于 DEFAULTS。
     * 覆盖键单独比（下面 ②），所以这里把它们从两边都剔掉再比。
     */
    const overrideKeys = Object.keys(mockOverrides);
    const schemaKeys = Object.keys(settingsSchema.DEFAULTS).filter((k) => overrideKeys.indexOf(k) < 0);
    const drifted = schemaKeys.filter((k) => JSON.stringify(mockDefaults[k]) !== JSON.stringify(settingsSchema.DEFAULTS[k]));
    check(
      '④ mockApi 默认值 = schema.DEFAULTS（未覆盖的键逐字相等）',
      drifted.length === 0,
      drifted.map((k) => k + ': mock=' + JSON.stringify(mockDefaults[k]) + ' schema=' + JSON.stringify(settingsSchema.DEFAULTS[k]))
    );

    /*
     * ② 反向：与 DEFAULTS 真的不同的键，必须都在覆盖表里。
     * 这条防的是「有人偷偷在 mock 里改了某个值，却没留一行说明」——
     * 也防覆盖表本身过期（值改回 DEFAULTS 了但表里还留着）。
     */
    const diffKeys = Object.keys(mockDefaults).filter(
      (k) => k !== 'hasPin' && JSON.stringify(mockDefaults[k]) !== JSON.stringify(settingsSchema.DEFAULTS[k])
    );
    const undeclared = diffKeys.filter((k) => overrideKeys.indexOf(k) < 0);
    check(
      '④ 与 DEFAULTS 不同的键都必须显式登记在 MOCK_PREVIEW_OVERRIDES 里',
      undeclared.length === 0,
      undeclared.map((k) => k + '=' + JSON.stringify(mockDefaults[k]))
    );
    const staleOverride = overrideKeys.filter(
      (k) => JSON.stringify(mockOverrides[k]) === JSON.stringify(settingsSchema.DEFAULTS[k])
    );
    check(
      '④ 覆盖表里没有「其实和默认值一样」的过期项',
      staleOverride.length === 0,
      staleOverride.map((k) => k + '=' + JSON.stringify(mockOverrides[k]))
    );

    /* ③ 两个提示键：值真的等于 DEFAULTS（原 ④ 的语义，现在由数据比对覆盖） */
    check(
      '④ mockApi 默认值有这两个键且等于 DEFAULTS（秒数 5 / 绿条开）',
      mockDefaults.tipDurationSeconds === settingsSchema.DEFAULTS.tipDurationSeconds &&
        mockDefaults.tipShowBar === settingsSchema.DEFAULTS.tipShowBar,
      { tipDurationSeconds: mockDefaults.tipDurationSeconds, tipShowBar: mockDefaults.tipShowBar }
    );
    /* schema 新增键时，mock 里必须也有（不然预览读到的就是 undefined） */
    const missingInMock = Object.keys(settingsSchema.DEFAULTS).filter(
      (k) => !Object.prototype.hasOwnProperty.call(mockDefaults, k)
    );
    check('④ schema 里的每个键在 mock 默认值里都有', missingInMock.length === 0, missingInMock);
  } else {
    check('④ mockApi 默认值 = schema.DEFAULTS（未覆盖的键逐字相等）', false, 'mock 加载失败，无法比对');
    check('④ 与 DEFAULTS 不同的键都必须显式登记在 MOCK_PREVIEW_OVERRIDES 里', false, 'mock 加载失败，无法比对');
    check('④ 覆盖表里没有「其实和默认值一样」的过期项', false, 'mock 加载失败，无法比对');
    check('④ mockApi 默认值有这两个键且等于 DEFAULTS（秒数 5 / 绿条开）', false, 'mock 加载失败，无法比对');
    check('④ schema 里的每个键在 mock 默认值里都有', false, 'mock 加载失败，无法比对');
  }
}
check(
  '④ mockApi init 回执带上这两个键（漏了就是「预览里改了没反应」）',
  /tipDurationSeconds:\s*settings\.tipDurationSeconds/.test(mockSrc) && /tipShowBar:\s*settings\.tipShowBar/.test(mockSrc),
  'mock init receipt missing'
);
/* 界面：滑杆是原生 range（不引 rc-slider），两条都静默保存 */
check('SkinCard 有「提示停留时长」滑杆（原生 range，3~20 秒）', /提示停留时长/.test(skinSrc) && /type="range"/.test(skinSrc), 'no range');
check('SkinCard 用 tip.ts 的 3~20 秒常量（不写死数字）', /TIP_DURATION_MIN_MS/.test(skinCode) && /TIP_DURATION_MAX_MS/.test(skinCode), 'hardcoded bounds');
check('SkinCard 有「显示倒计时条」开关', /显示倒计时条/.test(skinSrc) && /<Switch/.test(skinCode), 'no switch');
check('停留时长静默保存（第二个参数 true，不刷 toast）', /\{ tipDurationSeconds: draft \}, true/.test(skinSrc), 'not silent');
check('倒计时条开关静默保存', /\{ tipShowBar: v \}, true/.test(skinSrc), 'not silent');
check('滑杆防抖 400ms（不每次 onChange 都存）', /setTimeout\([\s\S]{0,200}?400\)/.test(skinSrc), 'no debounce');
check('松手 / 失焦立即 flush', /onPointerUp=\{[a-zA-Z]+\.flush\}/.test(skinCode) && /onBlur=\{[a-zA-Z]+\.flush\}/.test(skinCode), 'no flush');

const failed = results.filter((r) => !r.ok);
console.log('===== 皮肤收口测试（主题色 5 选 1 + 观感复兴） =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
