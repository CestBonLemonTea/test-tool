/**
 * 待办识别提炼器（纯本地规则，零网络 / 零依赖 / 零副作用）
 *
 * 输入：从群里直接粘出来的提测通知 / 需求消息（一条或多条，可带时间戳行、@我、序号）。
 * 输出：每条消息一张「草稿」——九个字段 + 每格的识别依据（灰色小字给用户看「为什么这么判」）。
 *
 * 口径（2026-12-30 与用户逐条确认，改规则前先回看 docs/接续指南 或聊天记录）：
 *   · 不做「是不是待办」过滤：粘进来的默认都建，默认全勾，用户可取消 / 删除 / 改任意字段；
 *   · 类型：原话出现「需求」（不含「需求方」）归「需求」，其余默认「测试任务」；「其他工作」不自动判；
 *   · 优先级只有 高 / 中 / 低 三档：
 *       高——「周末了 / 被打爆 / 很急 / 马上 / 尽快…」或提到「生产环境 / 线上环境 / 已上线」；
 *       低——「有空 / 抽空 / 不急 / 方便的时候」；
 *       其余「中」；高 > 线上 > 低 依次判定；
 *   · 截止日期：基准日 = 识别当天（本地日期，不用聊天时间戳），一周从周一开始：
 *       显式年月日 / 月日（没写年份且今年已过 → 明年）/ N 号（没写月份 → 最近还没到的那个月）；
 *       本周 / 下周 / 周末（取该周周日）；N 月底 / 这个月 / 下个月（取该月最后一天）；
 *       今天 / 明天 / 后天 / 大后天；具体星期几（本周X / 下周X / 周X）；
 *       「有空 / 尽快 / 不急」不设日期；紧跟「发版 / 上线…了」的过去事件词（如「今天发版了」）不算截止；
 *       同句多个时间：优先带截止语义（前 / 截止 / 验完 / 要 / 上线…）的，其次取更早的那天（宁早勿晚）；
 *   · 截止时刻（v1.24.0）：截止日期 + 时刻一起写进 dueAt（'YYYY-MM-DD HH:mm'）。
 *       紧跟日期（同一分句内）的「14点 / 14:30 / 下午3点半 / 下午三点」等直接采用；
 *       「下班前 / 下班之前」按设置里的「下班时间」（dayEnd，默认 18:00）；「中午前」= 12:00；
 *       日期后面没交代时刻 → 按「下班时间」补齐（默认 18:00），依据里写明是默认值；
 *       认不出日期就不设截止（只有时刻没有日期不算截止）。
 *   · 标题：按提测句式提炼（需求：… / 多试几个…正不正常 / 新增了… / 已发环境·已发布 / 测一下…），
 *       认不出就取第一句原话（可改）；测试服 / 测试环境 / 生产环境等进标题括注；
 *   · 说明：原话原样保留；项目 / 对接人只认显式标签（【项目】 / 项目： / 对接人：），不猜；
 *   · 链接：把原话里所有 http(s) 链接按出现顺序去重收进「参考链接」，一条一行（多条用换行分隔）；
 *   · 任何字段识别偏了都能在预览里直接改，全部保存之前不落库。
 */

export type IntakeBasis = {
  title: string;
  kind: string;
  priority: string;
  dueAt: string;
  link?: string;
  note: string;
};

/** 与 todos 集合九字段一一对应（status 草稿固定「待办」） */
export type IntakeTodoData = {
  title: string;
  kind: string;
  status: string;
  priority: string;
  dueAt: string;
  project: string;
  requester: string;
  link: string;
  note: string;
};

export type IntakeDraft = {
  id: string;
  raw: string;
  data: IntakeTodoData;
  basis: IntakeBasis;
};

/** 预览窗「全部保存」的逐条回执：页面逐个 persist，成功 / 失败的草稿 key 原样带回 */
export type SaveResult = {
  savedKeys: string[];
  failedKeys: string[];
  error?: string;
};

/* ------------------------------ 拆消息 ------------------------------ */

const TIME_RE = '\\d{1,2}:\\d{2}(?::\\d{2})?';

/** 一条链接的写法（链接字符集与 linksFromText 共用同一套边界：遇空白 / 中英文标点即止） */
const URL_TOKEN = 'https?:\\/\\/[^\\s，。；：、！？（）【】《》「」『』`()\\[\\]"\'<>;]+';
/**
 * 「只有链接或短标签 + 链接」的行：资金池充值 https://… / 会员充值：https://… / https://…
 * 这类行是上一条消息的补充链接，不单独成一条待办（一句话里带正文的链接行不算，仍是独立消息）。
 */
const LINK_LINE_RE = new RegExp('^(?:[^\\s，。；：！？]{0,16}[\\s:：]*' + URL_TOKEN + '[\\s，,、。；;.!！？?]*)+$', 'i');
/** 标签里出现这些字眼说明是「一句话在派活」，不是「名字 + 链接」：这种带链接的行仍是独立消息，不能并进上一条 */
const LINK_LABEL_BAD_RE = /要|测|验|看|查|请|帮|麻烦|需要|可以|能否|是否|正常|吗|呢|吧|了|的|啊|呀|哦|嘛/;

function isLinkLine(line: string): boolean {
  if (!LINK_LINE_RE.test(line)) return false;
  const labelOnly = line.replace(new RegExp(URL_TOKEN, 'gi'), '');
  return !LINK_LABEL_BAD_RE.test(labelOnly);
}

