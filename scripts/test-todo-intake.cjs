'use strict';
/**
 * 待办识别提炼器回归套件（unit 档：纯规则、纯函数，不碰真实资产、不起浏览器）
 *
 * 被测对象：src/utils/todoIntake.ts（用 esbuild 去类型后真跑，不是源码字符串匹配）
 * 覆盖：
 *   1. 拆消息 —— 丢时间戳/发送人行、去 @提及 与列表序号、字段行/纯链接行并入上一条、空文本；
 *   2. 六条真实群聊样例 —— 标题 / 类型 / 优先级 / 截止 / 环境括注 逐字段对照；
 *   3. 截止日期换算表 —— 锚点 2026-12-30（周三）、2026-12-27（周日）、跨年 1 月 15 日；相对日 / 星期 / 周 / 月 / 显式日期 / 过去事件 / 非法日期；
 *   4. 需求样例句式 + 显式项目 / 对接人 / 链接；
 *   5. 不编造 —— 没提日期就留空，「今天天气不错」不填截止日，纯文本不落库字段 status 恒为「待办」。
 *
 * 口径来源：2026-12-30 与用户确认的规则（见 docs/changelog v1.22.0 / src/utils/todoIntake.ts 头注）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra).slice(0, 260) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'todoIntake.ts'), 'utf8');
const js = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'es2020' }).code;
const mod = { exports: {} };
new Function('require', 'module', 'exports', js)(require, mod, mod.exports);
const { splitMessages, dateFromText, parseChatText, linksFromText } = mod.exports;

const D = (y, m, d) => new Date(y, m - 1, d);
const ANCHOR = D(2026, 12, 30); // 周三
const dueOf = (text, base) => {
  const r = dateFromText(text, base || ANCHOR);
  return r ? r.date : '';
};

/* ========================================================================== *
 * 1. 拆消息
 * ========================================================================== */
console.log('===== 1. 拆消息 =====');
checkFn('多行：每条一行；纯时间戳 / 发送人+时间 头行丢弃', () => {
  const msgs = splitMessages(['小瑟 14:32', '@小瑟 有空测一下退款流程', '2026-12-30 14:33', '产品-李敏 14:35', '小程序的测试清单发到测试环境了'].join('\n'));
  if (JSON.stringify(msgs) !== JSON.stringify(['有空测一下退款流程', '小程序的测试清单发到测试环境了'])) throw new Error(JSON.stringify(msgs));
});
checkFn('去掉开头的 @提及（可连续多个）和列表序号；不误伤版本号 "3.0版本"', () => {
  const msgs = splitMessages(['@小瑟 @产品-李敏 有空测一下', '1. 明天要回归支付', '- 后天上线', '3.0版本已发布'].join('\n'));
  if (JSON.stringify(msgs) !== JSON.stringify(['有空测一下', '明天要回归支付', '后天上线', '3.0版本已发布'])) throw new Error(JSON.stringify(msgs));
});
checkFn('字段行 / 纯链接行并入上一条消息，不单独成条；只有字段行没有正文时不出草稿', () => {
  const msgs = splitMessages(['产品提了个新需求：购物车券叠加', '需求方：产品-李敏', 'https://docs.example.local/a', '参考文档：https://docs.example.local/b', '另一条消息'].join('\n'));
  if (msgs.length !== 2 || !msgs[0].includes('需求方：产品-李敏') || !msgs[0].includes('docs.example.local/a') || !msgs[0].includes('参考文档')) throw new Error(JSON.stringify(msgs));
  const lone = splitMessages('需求方：产品-李敏');
  if (lone.length !== 0) throw new Error('meta-only text should not become a message: ' + JSON.stringify(lone));
});
checkFn('空文本 / 纯空白 / 只有时间戳行 → 空数组', () => {
  if (splitMessages('').length !== 0 || splitMessages('   \n\n').length !== 0 || splitMessages('14:32\n2026-12-30\n').length !== 0) throw new Error('not empty');
});

