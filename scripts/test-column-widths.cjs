'use strict';
/**
 * 列表列宽分配的守卫测试（v0.81.1）。
 *
 * ============================================================
 * 为什么单独一个套件
 * ============================================================
 * v0.81.1 修「默认窗口下表头被截成『变…』『引用…』、四个图标挤成一团」时，
 * 列宽从「按权重分百分比」改成了「定额列先扣 → 标题按比例但有下限 →
 * 其余列按权重分、低于下限的抬到下限、亏空由有余量的列让出」。
 *
 * 这段算法有三个很容易写错、而且**错了在界面上看不出来**的地方：
 *   ① 抬下限后忘了从别人身上扣，列宽总和就超过表宽 → 表格横向溢出；
 *   ② 权重为 0 或极小的列没被下限兜住 → 又回到「33px 装 4 个字」；
 *   ③ 冻结轮次不够 → 一列被抬高后别人也跌破下限，但已经不再迭代了。
 *
 * 界面上这些都只表现为「字被截了」，代码评审很难一眼看出是算法问题，
 * 所以给纯函数补一份断言：输入表宽/权重/下限，输出必须满足明确的数学性质。
 *
 * 纯 unit 档：只 require shared/columnWidths.js，无 IO、无 electron。
 */
const path = require('path');

const { allocateWidths } = require(path.join(__dirname, '..', 'shared', 'columnWidths.js'));

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const sum = (obj) => Object.keys(obj).reduce((s, k) => s + obj[k], 0);
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 2 : tol);

/* ---------- 1. 基本分配：按权重、总和等于可用宽度 ---------- */
{
  const specs = [
    { key: 'a', weight: 1, min: 60 },
    { key: 'b', weight: 2, min: 60 },
    { key: 'c', weight: 1, min: 60 }
  ];
  const w = allocateWidths(400, specs);
  check('三项都拿到宽度', Object.keys(w).length === 3, w);
  check('总和 = 可用宽度（没有留缝可摊）', sum(w) === 400, sum(w));
  check('权重 2 的列约为权重 1 的两倍', near(w.b, w.a * 2, 3), w);
  check('严格按比例（1:2:1）', near(w.a, 100) && near(w.b, 200) && near(w.c, 100), w);
}

/* ---------- 2. 下限兜底：算出来不够的列抬到下限，亏空由别人让 ---------- */
{
  const specs = [
    { key: 'big', weight: 8, min: 80 },
    { key: 'tiny', weight: 0.5, min: 88 }
  ];
  const w = allocateWidths(400, specs);
  check('小列被抬到自己的下限 88（而不是 400*0.5/8.5≈23）', w.tiny === 88, w);
  check('大列拿到剩下的全部 312', w.big === 312, w);
  check('抬下限后总和仍然 = 400（没有溢出）', sum(w) === 400, sum(w));
}

/* ---------- 3. 多列连环跌破下限：迭代必须收敛到「全部达标或全给下限」 ---------- */
{
  // 五个列，每个下限 100，可用宽度 460 —— 怎么分都放不下全部下限
  const specs = ['a', 'b', 'c', 'd', 'e'].map((k) => ({ key: k, weight: 1, min: 100 }));
  const w = allocateWidths(460, specs);
  check('空间不够时每列都保底 100', Object.keys(w).every((k) => w[k] === 100), w);
  check('总和会超过可用宽度（宁可横向滚动，也不把字挤没）', sum(w) === 500, sum(w));

  // 边界：刚好够
  const exact = allocateWidths(500, specs);
  check('刚好够时总和 = 500', sum(exact) === 500, sum(exact));
}

/* ---------- 4. 权重 0 / 负数 / 缺失：一律按下限处理，不能算出 0px ---------- */
{
  const specs = [
    { key: 'zero', weight: 0, min: 72 },
    { key: 'neg', weight: -3, min: 72 },
    { key: 'normal', weight: 2, min: 72 }
  ];
  const w = allocateWidths(300, specs);
  check('权重 0 的列拿到下限而不是 0px', w.zero === 72, w);
  check('权重为负的列也拿到下限', w.neg === 72, w);
  check('正常列吃掉剩下的 156', w.normal === 156, w);
  check('没有列小于自己的下限', Object.keys(w).every((k) => w[k] >= 72), w);
}