function isMetaLine(line: string): boolean {
  return (
    new RegExp('^\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}日?\\s*(?:' + TIME_RE + ')?$').test(line) ||
    new RegExp('^\\d{1,2}[-/.月]\\d{1,2}日?\\s*' + TIME_RE + '$').test(line) ||
    new RegExp('^(?:昨天|前天|今天|星期[一二三四五六日天]|周[一二三四五六日天])\\s*(?:' + TIME_RE + ')?$').test(line) ||
    new RegExp('^(?:上午|下午|中午|晚上|凌晨)?\\s*' + TIME_RE + '$').test(line) ||
    new RegExp('^[^\\s:：，。,.!?！？]{1,12}\\s+(?:上午|下午|中午|晚上|凌晨)?\\s*' + TIME_RE + '$').test(line) ||
    new RegExp('^[^\\s:：，。,.!?！？]{1,16}\\s+\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}日?\\s*' + TIME_RE + '$').test(line) ||
    // 微信 / QQ 复制出来的「2026/12/30 10:02 产品-李敏」：日期 + 时间 + 发送人；必须带时间，免得把「2026-12-30 前要测完」这种正文当表头丢掉
    new RegExp('^\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}日?\\s+(?:上午|下午|中午|晚上|凌晨)?\\s*' + TIME_RE + '\\s+[^\\s:：，。,.!?！？]{1,16}$').test(line)
  );
}

function cleanMessage(line: string): string {
  let s = line.trim();
  // WeChat / QQ 复制出来的 "@某人 " 或 "@某人\u2005"，可连续多个
  s = s.replace(/^(?:@[^\s@]{1,24}(?:[\s\u2005]+|$))+/, '');
  s = s.replace(/^@我[\s\u2005]*/, '');
  // 只看「1. 」「1、」「- 」「• 」这种后面带空白的列表序号，避免误伤 "3.0版本"
  s = s.replace(/^(?:\d{1,2}[.、)）]|[-*•·])\s+/, '');
  return s.trim();
}

/** 纯附和 / 客套 / 表情（「好的收到」「谢谢啦」「👍」）：不是待办，拆消息时直接丢掉 */
const SMALL_TOKEN =
  '(?:好的|好滴|好嘞|好哒|好呢|好吧|好|收到|已收到|收到了|嗯+|哦+|噢|ok|okay|行|可以|明白|了解|知道了|知道|谢谢|感谢|辛苦了?|辛苦啦|没问题|稍等|在吗|早安|早上好|晚上好|哈哈+|h+h+h*|是的|对的|对|1|\\+1|赞|牛|厉害|👍|🙏|😂|😄|😊|❤️|🙌)';
const SMALL_RE = new RegExp('^(?:' + SMALL_TOKEN + '[啦了呀啊哦嘛呢哈\\s，,、。.!！?？~～…]*)+$', 'i');
function isSmallTalk(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (SMALL_RE.test(t)) return true;
  // 纯表情 / 纯标点，没有任何文字或数字
  return !/[\u4e00-\u9fa5A-Za-z0-9]/.test(t);
}

/** 一段粘贴文本 → 若干条消息（按行拆；丢弃纯时间戳 / 发送人+时间这类头行，去掉开头的 @提及 与列表序号） */
export function splitMessages(text: string): string[] {
  const norm = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '');
  const out: string[] = [];
  /** 开头就先出现的字段行（没有上一条消息可挂）：先存着，等第一条真消息来了并到它头上 */
  let pendingMeta: string[] = [];
  for (const rawLine of norm.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (isMetaLine(line)) continue;
    const cleaned = cleanMessage(line);
    if (!cleaned || isMetaLine(cleaned)) continue;
    if (isSmallTalk(cleaned)) continue;
    // 紧跟在某条消息后面的「字段行 / 纯链接行」算同一条消息的补充信息，不单独成条：
    //   需求方：产品-李敏 / 对接人：… / 项目：… / 参考文档：https://…
    const isMetaField = /^(?:需求方|对接人|联系人|所属项目|项目|业务线|参考链接|参考文档|文档链接|文档|链接|备注|说明)\s*[:：]/.test(cleaned);
    const isLinkOnly = isLinkLine(cleaned);
    if (isMetaField || isLinkOnly) {
      if (out.length) out[out.length - 1] = out[out.length - 1] + '\n' + cleaned;
      else pendingMeta.push(cleaned);
      continue;
    }
    out.push(pendingMeta.length ? pendingMeta.join('\n') + '\n' + cleaned : cleaned);
    pendingMeta = [];
  }
  return out;
}

/* ------------------------------ 日期工具（一律本地日期） ------------------------------ */

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

function ymd(d: Date): string {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

/** 按本地年月日构造并校验（2 月 31 日这种直接判非法，不偷偷进位） */
function makeDate(y: number, m: number, d: number): Date | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

function startDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

/* ------------------------------ 截止时刻（v1.24.0） ------------------------------ */

/** 默认截止时刻 / 下班时间（与 shared/settings-schema.DAY_END_TIME_DEFAULT 一致，测试脚本有对齐断言） */
export const DEFAULT_DAY_END = '18:00';

/** 归一 'H:mm' / 'HH:mm' → 'HH:mm'；脏值回落 DEFAULT_DAY_END（与 resolveNotifyTime 同口径） */
export function resolveDayEnd(raw?: string): string {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(raw == null ? '' : raw));
  if (!m) return DEFAULT_DAY_END;
  const h = +m[1];
  const mi = +m[2];
  if (h > 23 || mi > 59) return DEFAULT_DAY_END;
  return pad2(h) + ':' + m[2];
}

/** 识别器可选项：dayEnd = 设置里的「下班时间」（默认截止时刻 / 「下班前」的口径） */
export type IntakeOptions = { dayEnd?: string };

const CN_HOUR: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12
};

/** 识别到的时刻候选；hm === 'DAY_END' 表示「下班前」这种要按设置补齐的时段词 */
type ClockCand = { start: number; hm: string; word: string; score: number };

