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
}

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 列表列宽分配测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
