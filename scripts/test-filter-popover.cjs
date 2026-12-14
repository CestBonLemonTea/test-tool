/*
 * 筛选浮层（FilterPopover）：废弃属性下线 + 触发器可达性。
 *
 * 为什么这么测：
 *   antd 5.25 起把 `overlayClassName` / `destroyTooltipOnHide` 标成废弃（dev 环境打 warning），
 *   antd 6 会删。这类「旧写法还能跑」的迁移最容易被下一次改动偷偷写回去 —— 单测里只看
 *   「渲染出来没崩」根本拦不住，所以直接对着源码做**去注释后**的断言：
 *   注释里难免有「别再用 overlayClassName」这种反例文字，不去注释会被误判成真。
 *
 *   另一半是可达性：原来触发器恒挂 `aria-controls`，但浮层关着时 antd 压根不渲染内容，
 *   那个 id 在 DOM 里不存在 —— 读屏会把焦点指到空气上。这条只能靠「aria-controls 是否
 *   被 open 条件包住」来钉。
 *
 *   顺带把多选语义（values 数组 / indexOf 判选中 / 每行 aria-pressed）和「0 也渲染」
 *   这两条产品口径钉回来：它们之前是 FilterCard 时代的行为，改浮层时最容易顺手退回单选。
 *
 * 零依赖（只用 node 自带），最后一行打印 `X/Y passed`。
 * 注意：用 process.exitCode 而不是 process.exit() —— 后者在管道里会截断 stdout，
 * 上层 runner 读不到结尾那行 `X/Y passed`，会被判成「零断言」。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const COMPONENT = 'src/components/FilterPopover.tsx';
const rawSrc = read(COMPONENT);

/**
 * 去注释：块注释 + 行注释都抹掉，避免注释里的反例文字（「别再用 overlayClassName」）
 * 把「不许出现」类断言判成红。这份源码里没有含 `//` 的字符串字面量，简单抹除是安全的。
 */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const src = stripComments(rawSrc);

/* ============================================================
 * 1. 废弃属性下线：源码（去注释）里不许再出现
 * ============================================================ */
check('不再用 overlayClassName（antd 5.25 起废弃、6 会删）', !/overlayClassName/.test(src));
check('不再用 destroyTooltipOnHide（同样是废弃属性）', !/destroyTooltipOnHide/.test(src));
check(
  '连 overlayStyle / overlayInnerStyle 也没有（同一批废弃，别只换一半）',
  !/overlayStyle/.test(src) && !/overlayInnerStyle/.test(src)
);

/* ============================================================
 * 2. 新写法到位：语义化 classNames.root + destroyOnHidden
 * ============================================================ */
check(
  "改用语义化写法 classNames={{ root: 'filter-pop' }}",
  /classNames=\{\{\s*root:\s*'filter-pop'\s*\}\}/.test(src),
  'classNames root not wired'
);
check(
  'class 名仍是 filter-pop（和样式表里的选择器同一个名字，不是另起一个）',
  /root:\s*'filter-pop'/.test(src) && /\.filter-pop\s+\.ant-popover-inner/.test(read('src/styles/05-features.css')),
  'class name drifted from css'
);
check('destroyOnHidden 以布尔字面量挂上（保持「关闭即销毁内容」）', /^\s*destroyOnHidden\s*$/m.test(src) || /destroyOnHidden(?:\s*=\s*\{?true\}?)?[\s>]/.test(src));
check(
  '两个新属性各只出现一次（不会新旧混用/写重复）',
  (src.match(/destroyOnHidden/g) || []).length === 1,
  (src.match(/destroyOnHidden/g) || []).length
);

/* 语义化 root 落的还是同一个弹层根节点 —— 这正是 CSS 不用改的原因，注释里要交代 */
check(
  '文件头注释交代了「为什么用 classNames.root」（提到废弃 / antd 6 / 同一节点）',
  /classNames/.test(rawSrc) &&
    /antd 6/.test(rawSrc) &&
    /overlayClassName/.test(rawSrc) &&
    /同一个弹层根节点/.test(rawSrc),
  'no rationale comment'
);