/** 12 小时制 + 时段词 → 24 小时制；矛盾（如「上午14点」）返回 null */
function to24h(h: number, period: string): number | null {
  if (h < 0 || h > 23) return null;
  if (!period) return h;
  if (period === '下午' || period === '傍晚') {
    if (h > 12) return h;
    return h === 12 ? 12 : h + 12;
  }
  if (period === '晚上' || period === '夜里' || period === '夜间') {
    if (h > 12) return h;
    return h === 12 ? 0 : h + 12;
  }
  if (period === '中午') {
    if (h >= 1 && h <= 5) return h + 12;
    return h;
  }
  // 上午 / 早上 / 早晨 / 凌晨
  if (h > 12) return null;
  return h === 12 ? 0 : h;
}

/**
 * 从一句话里找出所有时刻候选（不关心日期）：
 *   ① 数字钟点：14点 / 14点半 / 14点30分 / 下午3点 / 上午10时30分
 *   ② 中文钟点：下午三点前 / 三点半（必须带时段词或「半 / 分」，避免把「快一点」当成 01:00）
 *   ③ 冒号时刻：14:30 / 下午3:30（排除地址端口 / 版本号这类前后紧贴数字、小数点或字母的写法）
 *   ④ 时段词：下班前 / 下班之前 / 下班以前（DAY_END，按设置）；中午前 / 中午之前（12:00）
 */
