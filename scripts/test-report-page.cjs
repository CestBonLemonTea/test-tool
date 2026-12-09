/*
 * 报告分析页这一轮审查修的那些坑（P0 归档脏数据 / P1 placeholder / P2 flaky 取哪两个 / 按钮主次）。
 *
 * 为什么值得单独一套：
 *  1. P0 是**静默**的数据错误：新目录名 + 上一份报告的统计，落库之后界面上一点异常都看不出来，
 *     只有翻测试执行记录的人才发现数字不对。这种事只能靠测试钉住"门禁用的是哪条判据"。
 *  2. P1、P2 都是"看起来能跑，但结果是错的"：placeholder 不显示、flaky 拿两个不相干的跑批在比。
 *  3. 按钮主次被后来的人"顺手"改回平铺是常事（压测那边刚踩过同样的坑，见 test-report-jmx.cjs）。
 *
 * 跑法：源码文本断言 + 纯函数直测。这几个是 tsx，跑起来要整套 antd/react 环境，
 * 而这里要钉的是"接线和取数口径对不对"，不是组件渲染结果。
 *
 * 零依赖：node:assert + 手写 check，末行打印 X/Y passed（run-unit 靠这一行判分）。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
/** 断言式检查：抛错算失败，不抛算通过（纯函数直测用它） */
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const reportPage = read('src/pages/ReportPage.tsx');
const archive = read('src/components/AllureArchive.tsx');
/** 去掉所有块注释：注释里会提到旧写法（"别直接传 value={dir}"），不剥掉会误判成"没改" */
const reportCode = reportPage.replace(/\/\*[\s\S]*?\*\//g, '');

/* ============================================================
 * 1. P0：归档按钮必须用 resultIsCurrent 门禁（旧 summary + 新 dir = 脏数据）
 * ============================================================ */
check('AllureArchive 收了 ready 这个 prop', /ready:\s*boolean/.test(archive), 'no ready prop');
check(
  'canArchive 同时要求 dir / ready / total>0（不是只看 counts）',
  /canArchive\s*=\s*!!dir\s*&&\s*ready\s*&&\s*counts\.total\s*>\s*0/.test(archive),
  'canArchive 判据不含 ready'
);
check('按钮的 disabled 挂的是 canArchive', /disabled=\{!canArchive\}/.test(archive), 'disabled not bound');
check(
  'ready=false 时点下去会解释原因（不是干瞪眼）',
  /if\s*\(!ready\)/.test(archive) && /还没解析出结果/.test(archive),
  'no explanation for stale summary'
);
check('页头把 resultIsCurrent 作为 ready 传进去', /<AllureArchive dir=\{dir\} summary=\{summary\} ready=\{resultIsCurrent\}/.test(reportPage), 'ready not passed');
check('resultIsCurrent 的判据还在（复用同一条，不另造）', /const resultIsCurrent = !!data &&/.test(reportPage), 'resultIsCurrent gone');
check(
  '归档成功仍走 allure:archive（通道没换）',
  /api\.allureArchive\(/.test(archive),
  'no invoke'
);
check('test-report-archive.cjs 依赖的文案/接口都没被改掉', /归档到执行记录/.test(archive) && /defaultName\(new Date\(\)\)/.test(archive) && /Input\.TextArea/.test(archive), 'archive contract broken');

/* ============================================================
 * 2. P1：Select 的 value 不能传空串（antd 把 '' 当"已选空值"，placeholder 被吞）
 * ============================================================ */
check('下拉的 value 是 dir || undefined', /value=\{dir \|\| undefined\}/.test(reportCode), 'empty string still passed');
check('没有残留 value={dir}', !/value=\{dir\}/.test(reportCode), 'bare value={dir} still there');
check('placeholder 文案还在', /点「扫描」或「选目录」/.test(reportPage), 'placeholder text lost');

/* ============================================================
 * 3. P2：flaky 自动比对取"最近的 2 个"，不是扫描顺序的前 2 个
 * ============================================================ */
check('空态按钮改叫「用最近扫描的 2 个目录比对」', /用最近扫描的 2 个目录比对/.test(reportPage), 'old label still there');
check('旧的「用前两次结果比对」已不在', !/用前两次结果比对/.test(reportPage), 'old label remains');
check('有 pickRecentDirs 这个纯函数', /function pickRecentDirs\(/.test(reportPage), 'no pickRecentDirs');

/** 抠出 doFlakyAuto 的函数体（到顶格的 `  };` 为止） */
const autoStart = reportPage.indexOf('const doFlakyAuto');
const autoSrc = autoStart < 0 ? '' : reportPage.slice(autoStart, reportPage.indexOf('\n  };', autoStart) + 5);
check('doFlakyAuto 存在且能抠出源码', autoSrc.length > 100, 'doFlakyAuto not found');
check('自动比对调 pickRecentDirs', /pickRecentDirs\(entries\)/.test(autoSrc), 'not using pickRecentDirs');
check('自动比对靠解析执行时间取最近（allureParse + stop）', /api\.allureParse\(/.test(autoSrc) && /t\.stop/.test(autoSrc), 'no execution-time source');
check('旧写法 dirs.slice(0, 2) 已经不在 doFlakyAuto 里', !/dirs\.slice\(0, 2\)/.test(autoSrc), 'still slicing scan order');
check('解析失败的目录会被跳过并计数', /bad\+\+/.test(autoSrc), 'no failure accounting');
check('凑不齐 2 个时给出可读的警告', /凑不齐 2 次执行/.test(autoSrc), 'no shortfall warning');
check('toast 带上这两个目录名（用户能核对）', /最近扫描的 2 个目录：' \+ picked\.join/.test(autoSrc), 'dirs not reported in toast');
check('doFlaky 支持 note 参数（结果 toast 里带目录名）', /const doFlaky = async \(useDirs\?: string\[\], note\?: string\)/.test(reportPage) && /note \? '（' \+ note \+ '）' : ''/.test(reportPage), 'note not wired');
check('真实比对仍走 allure:flaky', /api\.allureFlaky\(picked\)/.test(reportPage), 'no flaky invoke');

/* ---------- 纯函数直测：把 pickRecentDirs 抠出来跑 ---------- */
let pickRecent = null;
try {
  const m = reportPage.match(/function pickRecentDirs\([\s\S]*?\n\}/);
  if (!m) throw new Error('pickRecentDirs source not found');
  // 去掉 TS 的类型标注，剩下的就是普通 JS（这也是为什么这个函数被写成纯数据进纯数据出）
  const js = m[0]
    .replace(/\(entries: \{ dir: string; at: number \}\[\]\): string\[\]/, '(entries)')
    .replace(/: number/g, '')
    .replace(/: string\[\]/g, '');
  pickRecent = new Function('return ' + js)();
} catch (e) {
  check('pickRecentDirs 能被单独取出执行', false, e && e.message);
}
if (pickRecent) {
  check('pickRecentDirs 能被单独取出执行', true);
  checkFn('按 at 降序取最近两个', () => {
    const got = pickRecent([
      { dir: 'old', at: 100 },
      { dir: 'newest', at: 900 },
      { dir: 'mid', at: 500 }
    ]);
    assert.deepStrictEqual(got, ['newest', 'mid']);
  });
  checkFn('只有 1 个时返回 1 个（不去凑数）', () => {
    assert.deepStrictEqual(pickRecent([{ dir: 'only', at: 1 }]), ['only']);
  });
  checkFn('空输入返回空数组', () => {
    assert.deepStrictEqual(pickRecent([]), []);
  });
  checkFn('不改动入参数组的顺序', () => {
    const input = [
      { dir: 'a', at: 1 },
      { dir: 'b', at: 3 },
      { dir: 'c', at: 2 }
    ];
    pickRecent(input);
    assert.deepStrictEqual(input.map((e) => e.dir), ['a', 'b', 'c']);
  });
  checkFn('没有时间戳（at=0）的排最后', () => {
    const got = pickRecent([
      { dir: 'no-stamp', at: 0 },
      { dir: 'x', at: 10 },
      { dir: 'y', at: 20 }
    ]);
    assert.deepStrictEqual(got, ['y', 'x']);
  });
}

/* ============================================================
 * 4. P1：三个按钮的主次（HTML 报告是权威出口 → primary）
 * ============================================================ */
const iHtml = reportCode.indexOf('打开 HTML 报告');
const iReveal = reportCode.indexOf('打开原文件目录');
const iReparse = reportCode.indexOf('重新解析');
check('三个按钮都还在', iHtml > 0 && iReveal > 0 && iReparse > 0, 'button missing');
check('「打开 HTML 报告」排在最前', iHtml < iReveal && iReveal < iReparse, 'order changed');
check(
  '「打开 HTML 报告」是主按钮（type="primary"）',
  /type="primary"[\s\S]{0,200}打开 HTML 报告/.test(reportCode),
  'html report not primary'
);
check(
  '「重新解析」降成文字链（type="link"）',
  /type="link"[\s\S]{0,120}重新解析/.test(reportCode),
  'reparse not a link button'
);
check(
  '「打开原文件目录」不再是主按钮',
  !/type="primary"[\s\S]{0,200}打开原文件目录/.test(reportCode),
  'reveal still primary'
);

/* ============================================================
 * 5. 口径说明要诚实：来源 + 分位数取整规则
 * ============================================================ */
check('说明里写明指标来源 result.jtl / statistics.json', /result\.jtl/.test(reportPage) && /statistics\.json/.test(reportPage), 'source not stated');
check('说明里写明分位数取整规则与 JMeter 同口径', /分位数/.test(reportPage) && /取整/.test(reportPage) && /同口径/.test(reportPage), 'quantile note missing');
check('说明里给出核对方式（同一份 jtl 两边应该一致）', /两边数字应该对得上/.test(reportPage), 'no cross-check hint');

/* ============================================================
 * 6. 第 6 项（本次配置行）：数据拿不到 → 没做，也别编
 * ============================================================ */
check('没有编造「本次配置」这一行（解析结果里没有线程组/Ramp-Up 配置）', !/本次配置/.test(reportPage), 'fabricated config line');

/* ---------- 汇总（run-unit 按 "X/Y passed" 判分，别改成中文） ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 报告分析页（审查修复）测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