/* ========================================================================== *
 * 2. 六条真实群聊样例（2026-12-30 用户原话）
 * ========================================================================== */
console.log('\n===== 2. 六条真实群聊样例 =====');
const SIX = [
  '毕竟周末了，测试一下多试几个账号类型，子账号，合伙人，区代和总账号，跳转登录后功能正不正常，免得到时被打爆了',
  '@小瑟 有空测一下退款流程和退款定时器是否正常，测试服已更新，谢谢啦',
  '@小瑟 小程序的测试清单，发到测试环境了，有空的帮测下',
  '客来自营券的微信支付宝小程序发布了',
  '停车场配置改动，已经发生产环境了，也需要验证一下',
  '@小瑟 最新版的老默吃鱼增加了版本号的管理，微信发版后没办法手动更新时可以进入测试开发页面去清理本地缓存手动更新，这是新版本，可以测一下吗'
];
const six = parseChatText(SIX.join('\n'), ANCHOR);
check('六条消息 → 六张草稿（不丢、不并）', six.length === 6, six.length);
const s6 = six[0] || { data: {}, basis: {} };
const s2 = six[1] || { data: {}, basis: {} };
const s3 = six[2] || { data: {}, basis: {} };
const s4 = six[3] || { data: {}, basis: {} };
const s5 = six[4] || { data: {}, basis: {} };
const s1 = six[5] || { data: {}, basis: {} };

check('① 周末账号类型：标题「验证多账号类型跳转登录后功能（子账号 / 合伙人 / 区代 / 总账号）」', s6.data.title === '验证多账号类型跳转登录后功能（子账号 / 合伙人 / 区代 / 总账号）', s6.data.title);
check('① 周末账号类型：测试任务 / 高（原话「周末了」）/ 截止留空 / 说明是原话', s6.data.kind === '测试任务' && s6.data.priority === '高' && s6.data.dueAt === '' && s6.data.note === SIX[0], { kind: s6.data.kind, priority: s6.data.priority, dueAt: s6.data.dueAt });
check('① 依据写明「多试几个…正不正常」句式与「周末了 → 高」', /多试几个/.test(s6.basis.title) && /周末了/.test(s6.basis.priority), s6.basis);

check('② 退款流程：标题「验证退款流程与退款定时器（测试服）」', s2.data.title === '验证退款流程与退款定时器（测试服）', s2.data.title);
check('② 退款流程：测试任务 / 低（原话「有空」）/ 截止留空', s2.data.kind === '测试任务' && s2.data.priority === '低' && s2.data.dueAt === '', { kind: s2.data.kind, priority: s2.data.priority });
check('② 说明保留原话正文（只去掉开头的「@小瑟」提及，「谢谢啦」等正文不删不改）', s2.data.note === '有空测一下退款流程和退款定时器是否正常，测试服已更新，谢谢啦' && !/@小瑟/.test(s2.data.note) && /谢谢啦/.test(s2.data.note), s2.data.note);

check('③ 测试清单：标题「验证小程序的测试清单（测试环境）」', s3.data.title === '验证小程序的测试清单（测试环境）', s3.data.title);
check('③ 测试清单：测试任务 / 低（原话「有空」）/ 截止留空', s3.data.kind === '测试任务' && s3.data.priority === '低' && s3.data.dueAt === '', { kind: s3.data.kind, priority: s3.data.priority });

check('④ 客来自营券小程序：标题「验证客来自营券的微信支付宝小程序」/ 测试任务 / 中 / 截止留空', s4.data.title === '验证客来自营券的微信支付宝小程序' && s4.data.kind === '测试任务' && s4.data.priority === '中' && s4.data.dueAt === '', s4.data);