function clocksFromText(src: string): ClockCand[] {
  const out: ClockCand[] = [];
  const PERIOD = '(上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|夜里|夜间)?';
  let m: RegExpExecArray | null;

  const reDian = new RegExp(PERIOD + '\\s*(\\d{1,2})\\s*[点時时](?:\\s*(半|一刻|三刻)|\\s*(\\d{1,2})\\s*分?)?', 'g');
  while ((m = reDian.exec(src))) {
    const h = to24h(Number(m[2]), m[1] || '');
    if (h == null) continue;
    let mi = 0;
    if (m[3] === '半') mi = 30;
    else if (m[3] === '一刻') mi = 15;
    else if (m[3] === '三刻') mi = 45;
    else if (m[4] != null) mi = Number(m[4]);
    if (mi > 59) continue;
    out.push({ start: m.index, hm: pad2(h) + ':' + pad2(mi), word: m[0].trim(), score: 2 });
  }

  const reCn = new RegExp(PERIOD + '\\s*([一二两三四五六七八九十]{1,3})\\s*[点時时](?:\\s*(半)|\\s*([一二三四五]?十?[一二三四五六七八九]?)\\s*分)?', 'g');
  while ((m = reCn.exec(src))) {
    const period = m[1] || '';
    // 中文数字钟点必须有「时段词 / 半 / X分」兜底语义，否则「快一点 / 早一点」会被误当 01:00
    if (!period && !m[3] && !m[4]) continue;
    const h12 = CN_HOUR[m[2]];
    if (h12 == null) continue;
    const h = to24h(h12, period);
    if (h == null) continue;
    let mi = 0;
    if (m[3] === '半') mi = 30;
    else if (m[4]) {
      const mm = /^([一二三四五]?)(十?)([一二三四五六七八九]?)$/.exec(m[4]);
      if (!mm) continue;
      const tens = mm[2] ? (mm[1] ? CN_HOUR[mm[1]] * 10 : 10) : 0;
      const ones = mm[3] ? CN_HOUR[mm[3]] : 0;
      mi = tens + ones;
    }
    if (mi > 59) continue;
    out.push({ start: m.index, hm: pad2(h) + ':' + pad2(mi), word: m[0].trim(), score: 2 });
  }

  const reColon = new RegExp(PERIOD + '\\s*(\\d{1,2})\\s*[:：]\\s*(\\d{2})(?!\\d)', 'g');
  while ((m = reColon.exec(src))) {
    const hourPos = m.index + m[0].search(/\d/);
    const prev = hourPos > 0 ? src[hourPos - 1] : '';
    if (prev && /[0-9A-Za-z.]/.test(prev)) continue;
    const h = to24h(Number(m[2]), m[1] || '');
    if (h == null) continue;
    const mi = Number(m[3]);
    if (mi > 59) continue;
    out.push({ start: m.index, hm: pad2(h) + ':' + pad2(mi), word: m[0].trim(), score: 2 });
  }

  const reWord = /(下班)(?:之前|以前|前)|(中午)(?:之前|以前|前)/g;
  while ((m = reWord.exec(src))) {
    if (m[1]) out.push({ start: m.index, hm: 'DAY_END', word: m[0], score: 1 });
    else out.push({ start: m.index, hm: '12:00', word: m[0], score: 1 });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

/** 周一算一周的开始，返回本周一的本地 0 点 */
function mondayOf(d: Date): Date {
  const dow = (d.getDay() + 6) % 7;
  return addDays(startDay(d), -dow);
}

const WD_IDX: Record<string, number> = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };

type DateCand = { start: number; end: number; date: string; basis: string; score: number };

const DEADLINE_CUE = /(?:前|之前|以前|之内|内|截止|验完|测完|验收|测试|回归|验证|帮测|测测|测一|完成|上线|发布|发版|提测|交付|到期|要|必须|得|给|交)/;

/**
 * 从一句话里提炼截止日期（YYYY-MM-DD）+ 依据文本；认不出返回 null（不编日期）。
 * today 仅取「年月日」三个本地分量，时分秒 / 时区不参与。
 */
export function dateFromText(text: string, today: Date, opts?: IntakeOptions): { date: string; dueAt: string; basis: string } | null {
  const src = String(text || '');
  if (!src.trim()) return null;
  const base = startDay(today);
  const cands: DateCand[] = [];
  /** 显式写了日期但非法（2 月 30 日这种）：整段封住，免得被后面的「30 日前」捡漏 */
  const blocked: Array<{ start: number; end: number }> = [];
  const isBlocked = (start: number, end: number) => blocked.some((b) => start < b.end && end > b.start);

  const tailOf = (end: number) => src.slice(end, end + 6);
  /** 只看紧跟在后面的那半句（遇到逗号 / 句号 / 问号就截断），后面的「测试一下」不能给前面的「周末了」当截止语义 */
  const hasCue = (raw: string, end: number) => DEADLINE_CUE.test(raw + tailOf(end).split(/[，,。；;！!？?\n]/)[0]);
  const isPastEvent = (start: number, end: number) => {
    const head = src.slice(Math.max(0, start - 3), start);
    if (/已于\s*$/.test(head)) return true;
    return /^\s*(?:已经|已)?\s*(?:发布|发版|上线|更新|提测|发到|发了|上了|推了|发).{0,6}了/.test(tailOf(end));
  };

  /* 1. 显式年月日：27年1月10日 / 2027-01-10 / 2027/1/10 / 2027.1.10 */
  const reFull = /(?:(\d{4}|\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]|(\d{4})[-/.](\d{1,2})[-/.](\d{1,2}))/g;
  let m: RegExpExecArray | null;
  while ((m = reFull.exec(src))) {
    const y = m[1] ? (m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1])) : Number(m[4]);
    const mo = Number(m[2] || m[5]);
    const d = Number(m[3] || m[6]);
    const dt = makeDate(y, mo, d);
    const end = m.index + m[0].length;
    if (!dt) {
      blocked.push({ start: m.index, end });
      continue;
    }
    if (isPastEvent(m.index, end)) continue;
    cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt), score: 2 });
  }

  /* 2. 显式月日：1月10日 / 1月10号（没写年份：今年已过 → 明年） */
  const reMonthDay = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g;
  while ((m = reMonthDay.exec(src))) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    let y = base.getFullYear();
    let dt = makeDate(y, mo, d);
    const end = m.index + m[0].length;
    if (!dt) {
      blocked.push({ start: m.index, end });
      continue;
    }
    let rolled = false;
    if (dt < base) {
      y += 1;
      dt = makeDate(y, mo, d);
      rolled = true;
    }
    if (!dt) continue;
    if (isPastEvent(m.index, end)) continue;
    cands.push({
      start: m.index,
      end,
      date: ymd(dt),
      basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + (rolled ? '（今年已过，取明年）' : ''),
      score: 2
    });
  }

  /* 2b. 斜杠月日：12/31 前（必须带截止语义才算，避免把「1/2 的概率」当日期） */
  const reSlashMD = /(\d{1,2})\/(\d{1,2})(?!\d|\/\d)/g;
  while ((m = reSlashMD.exec(src))) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    const end = m.index + m[0].length;
    if (/^\s*[年]/.test(tailOf(end))) continue; // 后面还有 / 或年，交给完整日期
    const dt0 = makeDate(base.getFullYear(), mo, d);
    if (!dt0) continue;
    if (!hasCue(m[0], end)) continue;
    if (isPastEvent(m.index, end)) continue;
    let dt = dt0;
    let rolled = false;
    if (dt < base) {
      dt = makeDate(base.getFullYear() + 1, mo, d) as Date;
      rolled = true;
    }
    cands.push({
      start: m.index,
      end,
      date: ymd(dt),
      basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + (rolled ? '（今年已过，取明年）' : ''),
      score: 2
    });
  }

  /* 3. 只写了 N 号 / N 日 + 截止语义：25号前（取最近一个还没到的那个月的那天） */
  const reDayOnly = /(\d{1,2})\s*[号日](?=\s*(?:之前|以前|前|截止|要|必须|得|交付|上线|发布|发版|验完|测完|完成|到期))/g;
  while ((m = reDayOnly.exec(src))) {
    const end = m.index + m[0].length;
    if (isBlocked(m.index, end)) continue;
    const day = Number(m[1]);
    let dt: Date | null = null;
    let added = 0;
    for (let i = 0; i < 24 && !dt; i++) {
      // Date 自动处理跨年
      const probe = new Date(base.getFullYear(), base.getMonth() + i, day);
      if (probe.getDate() === day && probe >= base) {
        dt = startDay(probe);
        added = i;
      }
    }
    if (!dt) continue;
    if (isPastEvent(m.index, end)) continue;
    const shown = m[0].replace(/\s+/g, '') + (/^前/.test(tailOf(end)) ? '前' : '');
    cands.push({
      start: m.index,
      end,
      date: ymd(dt),
      basis: '原话「' + shown + '」→ ' + ymd(dt) + (added === 0 ? '（取本月）' : '（本月已过，取最近的下个月）'),
      score: 2
    });
  }

  /* 4. 具体星期几：周二 / 本周五 / 下周三 / 下下周一（上周的不管） */
  const reWeekday = /(上上|上|这|本|下下|下)?\s*(?:个)?\s*(?:周|星期|礼拜)([一二三四五六日天])/g;
  while ((m = reWeekday.exec(src))) {
    const qual = m[1] || '';
    if (qual === '上' || qual === '上上') continue;
    const idx = WD_IDX[m[2]];
    const end = m.index + m[0].length;
    if (qual) {
      const weeks = qual === '下' ? 1 : qual === '下下' ? 2 : 0;
      const dt = addDays(mondayOf(base), weeks * 7 + idx);
      if (isPastEvent(m.index, end)) continue;
      cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt), score: 2 });
    } else {
      if (!hasCue(m[0], end)) continue;
      const todayIdx = (base.getDay() + 6) % 7;
      const delta = (idx - todayIdx + 7) % 7;
      const dt = addDays(base, delta);
      if (isPastEvent(m.index, end)) continue;
      cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（最近的周' + m[2] + '）', score: 2 });
    }
  }

  /* 5. 周周期：下周 / 下下周 / 这周内 / 本周（取该周周日；「这周 / 本周」必须带截止语义） */
  const reWeek = /(下下|下|这|本)(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天末])/g;
  while ((m = reWeek.exec(src))) {
    const qual = m[1];
    const end = m.index + m[0].length;
    if ((qual === '这' || qual === '本') && !hasCue(m[0], end)) continue;
    if (isPastEvent(m.index, end)) continue;
    const weeks = qual === '下下' ? 2 : qual === '下' ? 1 : 0;
    const dt = addDays(mondayOf(base), weeks * 7 + 6);
    const explain = qual === '下' || qual === '下下' ? '取该周最后一天（周日）' : '取本周最后一天（周日）';
    cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（' + explain + '）', score: 2 });
  }

  /* 6. 周末：这周末 / 下周末 / 周末前（裸「周末了」不算截止） */
  const reWeekend = /(下下|下|这|本)?(?:个)?周末/g;
  while ((m = reWeekend.exec(src))) {
    const qual = m[1] || '';
    const end = m.index + m[0].length;
    if (!qual && !hasCue(m[0], end)) continue;
    if (isPastEvent(m.index, end)) continue;
    const weeks = qual === '下' ? 1 : qual === '下下' ? 2 : 0;
    const dt = addDays(mondayOf(base), weeks * 7 + 6);
    cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（取该周最后一天（周日））', score: 2 });
  }

  /* 7. 下个月 / 下下个月（取该月最后一天） */
  const reNextMonth = /(下下|下)(?:个)?月(?:底|末|内|之前|前|之内)?/g;
  while ((m = reNextMonth.exec(src))) {
    const end = m.index + m[0].length;
    if (isPastEvent(m.index, end)) continue;
    const offset = m[1] === '下下' ? 2 : 1;
    const dt = new Date(base.getFullYear(), base.getMonth() + offset + 1, 0);
    cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（下个月最后一天）', score: 2 });
  }

  /* 8. 6月底 / 6月末（没写年份：已过 → 明年） */
  const reMonthEnd = /(\d{1,2})\s*月\s*(?:底|末)/g;
  while ((m = reMonthEnd.exec(src))) {
    const mo = Number(m[1]);
    if (mo < 1 || mo > 12) continue;
    let y = base.getFullYear();
    let dt = new Date(y, mo, 0);
    let rolled = false;
    if (dt < base) {
      y += 1;
      dt = new Date(y, mo, 0);
      rolled = true;
    }
    const end = m.index + m[0].length;
    if (isPastEvent(m.index, end)) continue;
    cands.push({
      start: m.index,
      end,
      date: ymd(dt),
      basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（该月最后一天' + (rolled ? '，今年已过取明年' : '') + '）',
      score: 2
    });
  }

  /* 9. 这个月 / 本月 / 月底 / 月末（取当月最后一天） */
  const reThisMonth = /(?:这个月|本月|这月)(?:底|末|内|之前|前|之内)?|月底|月末|月内/g;
  while ((m = reThisMonth.exec(src))) {
    const end = m.index + m[0].length;
    if (isPastEvent(m.index, end)) continue;
    const dt = new Date(base.getFullYear(), base.getMonth() + 1, 0);
    cands.push({ start: m.index, end, date: ymd(dt), basis: '原话「' + m[0].replace(/\s+/g, '') + '」→ ' + ymd(dt) + '（当月最后一天）', score: 2 });
  }

  /* 10. 今天 / 明天 / 后天 / 大后天（紧跟「发版 / 上线…了」的过去事件跳过；
        光秃秃一个「今天」但后面不是截止语义的，不当日期——免得「今天天气不错」也被填上截止日） */
  const reRelDay = /大后天|后天|明天|明日|明早|今天|今日|今晚|今儿/g;
  const REL_OFF: Record<string, number> = { 大后天: 3, 后天: 2, 明天: 1, 明日: 1, 明早: 1, 今天: 0, 今日: 0, 今晚: 0, 今儿: 0 };
  while ((m = reRelDay.exec(src))) {
    const end = m.index + m[0].length;
    if (isPastEvent(m.index, end)) continue;
    const tail = tailOf(end);
    const bare = /^[，,。！!~～、\s]*(?:吧|哈|哦|啊|呀|嘛)?[，,。！!~～、\s]*(?:[，,。；;！!？?]|$)/.test(tail) || !tail.trim();
    // 相对日（今天 / 明天…）后面常跟「上午10点30分前」这种带时刻的截止表达：语义线索看完整分句，
    // 不能只看后 6 个字（v1.24.0 之前「明天10点30分前回归完」会认不出日期）
    const cue = hasCue(m[0], end) || DEADLINE_CUE.test(m[0] + src.slice(end).split(/[，,。；;！!？?\n]/)[0]);
    if (!bare && !cue) continue;
    const dt = addDays(base, REL_OFF[m[0]]);
    cands.push({
      start: m.index,
      end,
      date: ymd(dt),
      basis: '原话「' + m[0] + '」→ ' + ymd(dt),
      score: cue ? 2 : 1
    });
  }

  if (!cands.length) return null;

  // 先按位置去掉被更长表达覆盖的嵌套命中（如「27年1月10日」里的「1月10日」），
  // 再挑：带截止语义 / 明确限定词的优先，其次取更早的一天（宁早勿晚），再次取更靠前的。
  cands.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const kept: DateCand[] = [];
  for (const c of cands) {
    if (kept.every((k) => c.end <= k.start || c.start >= k.end)) kept.push(c);
  }
  if (!kept.length) return null;
  kept.sort((a, b) => b.score - a.score || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.start - b.start);
  const pick = kept[0];
  // 时刻只认「紧跟被选中日期、同一分句内」的表达（逗号 / 句号一隔就按默认时刻，宁可保守也不张冠李戴）
  const dayEnd = resolveDayEnd(opts && opts.dayEnd);
  const clocks = clocksFromText(src)
    .filter((c) => c.start >= pick.end && !/[，,。；;！!？?\n]/.test(src.slice(pick.end, c.start)))
    .sort((a, b) => b.score - a.score || a.start - b.start);
  let hm = dayEnd;
  let timeBasis = '原话没提时刻，按默认下班时间 ' + dayEnd;
  if (clocks.length) {
    const c = clocks[0];
    hm = c.hm === 'DAY_END' ? dayEnd : c.hm;
    timeBasis = '原话「' + c.word + '」→ ' + hm + (c.hm === 'DAY_END' ? '（按设置的下班时间）' : '');
  }
  return { date: pick.date, dueAt: pick.date + ' ' + hm, basis: pick.basis + ' · ' + timeBasis };
}