/* ---------- 5. 没写 min 的列用默认下限（56） ---------- */
{
  const w = allocateWidths(200, [{ key: 'x', weight: 10 }]);
  check('没写 min 时也至少有 56（默认下限）', w.x >= 56, w);
  const tiny = allocateWidths(40, [{ key: 'x', weight: 1 }, { key: 'y', weight: 1 }]);
  check('极窄表时每列仍拿默认下限', tiny.x === 56 && tiny.y === 56, tiny);
}

/* ---------- 6. 退化输入：空表 / 0 宽 / undefined 不抛错 ---------- */
{
  check('空 specs 返回空对象', sum(allocateWidths(400, [])) === 0, allocateWidths(400, []));
  const zero = allocateWidths(0, [{ key: 'a', weight: 1, min: 64 }]);
  check('可用宽度 0 时仍给出下限（不返回 0，免得列塌成一像素）', zero.a === 64, zero);
  const un = allocateWidths(undefined, [{ key: 'a', weight: 1, min: 64 }]);
  check('undefined 宽度不抛错', un.a === 64, un);
  const noKey = allocateWidths(400, [{ weight: 1 }]);
  check('缺 key 的项被忽略', sum(noKey) === 0, noKey);
}

/* ---------- 7. 整数输出：CSS 里出现小数 px 会让表头/表体对不上 ---------- */
{
  const w = allocateWidths(401, [
    { key: 'a', weight: 1, min: 10 },
    { key: 'b', weight: 1, min: 10 },
    { key: 'c', weight: 1, min: 10 }
  ]);
  check('所有宽度都是整数', Object.keys(w).every((k) => Number.isInteger(w[k])), w);
  check('三列之和与可用宽度差不超过 2px', near(sum(w), 401), sum(w));
}

/* ---------- 8. 文件级接线：组件真的用上了这个函数 ---------- */
{
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
  check('CollectionPage 引入了 allocateWidths', /allocateWidths/.test(src.split('\n')[0]) || /from '\.\.\/\.\.\/shared\/columnWidths'/.test(src));
  check('用 allocateWidths(...) 算列宽（不是又回到自己按百分比切）', /allocateWidths\(/.test(src));
  check('执行时间在两种布局里都是 0 权重（定额列不进权重池）', /key === 'ranAt'\) return 0|key === 'ranAt'\)\s*return 0/.test(src.replace(/\s+/g, ' ')));
  // 只认「还当常量在用」：注释里提到这两个名字（说明它们被删了）不算回归
  check(
    '分栏专用的权重常量已删（避免两套事实源）',
    !/(UPDATED_WEIGHT|OP_WEIGHT)\s*=/.test(src) && !/pct\((UPDATED_WEIGHT|OP_WEIGHT)/.test(src),
    ''
  );
  const colSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'features', 'env', 'listColumns.tsx'), 'utf8');
  check('EnvCol 类型声明了 minTableW', /minTableW\?: number/.test(colSrc));
  check('计数类列在窄表时整列退场（minTableW: 980）', /minTableW:\s*980/.test(colSrc));
  /*
   * v1.2.0：变量/引用两列是**计数**（不会超 999），必须显式给 min 而不是吃
   * CollectionPage 的缺省 120 —— allocateWidths 会把低于下限的列抬回下限，
   * 只改 weight 等于没改（真机实测过：1600px 窗口下宽度一动不动）。
   */
  const countCols = colSrc
    .split('\n')
    .join('\n')
    .match(/key: '(envVarCount|envApiRefs)',[\s\S]{0,1400}?min: \d+/g) || [];
  check('计数类列（变量/引用）显式声明了 min', countCols.length === 2, countCols.join(' | ').slice(0, 160));
  check('计数类列的 min 小于缺省 120（否则等于没改）', countCols.every((s) => Number((s.match(/min: (\d+)/) || [])[1] || 999) < 120), '');
}