check('⑤ 停车场：标题「验证停车场配置改动（生产环境）」/ 测试任务 / 高（生产环境）/ 截止留空', s5.data.title === '验证停车场配置改动（生产环境）' && s5.data.kind === '测试任务' && s5.data.priority === '高' && s5.data.dueAt === '', s5.data);
check('⑤ 依据写明命中「发生产环境」→ 高（线上优先）', /生产环境/.test(s5.basis.priority) && /高/.test(s5.basis.priority), s5.basis.priority);

check('⑥ 老默吃鱼：标题「验证老默吃鱼版本号管理与手动更新」', s1.data.title === '验证老默吃鱼版本号管理与手动更新', s1.data.title);
check('⑥ 老默吃鱼：测试任务 / 中 / 截止留空 / 不带环境括注', s1.data.kind === '测试任务' && s1.data.priority === '中' && s1.data.dueAt === '' && !/（/.test(s1.data.title), { kind: s1.data.kind, priority: s1.data.priority });

check('六条草稿的 status 全是「待办」，project / requester / link 没写就留空（不编）', six.every((d) => d.data.status === '待办' && d.data.project === '' && d.data.requester === '' && d.data.link === '' && d.basis.dueAt === '原话没提日期，先留空'), six.map((d) => d.basis.dueAt));
check('草稿 id 唯一（draft-1 … draft-6）', JSON.stringify(six.map((d) => d.id)) === JSON.stringify(['draft-1', 'draft-2', 'draft-3', 'draft-4', 'draft-5', 'draft-6']));

/* ========================================================================== *
 * 3. 截止日期换算表
 * ========================================================================== */
console.log('\n===== 3. 截止日期换算 =====');
const DATE_CASES = [
  // [原话, 基准日, 期望]
  ['今天要回归支付', ANCHOR, '2026-12-30'],
  ['明天 14 点前给测测结果', ANCHOR, '2026-12-31'],
  ['明早前给我', ANCHOR, '2026-12-31'],
  ['后天要上线', ANCHOR, '2027-01-01'],
  ['大后天验收', ANCHOR, '2027-01-02'],
  ['下周要上', ANCHOR, '2027-01-10'],
  ['下周内', ANCHOR, '2027-01-10'],
  ['下下周上线', ANCHOR, '2027-01-17'],
  ['这周内验完', ANCHOR, '2027-01-03'],
  ['本周要交付', ANCHOR, '2027-01-03'],
  ['周末前要测完', ANCHOR, '2027-01-03'],
  ['这周末前', ANCHOR, '2027-01-03'],
  ['下周末要上线', ANCHOR, '2027-01-10'],
  ['下周三前给我', ANCHOR, '2027-01-06'],
  ['下个星期五上线', ANCHOR, '2027-01-08'],
  ['下下周一上线', ANCHOR, '2027-01-11'],
  ['周五前测完', ANCHOR, '2027-01-01'],
  ['周六 12 点前给我', ANCHOR, '2027-01-02'],
  ['月底前要验完', ANCHOR, '2026-12-31'],
  ['这个月内完成', ANCHOR, '2026-12-31'],
  ['下个月要上线', ANCHOR, '2027-01-31'],
  ['下个月底验收', ANCHOR, '2027-01-31'],
  ['下下个月上线', ANCHOR, '2027-02-28'],
  ['6月底上线', ANCHOR, '2027-06-30'],
  ['2027年1月10日前验完购物车', ANCHOR, '2027-01-10'],
  ['27年1月10日前要验完购物车模块', ANCHOR, '2027-01-10'],
  ['1月10日前验完', ANCHOR, '2027-01-10'],
  ['12月31日前', ANCHOR, '2026-12-31'],
  ['25号前给我测', ANCHOR, '2027-01-25'],
  ['25号前给我', D(2026, 11, 30), '2026-12-25'],
  ['5号前给我', D(2027, 1, 3), '2027-01-05'],
  ['12/31 前测完', ANCHOR, '2026-12-31'],
  ['2027-01-05 上线', ANCHOR, '2027-01-05'],
  ['2027/1/5 前完成', ANCHOR, '2027-01-05'],
  // 多时间同句：过去事件不算、取有效的更早一天；宁早勿晚
  ['今天发版了，明天前测完', ANCHOR, '2026-12-31'],
  ['月底前要完成，最好明天就测完', ANCHOR, '2026-12-31'],
  // 周日基准：下周一 = 明天
  ['下周一前', D(2026, 12, 27), '2026-12-28'],
  ['明天要测', D(2026, 12, 31), '2027-01-01'],
  ['月底前', D(2027, 12, 31), '2027-12-31'],
  ['明天前', D(2026, 12, 31), '2027-01-01']
];
for (const [text, base, want] of DATE_CASES) {
  check('「' + text + '」@' + base.getFullYear() + '-' + (base.getMonth() + 1) + '-' + base.getDate() + ' → ' + want, dueOf(text, base) === want, dueOf(text, base));
}