/* ------------------------------ 标题 / 字段提炼 ------------------------------ */

const SOFT_HEAD = /^(?:麻烦|帮忙|辛苦|抽空|有空|方便的时候|请(?!求)|帮我|你帮我|你|嗯+|对了|另外)[，,、\s]*/;

function stripSoft(s: string): string {
  let out = s.trim();
  for (let i = 0; i < 4; i++) {
    const next = out.replace(SOFT_HEAD, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function splitClauses(s: string): string[] {
  return s
    .split(/[，,。；;！!？?\n]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function trimTitle(s: string, max: number): string {
  let out = s.replace(/\s+/g, ' ').trim();
  out = out.replace(/^[，,。；;：:、\s]+/, '').replace(/[，,。；;：:、\s]+$/, '');
  if (out.length > max) out = out.slice(0, max - 1) + '…';
  return out;
}

const ENV_HEAD = /^(?:最新版的?|最新版本?的?|新版?的?|新版|新版本|这次的?|此次的?|刚才|刚刚|昨天|今天|明天|早上|上午|下午|晚上|测试环境|测试服|生产环境|线上环境|预发环境|已经|已|也|就|都|还|先)+/;

function cleanObject(s: string): string {
  let out = s.trim().replace(/[，,。；;：:、！!？?\s]+$/g, '').replace(/^[，,。；;：:、\s]+/g, '');
  if (!out) return '';
  out = stripSoft(out).replace(ENV_HEAD, '').replace(/^(?:的|了)+/, '');
  if (/^(?:的|了|了|啊|呀|吧|呢|吗)$/.test(out)) return '';
  return out.trim();
}

function envTag(raw: string): string {
  if (/生产环境|生产服|线上环境|正式环境|线上服|已上线|发生产/.test(raw)) return '生产环境';
  if (/预发环境|预发服/.test(raw)) return '预发环境';
  if (/测试环境/.test(raw)) return '测试环境';
  if (/测试服|体验服/.test(raw)) return '测试服';
  return '';
}

function cleanFeature(s: string): string {
  return s
    .replace(/^[了的地得\s]+/, '')
    .replace(/[，,。；;：:、！!？?\s]+$/g, '')
    .replace(/的/g, '')
    .trim();
}

function cleanStatusSuffix(s: string): string {
  let out = s.trim();
  // 截到状态问句之前：「退款流程是否正常」→「退款流程」
  out = out.replace(
    /(?:正不正常|是否正常|是否没问题|有没有问题|有无问题|是否可用|是否能用|是否好使|是否生效|是否成功|是否通过|是否ok|是否OK|是否|有没有|吗|吧|呢|哈|哦|啊|呀|啦|嘛|就行|就好了|即可).*$/i,
    ''
  );
  out = cleanObject(out);
  return out;
}

/** 提炼标题：返回标题（带「验证」前缀与环境括注）和一句依据说明 */
function extractTitle(raw: string): { title: string; basis: string } {
  const env = envTag(raw);
  const suffix = env ? '（' + env + '）' : '';
  const clauses = splitClauses(raw);
  const first = stripSoft(clauses[0] || raw);

  const finish = (core: string, basis: string): { title: string; basis: string } => {
    let obj = core.trim().replace(/^[，,。；;：:、\s]+/, '').replace(/[，,。；;：:、\s]+$/, '');
    obj = obj.replace(/和/g, '与');
    // 需求口语里的「要加导出 / 要新增…」收成「新增导出」，免得标题里出现「要加」
    obj = obj.replace(/要(?:加|增加|新增)/g, '新增');
    return { title: trimTitle('验证' + obj, 52) + suffix, basis };
  };

  /* A. 需求句：「需求：购物车券叠加…」或首句以「…需求」收尾 */
  const reqColon = raw.match(/需求\s*[:：]\s*([^，,。；;！!？?\n]+)/);
  if (reqColon) {
    const obj = cleanObject(reqColon[1]);
    if (obj) return finish(obj, '按「需求：…」提炼');
  }
  const firstRaw = stripSoft(clauses[0] || '');
  if (clauses[0] && /需求$/.test(firstRaw)) {
    const req = firstRaw.replace(/(?:的)?需求$/, '').trim();
    if (req && req.length <= 24 && !/(?:验证|测试|测一下|确认|检查|是否|看看)/.test(req)) {
      return finish(req, '按「…需求」句式提炼');
    }
  }

  /* B. 多试几个…正不正常：多试几个账号类型，子账号，合伙人，…，跳转登录后功能正不正常 */
  const multi = raw.match(/多(?:试|测|换|用)(?:几|一)?个([^，,。；;！!？?\n]+)/);
  if (multi) {
    const target = cleanObject(multi[1]);
    const statusClause = clauses.find((c) => /(?:正不正常|是否正常|是否没问题|有没有问题|有没有问题|是否可用|是否能用|是否好使|是否生效|是否成功)/.test(c));
    if (target && statusClause) {
      const sm = statusClause.match(/^(.+?)(?:正不正常|是否正常|是否没问题|有没有问题|是否可用|是否能用|是否好使|是否生效|是否成功)/);
      const fn = sm ? cleanObject(sm[1]) : '';
      if (fn) {
        const ci = clauses.indexOf(statusClause);
        const multiClauseIdx = clauses.findIndex((c) => c.indexOf('多' + multi[0].slice(1)) >= 0 || /多(?:试|测|换|用)(?:几|一)?个/.test(c));
        const extras: string[] = [];
        for (let i = Math.max(1, multiClauseIdx + 1); i < ci; i++) {
          const c = cleanObject(clauses[i]);
          if (!c || c.length > 16) continue;
          for (const part of c.split(/[和与及、\/]/)) {
            const p = cleanObject(part);
            if (p && p.length <= 12) extras.push(p);
          }
        }
        const head = trimTitle('验证多' + target + fn, extras.length ? 44 : 52);
        return {
          title: head + (extras.length ? '（' + extras.join(' / ') + '）' : '') + suffix,
          basis: '按「多试几个…正不正常」句式提炼'
        };
      }
    }
  }

  /* C. 新增了 / 增加了 X：最新版的老默吃鱼增加了版本号的管理，…手动更新… */
  const addCue = /(?:增加了?|新增了?|新加了?|添加了|多了|推出了?|改了|调整了|优化了)/.exec(raw);
  if (addCue) {
    const clause = clauses.find((c) => c.indexOf(addCue[0]) >= 0) || raw;
    const at = clause.indexOf(addCue[0]);
    let subject = clause.slice(0, at).trim().replace(/(?:最新版|最新版本|新版|新版本|最新)的?/g, '').replace(/的$/, '').trim();
    const feature = cleanFeature(clause.slice(at + addCue[0].length));
    if (feature) {
      let core = subject + feature;
      if (/手动更新/.test(raw) && !/手动更新/.test(core)) core += '与手动更新';
      return finish(core, '按「新增了…」句式提炼');
    }
  }

  /* D. 显式验证句式：测一下 X / 验证 X 是否正常 / 回归一下 X（要先于「已发环境」判，不然「测试服已更新，测一下 X」会被环境句抢走对象） */
  const EXPLICIT = /(?:测一下|测一测|测下|测一遍|测试一下|测试一遍|测试下|验证一下|验证一遍|验证下|验一下|验下|回归测试|回归一下|回归一遍|回归下|跑一下)/;
  // 长词必须排在单字前面：「测」在前会把「测试boss」切成 测 + 试boss（v1.24.0 修的「验证试boss」）
  const BARE_HEAD = /^(?:测试|验证|回归|试一试|试一下|试下|测|验)(.+)$/;
  const MODAL_ONLY = /^(?:可以|可|能|能否|方便|现在|马上|赶紧|尽快|随时|帮忙|帮|来|去|需要|要|得|必须|请|也|都|还|再|先|就|有空|抽空|有时间|它|这个|那个|这|那|吗|吧|呢|啊|呀|哦|了)+$/;
  /* E 用的「已发环境 / 已发布」线索，提前声明：D 里判断下一分句是不是状态通知时也要用 */
  const PUB_CUE = /(?:(?:已经|已|刚刚?|刚)\s*(?:发布|发版|发到|发至|发了|发|上线|更新|部署|提测|推送)|(?:发布|发版|发到|发至|上线|部署|提测|更新到|更新了|推送)了|(?:发|发布|上线|更新)到(?:测试|生产|预发|线上|正式)?(?:服|环境))/;
  /**
   * 动词单独成句、对象落在下一分句时（「再验证下，测试boss，禁用和删除用户，不能登录」的「测试boss」），
   * 取紧跟的分句当对象；字段行 / 链接 / 状态通知 / 另一句派活 / 纯客套 / 时间句都不取，免得张冠李戴。
   */
  const objectFromNextClause = (nextRaw: string): string => {
    const nc = stripSoft(nextRaw || '');
    if (!nc) return '';
    if (/^(?:项目|需求方|对接方|对接人|参考文档|参考链接|链接|所属项目|截止日期|备注|说明)\s*[:：]/.test(nc)) return '';
    if (/https?:\/\//i.test(nc)) return '';
    if (PUB_CUE.test(nc)) return '';
    if (EXPLICIT.test(nc)) return '';
    if (/^(?:谢谢|感谢|辛苦|麻烦|好的|收到|明白|ok|嗯|行|可以|有空|抽空|不急|尽快|马上)/i.test(nc)) return '';
    if (/(?:今天|明天|后天|今早|今晚|明早|下周|本周|这周|上周|月底|下个月|\d+\s*月\s*\d+\s*[日号]|\d+\s*号)/.test(nc)) return '';
    const o = cleanStatusSuffix(nc);
    return o && o.length <= 24 ? o : '';
  };
  const stripModal = (s: string): string => {
    let out = stripSoft(s.trim()).replace(/[，,、\s]+$/, '');
    for (let i = 0; i < 4; i++) {
      const next = out
        .replace(/^(?:也|都|还|再|先|就|有空|抽空|有空的|有时间的)+/, '')
        .replace(/(?:也|都|还|再|先|就|需要|要|得|必须|请|帮我|帮忙|帮|有空|抽空|的)+$/, '');
      if (next === out) break;
      out = next;
    }
    return out.trim();
  };
  for (let idx = 0; idx < clauses.length; idx++) {
    const c0 = clauses[idx];
    const c = stripSoft(c0);
    let obj = '';
    let verbStart = -1;
    let verbEnd = -1;
    const em = EXPLICIT.exec(c);
    if (em) {
      // 「测一下 X」：对象在动词后面
      verbStart = em.index;
      verbEnd = em.index + em[0].length;
      obj = cleanStatusSuffix(c.slice(verbEnd));
      if (!obj) {
        // 「X 要测一下 / X 需要验证一下」：对象在动词前面，去掉句尾情态词，纯情态词不算对象
        const prefix = stripModal(c.slice(0, verbStart));
        if (prefix && !MODAL_ONLY.test(prefix)) obj = cleanObject(prefix);
      }
    } else {
      // 「测试服已更新 / 测试环境已发版」是状态通知，不是「测试 + 对象」，裸动词不碰它（v1.24.0）
      if (!PUB_CUE.test(c)) {
        const bm = BARE_HEAD.exec(c);
        if (bm) {
          verbStart = 0;
          verbEnd = bm[0].length - bm[1].length;
          obj = cleanStatusSuffix(bm[1]);
        }
      }
    }
    if (!obj && verbEnd >= 0) {
      // 这句只有动词（前面只剩情态词、后面只剩标点 / 语气词）→ 对象在下一分句
      const pureVerb = !stripModal(c.slice(0, verbStart)) && /^[\s，,。；;：:、吧啊哈哦啦嘛呗]*$/.test(c.slice(verbEnd));
      if (pureVerb && clauses[idx + 1]) obj = objectFromNextClause(clauses[idx + 1]);
    }
    if (!obj) continue;
    return finish(obj, '按「测一下…」句式提炼');
  }

  /* E. 已发环境 / 已发布：发到测试环境了 / 已经发生产环境了 / 小程序发布了 */
  const ci = clauses.findIndex((c) => PUB_CUE.test(c));
  if (ci >= 0) {
    const clause = clauses[ci];
    const pm = PUB_CUE.exec(clause);
    const before = pm ? cleanObject(clause.slice(0, pm.index)) : '';
    let object = before;
    if (!object && ci > 0) {
      const head = cleanObject(clauses[0]);
      // 第一句只是光杆动词（「测一下，测试服已更新」）不算对象
      if (head && !/^(?:测|测试|验|验证|回归)(?:一下|一测|一遍|下)?$/.test(head)) object = head;
    }
    if (object) return finish(object, '按「已发环境 / 已发布」句式提炼');
  }

  /* F. 认不出固定句式：取第一句原话（可改） */
  const fb = trimTitle(first, 40);
  return { title: fb || trimTitle(raw, 40) || '未命名待办', basis: '没认出固定句式，先取原话第一句（可改）' };
}

function priorityOf(raw: string): { priority: string; basis: string } {
  const high = raw.match(/周末了|周末之前|周末前|被打爆|打爆|很急|着急|急用|加急|十万火急|马上|立刻|今天必须|务必|赶紧|尽快/);
  if (high) return { priority: '高', basis: '原话「' + high[0] + '」→ 高' };
  const prod = raw.match(/生产环境|线上环境|正式环境|已上线|已发生产|发生产环境|生产服/);
  if (prod) return { priority: '高', basis: '原话提到「' + prod[0] + '」→ 高（线上优先）' };
  const low = raw.match(/有空|抽空|不急|不着急|方便的时候|有时间/);
  if (low) return { priority: '低', basis: '原话「' + low[0] + '」→ 低' };
  return { priority: '中', basis: '原话没提急不急，先按「中」' };
}

/**
 * 从原话里取出全部 http(s) 链接：按出现顺序、去重、去句末标点；识别不了的后缀不硬猜。
 * 多条链接在「参考链接」里一条一行（换行分隔）——看板查看时分列展示、逐条可点。
 */
export function linksFromText(raw: string): string[] {
  const out: string[] = [];
  const re = new RegExp(URL_TOKEN, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(raw || '')))) {
    const url = m[0].replace(/[.,;:!?]+$/g, '');
    if (url && out.indexOf(url) < 0) out.push(url);
  }
  return out;
}

function toDraft(raw: string, index: number, today: Date, opts?: IntakeOptions): IntakeDraft {
  const body = raw.replace(/^【[^】]{1,20}】\s*/, '');
  const t = extractTitle(body);
  const p = priorityOf(raw);
  const kind = /需求(?!方)/.test(raw) ? '需求' : '测试任务';
  const due = dateFromText(body, today, opts);
  const links = linksFromText(raw);

  let project = '';
  const br = raw.match(/^【([^】]{1,20})】\s*/);
  if (br) project = br[1].trim();
  const pj = raw.match(/(?:所属项目|项目|业务线)\s*[:：]\s*([^\s，,。；;！!？?]{1,20})/);
  if (pj) project = pj[1].trim();

  let requester = '';
  const rq = raw.match(/(?:需求方|对接人|联系人)\s*[:：]\s*([^\s，,。；;！!？?]{1,20})/);
  if (rq) requester = rq[1].trim();

  const data: IntakeTodoData = {
    title: t.title,
    kind,
    status: '待办',
    priority: p.priority,
    dueAt: due ? due.dueAt : '',
    project,
    requester,
    link: links.join('\n'),
    note: raw
  };
  const basis: IntakeBasis = {
    title: t.basis,
    kind: kind === '需求' ? '原话出现「需求」，归为需求' : '提测 / 验证通知，默认测试任务',
    priority: p.basis,
    dueAt: due ? due.basis : '原话没提日期，先留空',
    note: '原话原样放进说明，可自行补充'
  };
  if (links.length === 1) basis.link = '原话里的链接，已放到参考链接';
  else if (links.length > 1) basis.link = '原话里的 ' + links.length + ' 条链接，已按出现顺序去重放进参考链接（每行一条）';
  return { id: 'draft-' + (index + 1), raw, data, basis };
}

/**
 * 主入口：粘贴文本 → 草稿列表（一条消息一张草稿）。
 * today 缺省 = 识别当天；单测传固定日期以覆盖跨年 / 跨月 / 周日边界。
 * opts.dayEnd = 设置里的「下班时间」（默认 18:00），只影响「没提时刻」与「下班前」的补齐。
 */
export function parseChatText(text: string, today?: Date, opts?: IntakeOptions): IntakeDraft[] {
  const anchor = today instanceof Date && !isNaN(today.getTime()) ? today : new Date();
  return splitMessages(text).map((m, i) => toDraft(m, i, anchor, opts));
}