/* ---------- 9. 窄窗口「两行单元格」的折行契约（v0.82.0） ----------
 *
 * 接口记录的名称格是「第一行：方法徽标 + 名称 / 第二行：路径 · 参数 · 头 · body」。
 * 这里三处 CSS 一改错，界面上就只剩「字被截了 / 格子忽高忽低」，评审看不出来：
 *   ① .t 的 flex-basis 写回 auto → 换行判定用整段名称宽度，名称先被折下去，
 *      meta 被挤到第三行（实测 200px 宽时三行 79.5px）；
 *   ② .t 漏 min-width: 0 → flex 子项的最小尺寸是内容宽度，省略号永远不出现；
 *   ③ .title-meta 在纵向栈里再写 flex-basis:100% → 列方向的 100% 是**高度**，
 *      第二行会被撑成整格高（v1.2.0 改成网格后踩过一次）。
 * 所以按「契约」断言这三个属性，而不是按像素断言。
 *
 * v1.2.0：名称格从 `flex-wrap` 改成两列网格 —— 标签要在**整格**里垂直居中，
 * 而 flex 的 align-items 只管本行，标签会跟名称持平（用户截图批注那条）。
 * 于是「换行 + row-gap」两条契约换成「网格两列 + 标签跨两行 + 左列纵向栈」。
 */
{
  const fs = require('fs');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
  /** 取某个选择器的规则体；同名规则可能写多处（后写的赢），返回最后一次 */
  const rule = (sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const re = new RegExp('(?:^|\\n)\\s*' + esc + '\\s*\\{([^}]*)\\}', 'g');
    let body = '';
    let m;
    while ((m = re.exec(css))) body = m[1];
    return String(body).replace(/\/\*[\s\S]*?\*\//g, '');
  };

  const t = rule('.title-cell .t');
  const tBlock = rule('.title-cell-block .t');
  check('名称格：能省略（min-width 0 + nowrap + ellipsis）', /min-width:\s*0\s*;/.test(t) && /white-space:\s*nowrap/.test(t) && /text-overflow:\s*ellipsis/.test(t) && /overflow:\s*hidden/.test(t), t.trim());
  check('名称格：单行格不生长（标签别被推到格子右边缘）', /flex:\s*0\s+1\s+auto/.test(t), t.trim());
  check('名称格：两行格里基准为 0（1 1 0），不能是 auto', /flex:\s*1\s+1\s+0(px)?\s*;/.test(tBlock) && !/flex:\s*1\s+1\s+auto/.test(tBlock), tBlock.trim());

  const meta = rule('.title-meta');
  check('第二行：不再写 flex-basis 100%（纵向栈里那是高度）', /flex:\s*0\s+0\s+auto/.test(meta) && !/100%/.test(meta), meta.trim());
  check('第二行：自己也是单行省略', /white-space:\s*nowrap/.test(meta) && /text-overflow:\s*ellipsis/.test(meta) && /min-width:\s*0/.test(meta), meta.trim());

  const tag = rule('.api-method-tag');
  check('方法徽标：不参与收缩（flex 0 0 auto，窄列也整块留住）', /flex:\s*0\s+0\s+auto/.test(tag), tag.trim());

  const block = rule('.title-cell-block');
  check('名称格容器：两列网格（左内容 / 右标签）', /display:\s*grid/.test(block) && /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/.test(block), block.trim());
  check('名称格容器：网格项垂直居中', /align-items:\s*center/.test(block), block.trim());

  const stack = rule('.title-cell-block .title-stack');
  check('左列：纵向栈（第一行名称 + 第二行 meta）', /flex-direction:\s*column/.test(stack), stack.trim());
  check('左列：行间距收紧到 2px（两行不散开）', /row-gap:\s*2px/.test(stack), stack.trim());

  const tags = rule('.title-cell-block .title-tags');
  check('右列标签：跨两行（整格垂直居中的前提）', /grid-row:\s*1\s*\/\s*span\s*2/.test(tags), tags.trim());
  check('右列标签：自己再居中一次', /align-self:\s*center/.test(tags), tags.trim());
}

/* ---------- 10. 整页高度契约（v0.82.4） ----------
 *
 * 病根（真机上复现过）：main 里除了页面本体，上面还坐着一个 .env-bar（当前环境条）。
 * 页面本体统一 height:100%，而 100% 相对 main 的内容盒 —— 它不知道环境条已经吃掉
 * 40px，于是每个页面的底边都比可视区低 40px：脚本生成的「生成预览」、代码生成的
 * 动作栏、列表页的状态栏全被切掉一半。
 *
 * 修法：main 改竖向 flex，环境条按自身高度、页面本体吃剩余高度。
 * 这里按「契约」断言四件事，少任何一条 40px 的缺口就回来：
 *   ① main 是竖向 flex（否则子项不吃剩余高度）；
 *   ② 环境条不许被压扁（flex 0 0 auto）；
 *   ③ 页面本体 flex-basis 必须是 0（写成 auto 就退回「内容高」，缺口回来）；
 *   ④ 页面本体 min-height 必须是 0（否则内容高的页面撑破 main，轴距又对上 40px）。
 *
 * 另两条是「滚动区提示」的形态约束（用户点名要的同款配置）：
 *   · 脚本生成动作栏上沿有渐隐（纯装饰，不许挡点击）；
 *   · 弹窗正文有滚动阴影（local/scroll 两层附着，滚到顶/底自动消失）。
 */
{
  const fs = require('fs');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
  const rule = (sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const re = new RegExp('(?:^|\\n)\\s*' + esc + '\\s*\\{([^}]*)\\}', 'g');
    let body = '';
    let m;
    while ((m = re.exec(css))) body = m[1];
    return String(body).replace(/\/\*[\s\S]*?\*\//g, '');
  };

  const main = rule('.main');
  check('main：竖向 flex（页面本体按剩余高度分配）', /display:\s*flex/.test(main) && /flex-direction:\s*column/.test(main), main.trim().slice(0, 80));
  check('main：保留内边距令牌（16/20/12）', /padding:\s*var\(--sp-4\)\s+var\(--sp-5\)\s+var\(--sp-3\)/.test(main), main.trim().slice(0, 80));

  const envBar = rule('.main > .env-bar');
  check('环境条：按自身高度，不许被压扁', /flex:\s*0\s+0\s+auto/.test(envBar), envBar.trim());

  const page = rule('.main > div:not(.env-bar)');
  check('页面本体：flex-basis 为 0（不能用 auto/100%）', /flex:\s*1\s+1\s+0%/.test(page), page.trim());
  check('页面本体：min-height 为 0（长页面靠 main 自己滚，不撑破）', /min-height:\s*0/.test(page), page.trim());

  const before = rule('.scriptgen-actions::before');
  check('脚本生成动作栏：上沿渐隐存在', /linear-gradient/.test(before), before.trim());
  check('脚本生成动作栏：渐隐不挡点击', /pointer-events:\s*none/.test(before), before.trim());

  const modalBody = rule('.ant-modal-body');
  check('弹窗正文：滚动阴影四层', (modalBody.match(/linear-gradient|radial-gradient/g) || []).length >= 4, modalBody.trim().slice(0, 60));
  check('弹窗正文：阴影随内容滚（local + scroll 两层附着）', /background-attachment:\s*local,\s*local,\s*scroll,\s*scroll/.test(modalBody), modalBody.trim().slice(0, 60));
  check('弹窗正文：限高仍在（100vh - 220px）', /max-height:\s*calc\(100vh\s*-\s*220px\)/.test(modalBody), modalBody.trim().slice(0, 60));
}

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 列表列宽分配测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