const EMPTY_CASES = [
  ['今天发版了，有空回归一下支付', '过去事件 + 有空'],
  ['周末了，赶紧测', '裸「周末了」不是截止'],
  ['尽快测一下', '尽快只当优先级线索'],
  ['有空帮我测测', '有空只当优先级线索'],
  ['不急，不急', '不急只当优先级线索'],
  ['毕竟周末了，测试一下多试几个账号类型', '周末了不算截止'],
  ['昨天已经上线了', '昨天不支持，也不该变成今天'],
  ['2月30日前', '非法日期不猜'],
  ['2027-02-29 前', '平年 2 月 29 日非法不猜'],
  ['今天天气不错', '光秃秃「今天」后面不是截止语义'],
  ['版本已发布', '无日期'],
  ['', '空文本']
];
for (const [text, why] of EMPTY_CASES) {
  check('留空：' + why + '（' + (text || '空串') + '）', dueOf(text, ANCHOR) === '', dueOf(text, ANCHOR));
}
check('合法闰年 2028-02-29 可识别', dueOf('2028年2月29日前', ANCHOR) === '2028-02-29', dueOf('2028年2月29日前', ANCHOR));
check('依据：写明年月日来源与结果', /27年1月10日/.test((dateFromText('27年1月10日前要验完购物车模块', ANCHOR) || {}).basis) && /2027-01-10/.test(dateFromText('27年1月10日前要验完购物车模块', ANCHOR).basis));
check('依据：无年份已过写「今年已过，取明年」', /取明年/.test((dateFromText('1月10日前', ANCHOR) || {}).basis), (dateFromText('1月10日前', ANCHOR) || {}).basis);
check('依据：「下周要上」写明取该周最后一天（周日）', /周日/.test((dateFromText('下周要上', ANCHOR) || {}).basis), (dateFromText('下周要上', ANCHOR) || {}).basis);
check('parseChatText 不传 today 时用当天（结果形如 YYYY-MM-DD HH:mm 或空）', (() => { const d = parseChatText('明天前测完'); return /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(d[0].data.dueAt) || d[0].data.dueAt === ''; })());