/* ============================================================
 * 3. 可达性：aria-haspopup 常驻，aria-controls 只在 open 时挂
 * ============================================================ */
check('触发器仍保留 aria-expanded（展开态可感知）', /aria-expanded=\{open\}/.test(src));
check(
  'aria-controls 被 open 条件包住（关着时不再指向不存在的 id）',
  /open\s*\?\s*\{[^}]*'aria-controls':\s*bodyId/.test(src.replace(/\s+/g, ' ')),
  'aria-controls not gated by open'
);
check(
  'aria-haspopup 常驻（不随展开收起切换身份，读屏不会在开关瞬间换期待）',
  /aria-haspopup="dialog"/.test(src) && !/'aria-haspopup':/.test(src),
  'aria-haspopup not unconditional'
);
check(
  'aria-haspopup 取 dialog（true 等价 menu，会被读成一组 menuitem）',
  /aria-haspopup="dialog"/.test(src) && !/aria-haspopup=\{?['"]?(true|menu)/.test(src),
  'aria-haspopup value'
);
check(
  '没有残留「无条件」的 aria-controls={bodyId}（旧写法必须删干净）',
  !/aria-controls=\{bodyId\}/.test(src),
  'unconditional aria-controls came back'
);
check(
  '可达性选择在注释里给了理由（说明为什么二选一 / 为什么 dialog）',
  /aria-controls/.test(rawSrc) && /aria-haspopup/.test(rawSrc) && /menu|menuitem/.test(rawSrc),
  'no a11y rationale'
);
/* 目标 id 仍由 idPrefix 拼，且真的落在浮层内容根节点上，否则 aria-controls 还是空指针 */
check('bodyId 由 idPrefix 拼出（不写死 collection-filter-pop）', /const bodyId = idPrefix \+ '-filter-pop'/.test(src));
check('id={bodyId} 真的挂在浮层内容根节点上', /id=\{bodyId\}/.test(src));

/* ============================================================
 * 4. 多选语义还在（别退回单选）
 * ============================================================ */
check('一维的选中值是数组 values: string[]', /values:\s*string\[\]/.test(src));
check('判选中用下标查找（同一维多值取「或」）', /d\.values\.indexOf\(r\.value\) >= 0/.test(src));
check(
  '每行都带 aria-pressed（选中态对读屏可见）',
  /aria-pressed=\{on\}/.test(src) && /aria-pressed=\{none\}/.test(src),
  'row aria-pressed missing'
);
check('点一项是切换（onToggleValue），不是替换整维', /onToggleValue\(d\.key,\s*r\.value\)/.test(src));

/* ============================================================
 * 5. 0 计数仍渲染（is-zero 只是压淡）
 * ============================================================ */
check(
  "0 计数仍渲染：class 用三元压淡，不是条件渲染整块",
  /className=\{'filter-count' \+ \(r\.count \? '' : ' is-zero'\)\}/.test(src),
  'zero count markup changed'
);
check(
  '没有把 0 计数的行整条滤掉（count 不参与渲染条件）',
  !/\br\.count\s*&&/.test(src) && !/rows\.filter\([^)]*count/.test(src),
  'zero rows dropped'
);

/* ============================================================
 * 6. 浮层本体仍受控 + 行为不变
 * ============================================================ */
check(
  '浮层仍是受控 open + onOpenChange（点空白处收起靠 antd）',
  /open=\{open\}/.test(src) && /onOpenChange=\{setOpen\}/.test(src) && /const \[open, setOpen\] = useState\(false\)/.test(src)
);
check('仍是 click 触发 + 右下对齐（展开不挤列表）', /trigger="click"/.test(src) && /placement="bottomRight"/.test(src));

const failed = results.filter((r) => !r.ok);
console.log('===== 筛选浮层（废弃属性 / 可达性 / 多选 / 0 计数）=====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exitCode = failed.length ? 1 : 0;