console.log('\n===== 3b. 截止时刻（v1.24.0：日期 + 时刻，没提时刻按「下班时间」，缺省 18:00） =====');
const TIME_CASES = [
  // [原话, 期望的 data.dueAt, 选项]
  ['明天 14 点前给测测结果', '2026-12-31 14:00'],
  ['明天上午10点30分前回归完', '2026-12-31 10:30'],
  ['明天下午3点半之前要验完', '2026-12-31 15:30'],
  ['明天晚上8点前', '2026-12-31 20:00'],
  ['明天中午12点前', '2026-12-31 12:00'],
  ['明天 10:30 前回归完', '2026-12-31 10:30'],
  ['27年1月10日前要验完购物车模块', '2027-01-10 18:00'],
  ['明天下班前要验完', '2026-12-31 18:00'],
  ['明天前测完', '2026-12-31 18:00'],
  ['明天下班前要验完', '2026-12-31 17:30', { dayEnd: '17:30' }],
  ['明天前测完', '2026-12-31 17:30', { dayEnd: '17:30' }],
  ['明天 14 点前给测测结果', '2026-12-31 14:00', { dayEnd: '17:30' }],
  ['明早前给我', '2026-12-31 18:00', { dayEnd: '乱写' }]
];
for (const [text, want, opt] of TIME_CASES) {
  const d = parseChatText(text, ANCHOR, opt)[0];
  check('「' + text + '」' + (opt ? '@dayEnd=' + opt.dayEnd : '') + ' → ' + want, !!d && d.data.dueAt === want, d && d.data.dueAt);
}
check('时刻识别：非法时刻不猜（越界/脏时刻当「没提时刻」→ 走默认下班时间 17:30，绝不产出 25:00 / 10:75）', ['明天 25 点前测完', '明天 10 点 70 分前测完', '明天 10:75 前测完', '明天 24 点前测完'].every((t) => {
  const d = parseChatText(t, ANCHOR, { dayEnd: '17:30' })[0];
  return !!d && d.data.dueAt === '2026-12-31 17:30' && /没提时刻/.test(d.basis.dueAt);
}));
check('时刻依据：basis.dueAt 写明时刻来源或「没提时刻，默认 18:00」', /18:00/.test((parseChatText('明天前测完', ANCHOR)[0] || {}).basis.dueAt || '') && /14:00/.test((parseChatText('明天 14 点前测测', ANCHOR)[0] || {}).basis.dueAt || ''));

/* ========================================================================== *
 * 4. 需求句 + 显式项目 / 对接人 / 链接
 * ========================================================================== */
console.log('\n===== 4. 需求句与显式字段 =====');
const req = parseChatText(
  ['【订单中心】需求：对账报表要加导出，支持按商户+日期范围导出 Excel，27年1月10日前给到', '需求方：产品-李敏', '参考文档：https://docs.example.local/order-report'].join('\n'),
  ANCHOR
);
check('多行字段并入同一条 → 只出 1 张草稿', req.length === 1, req.length);
const rq = req[0] || { data: {}, basis: {} };
check('需求：类型「需求」/ 优先级默认「中」/ 截止 2027-01-10 18:00（取自首句里的「27年1月10日前给到」，没提时刻按默认下班时间）', rq.data.kind === '需求' && rq.data.priority === '中' && rq.data.dueAt === '2027-01-10 18:00', { kind: rq.data.kind, priority: rq.data.priority, dueAt: rq.data.dueAt });
check('需求：标题按「需求：…」提炼（验证 + 对象，去掉口语「要加」）', rq.data.title === '验证对账报表新增导出', rq.data.title);
check('显式字段：【订单中心】→ 所属项目；需求方：→ 对接人；参考文档链接 → 参考链接', rq.data.project === '订单中心' && rq.data.requester === '产品-李敏' && rq.data.link === 'https://docs.example.local/order-report', { project: rq.data.project, requester: rq.data.requester, link: rq.data.link });
check('需求：说明保留整段原话（含换行与字段行）', rq.data.note === '【订单中心】需求：对账报表要加导出，支持按商户+日期范围导出 Excel，27年1月10日前给到\n需求方：产品-李敏\n参考文档：https://docs.example.local/order-report', rq.data.note);
check('需求：依据含类型 / 标题 / 截止 / 链接四条说明', /需求/.test(rq.basis.kind) && /需求：/.test(rq.basis.title) && /27年1月10日/.test(rq.basis.dueAt) && /链接/.test(rq.basis.link || ''), rq.basis);

const req2 = parseChatText('产品提了个新需求：购物车券叠加，27年1月10日前要验完', ANCHOR)[0];
check('需求句 2：标题「验证购物车券叠加」/ 需求 / 中 / 2027-01-10 18:00', req2.data.title === '验证购物车券叠加' && req2.data.kind === '需求' && req2.data.priority === '中' && req2.data.dueAt === '2027-01-10 18:00', req2.data);
const req3 = parseChatText('订单查询要验证一下，需求方：产品-李敏', ANCHOR)[0];
check('出现「需求方：」不算需求类型（(?!方) 守卫）→ 测试任务', req3.data.kind === '测试任务' && req3.data.requester === '产品-李敏', { kind: req3.data.kind, requester: req3.data.requester });
const proj = parseChatText('支付回调要测一下，项目：订单中心，链接 https://example.local/pay。', ANCHOR)[0];
check('显式项目：标签 → project；标题为验证句式；句末链接收进参考链接（去掉句号）', proj.data.project === '订单中心' && proj.data.title === '验证支付回调' && proj.data.link === 'https://example.local/pay', proj.data);
const proj2 = parseChatText('项目：订单中心\n需求方：产品-李敏\n退款要验证一下', ANCHOR);
check('开头先出现的字段行并入第一条真消息（项目 / 对接人 都认出来）', proj2.length === 1 && proj2[0].data.project === '订单中心' && proj2[0].data.requester === '产品-李敏' && /退款要验证一下/.test(proj2[0].data.note), proj2.map((d) => d.data));
check('没有固定句式的原话 → 标题取第一句并标注（可改）', (() => {
  const d = parseChatText('大家周末愉快呀', ANCHOR)[0];
  return d.data.title.length > 0 && /可改/.test(d.basis.title) && d.data.dueAt === '' && d.data.priority === '中';
})(), parseChatText('大家周末愉快呀', ANCHOR)[0]);
check('空文本 / 只有 @ 或时间戳 → 0 张草稿', parseChatText('', ANCHOR).length === 0 && parseChatText('@小瑟  \n14:32\n2026-12-30\n', ANCHOR).length === 0, parseChatText('@小瑟  \n14:32\n', ANCHOR).length);
check('「日期 时间 发送人」格式的表头行丢弃；但「日期 + 正文」不丢', (() => {
  const msgs = parseChatText('2026/12/30 10:02 产品-李敏\n@小瑟 退款流程有空帮忙测一下\n2026-12-30 前要测完对账报表', ANCHOR);
  if (msgs.length !== 2) throw new Error('got ' + msgs.length + ': ' + JSON.stringify(msgs.map((d) => d.data.title)));
  if (!msgs[0].data.title.includes('退款流程')) throw new Error(JSON.stringify(msgs[0].data));
  if (!msgs[1].data.dueAt) throw new Error('date+text line lost its due: ' + JSON.stringify(msgs[1].data));
  return true;
})());
check('纯附和 / 客套 / 表情不成草稿（好的收到 / 谢谢啦 / ok / 👍 / 辛苦了）；夹在消息中间也不丢真任务', (() => {
  const noise = parseChatText('好的收到\n谢谢啦！\nok\n👍👍\n辛苦了\n在吗？', ANCHOR);
  if (noise.length !== 0) throw new Error('noise leaked: ' + JSON.stringify(noise.map((d) => d.data.title)));
  const msgs = parseChatText('好的收到\n退款流程有空帮忙测一下\n谢谢，辛苦了\n购物车券叠加已发测试环境，明天前要验完\n明白', ANCHOR);
  if (msgs.length !== 2) throw new Error('expected 2 real drafts, got ' + msgs.length + ': ' + JSON.stringify(msgs.map((d) => d.data.title)));
  if (msgs[0].data.priority !== '低' || msgs[1].data.dueAt !== '2026-12-31 18:00') throw new Error(JSON.stringify(msgs.map((d) => d.data)));
  return true;
})());

/* ========================================================================== *
 * 5. 多条链接（v1.23.0）：短标签 + 链接行并入上一条；一条消息里的 URL 全部收进参考链接，一条一行
 * ========================================================================== */
console.log('\n===== 5. 多条链接 =====');
const shotMulti = parseChatText(
  [
    '商家端资金池充值，会员充值，修改密码的发布到测试环境了，微信充值的只能在线上测试，可以使用输入url访问',
    '资金池充值 https://test.example.local/recharge?from=wx',
    '会员充值：https://test.example.local/vip',
    '修改密码 https://test.example.local/pwd。'
  ].join('\n'),
  ANCHOR
);
check('截图场景：正文 + 三行「短标签 + 链接」→ 只出 1 张草稿（链接行并入正文，不各自成条）', shotMulti.length === 1, shotMulti.map((d) => d.data.title));
check('三条链接按出现顺序一行一条填进参考链接（去句号，保留 ?from=wx 参数）', shotMulti[0] && shotMulti[0].data.link === 'https://test.example.local/recharge?from=wx\nhttps://test.example.local/vip\nhttps://test.example.local/pwd', shotMulti[0] && shotMulti[0].data.link);
check('说明 / 备注保留整段原话（含三行链接）', !!shotMulti[0] && /资金池充值 https:\/\/test\.example\.local\/recharge\?from=wx/.test(shotMulti[0].data.note) && /修改密码 https:\/\/test\.example\.local\/pwd。/.test(shotMulti[0].data.note), shotMulti[0] && shotMulti[0].data.note);
check('识别依据写明认出了 3 条链接、每行一条', !!shotMulti[0] && /3 条链接/.test(shotMulti[0].basis.link || '') && /每行一条/.test(shotMulti[0].basis.link || ''), shotMulti[0] && shotMulti[0].basis.link);

checkFn('去重：同一链接在正文 / 字段行 / 链接行重复出现只留一次，顺序按首次出现', () => {
  const d = parseChatText('退款流程要验证一下\n参考文档：https://a.example/doc\nhttps://a.example/doc\n补充 https://b.example/x https://a.example/doc', ANCHOR)[0];
  if (d.data.link !== 'https://a.example/doc\nhttps://b.example/x') throw new Error(JSON.stringify(d.data.link));
  if (!/2 条链接/.test(d.basis.link || '')) throw new Error('basis: ' + d.basis.link);
});
checkFn('linksFromText：全角标点 / 反引号 / 括号 / 句末英文标点都截干净，query 里的 ? & = 保留', () => {
  const got = linksFromText('看 `https://a.example/pay?x=1&y=2` 和（https://b.example/doc）。再看 https://c.example/x!，最后 https://d.example/y:,');
  const want = ['https://a.example/pay?x=1&y=2', 'https://b.example/doc', 'https://c.example/x', 'https://d.example/y'];
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(JSON.stringify(got));
  if (linksFromText('没有链接的一段话').length !== 0) throw new Error('should be empty');
});
checkFn('一句带正文的任务消息里出现链接 → 仍是独立消息，链接收进自己草稿', () => {
  const two = parseChatText('支付回调要测一下，文档 https://example.local/pay\n退款流程有空帮忙测一下', ANCHOR);
  if (two.length !== 2) throw new Error('got ' + two.length + ': ' + JSON.stringify(two.map((d) => d.data.title)));
  if (two[0].data.link !== 'https://example.local/pay' || two[1].data.link !== '') throw new Error(JSON.stringify(two.map((d) => d.data.link)));
});
checkFn('一句话在派活 + 链接（无逗号）不误判成「标签 + 链接」，仍单独成草稿', () => {
  const one = parseChatText('支付回调要测一下 https://example.local/pay', ANCHOR);
  if (one.length !== 1 || one[0].data.link !== 'https://example.local/pay') throw new Error(JSON.stringify(one.map((d) => d.data)));
});
checkFn('只有链接行没有正文 → 不出草稿（与原有纯链接行口径一致）', () => {
  const only = parseChatText('https://a.example/x\n会员充值 https://b.example/y', ANCHOR);
  if (only.length !== 0) throw new Error('got ' + only.length + ': ' + JSON.stringify(only.map((d) => d.data)));
});
checkFn('链接行排在正文前面（先链接后说明）也并入紧跟的那条正文', () => {
  const one = parseChatText('会员充值 https://a.example/vip\n退款流程要验证一下', ANCHOR);
  if (one.length !== 1 || one[0].data.link !== 'https://a.example/vip') throw new Error(JSON.stringify(one.map((d) => d.data)));
});

console.log('\n===== 6. 标题切词回归（v1.24.0） =====');
const titleOf = (t) => { const d = parseChatText(t, ANCHOR)[0]; return d ? d.data.title : ''; };
check('高发 bug：「再验证下，测试boss，禁用和删除用户，不能登录」→ 标题「验证测试boss」，不再切成「验证试boss」', titleOf('再验证下，测试boss，禁用和删除用户，不能登录') === '验证测试boss', titleOf('再验证下，测试boss，禁用和删除用户，不能登录'));
{
  const raw = '再验证下，测试boss，禁用和删除用户，不能登录';
  const d = parseChatText(raw, ANCHOR)[0];
  check('说明留原话，一个标点不改', d && d.data.note === raw, d && d.data.note);
  check('依据仍写明按「测一下…」句式提炼', !!d && /按「测一下…」句式提炼/.test(d.basis.title || ''), d && d.basis.title);
  check('其余字段不受影响（类型测试任务、截止为空）', !!d && d.data.kind === '测试任务' && d.data.dueAt === '', d && JSON.stringify({ k: d.data.kind, dueAt: d.data.dueAt }));
}
check('「测试退款流程是否正常」→ 长词「测试」先吃，不被单字「测」切出「试退款」', titleOf('测试退款流程是否正常') === '验证退款流程', titleOf('测试退款流程是否正常'));
check('「测试登录功能」→「验证登录功能」', titleOf('测试登录功能') === '验证登录功能', titleOf('测试登录功能'));
check('「验证支付回调」→「验证支付回调」（不会叠成「验证验证…」）', titleOf('验证支付回调') === '验证支付回调', titleOf('验证支付回调'));
check('光杆动词成句：「测一下，退款流程是否正常」→ 对象取下一分句「退款流程」', titleOf('测一下，退款流程是否正常') === '验证退款流程', titleOf('测一下，退款流程是否正常'));
check('带语气词：「测一下吧，购物车下单流程」→「验证购物车下单流程」', titleOf('测一下吧，购物车下单流程') === '验证购物车下单流程', titleOf('测一下吧，购物车下单流程'));
check('「再验证下，购物车下单流程是否正常」→「验证购物车下单流程」', titleOf('再验证下，购物车下单流程是否正常') === '验证购物车下单流程', titleOf('再验证下，购物车下单流程是否正常'));
check('「测试一下退款流程和退款定时器是否正常」→「验证退款流程与退款定时器」', titleOf('测试一下退款流程和退款定时器是否正常') === '验证退款流程与退款定时器', titleOf('测试一下退款流程和退款定时器是否正常'));
{
  const t1 = titleOf('测一下，测试服已更新，谢谢');
  check('下一句是状态通知（已更新）不拿来当对象，退回原话兜底', t1 === '测一下', t1);
  const t2 = titleOf('测试服已更新，有空的测一下');
  check('裸动词不碰状态通知句「测试服已更新」', t2 === '测试服已更新', t2);
  const t3 = titleOf('测试环境已更新，退款流程要回归一下');
  check('状态通知 + 显式动词句：仍能认出差事对象', t3 === '验证退款流程（测试环境）', t3);
  const t4 = titleOf('验证一下，测一下支付回调');
  check('下一句也是派活（含显式动词）不拿来当对象，改用后句的对象', t4 === '验证支付回调', t4);
  const t5 = titleOf('再验证下，谢谢啦');
  check('下一句是客套不拿来当对象', !/谢谢/.test(t5), t5);
}

/* ========================================================================== *
 * 汇总
 * ========================================================================== */
const failed = results.filter((r) => !r.ok);
console.log('===== 待办识别提炼器 回归套件 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
