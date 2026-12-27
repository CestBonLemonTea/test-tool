'use strict';
/**
 * 接口记录「发一次」+ 契约结构 diff + 记入执行账本（v1.16.0，批 A）套件。
 *
 * 覆盖四层：
 *   1. shared/schemaDiff.js 纯函数（type-changed / removed / added / 数组元素 / 空数组不误报 /
 *      混合类型 mixed 规则 / 行号与 pretty 文本逐行对得上 / 无变化 / 非法输入 / parseJsonText 容错）
 *   2. electron/api-send.js：起本地 http server（127.0.0.1 随机端口）真打：
 *      200+JSON、非 2xx、POST body 原样收到、自动 Content-Type、host/content-length 接管、
 *      超时（server 不回 / 回了一半卡住）、网络错误端口、1MB 截断（含多字节边界）、二进制不乱码
 *   3. electron/ipc/ipc-api-send.js：register(deps) → handle('api:send') 接线 + 参数闸门
 *   4. 源码级断言：RecordDetail 的「发一次」按钮 / 回填调 onRecordUpdated / steps 只读表 /
 *      ApiSendPanel 引用与位置 / 面板不自己发请求 / 样式已并入 styles.css / 不落盘不打日志
 *
 * 纯 unit 档：只起本地回环 server，不碰 electron、不碰用户数据、不写任何文件。
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const { diffJsonStructure, parseJsonText, buildLineIndex, prettyJson } = require(path.join(ROOT, 'shared', 'schemaDiff.js'));
const apiSend = require(path.join(ROOT, 'electron', 'api-send.js'));
const { sendRequest, normalizeMethod, normalizeTimeout, normalizeHeaders, isTextualContentType, MAX_BODY_BYTES, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } = apiSend;

const results = [];
let currentSection = '';
function section(title) {
  currentSection = title;
  results.push({ section: title });
}
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra: cond ? '' : typeof extra === 'string' ? extra : JSON.stringify(extra) });
}

/* ============================================================
 * 1. schemaDiff 纯函数
 * ============================================================ */
section('1. schemaDiff：类型变化 / 删除 / 新增 / 行号');

const OLD = {
  data: {
    orderNo: 'SO1',
    amount: 99,
    tags: ['a'],
    items: [{ skuId: 1, qty: 1, note: 'x' }]
  }
};
const NEW = {
  data: {
    orderNo: 'SO2',
    amount: '99.90',
    tags: [],
    items: [{ skuId: 2, qty: 2, extra: { level: 1 } }]
  },
  msg: 'ok'
};
const prettyNew = JSON.stringify(NEW, null, 2);
const newLines = prettyNew.split('\n');
const lineOf = (needle) => newLines.findIndex((l) => l.includes(needle)) + 1;

{
  const r = diffJsonStructure(OLD, NEW);
  check('可比较：ok=true', r.ok === true, r);
  check('顶层带 changes/breaking/added 三个字段', Array.isArray(r.changes) && typeof r.breaking === 'number' && typeof r.added === 'number', r);
  const byPath = {};
  for (const c of r.changes) byPath[c.path] = c;

  // data.amount：number → string（破坏性）
  const amt = byPath['data.amount'];
  check('type-changed：data.amount 存在', !!amt, Object.keys(byPath));
  check(
    'type-changed：number → string，breaking=true',
    amt && amt.kind === 'type-changed' && amt.from === 'number' && amt.to === 'string' && amt.breaking === true,
    amt
  );
  check(
    'type-changed 行号 = pretty 文本里 "amount": "99.90" 所在行',
    amt && amt.line === lineOf('"amount": "99.90"') && newLines[amt.line - 1].includes('"amount": "99.90"'),
    amt && { line: amt.line, expect: lineOf('"amount": "99.90"'), got: newLines[amt.line - 1] }
  );

  // data.items[].note：removed（breaking=true，行号 null）
  const note = byPath['data.items[].note'];
  check(
    'removed：数组元素的字段路径写成 data.items[].note',
    note && note.kind === 'removed' && note.from === 'string' && note.breaking === true,
    note
  );
  check('removed：已删除字段 line=null（新响应里没有这一行）', note && note.line === null, note);
  check('removed：不带 to 字段（不硬编 undefined）', note && !('to' in note), note);

  // data.items[].extra：新增对象字段（非破坏，整棵新子树算一条）
  const extra = byPath['data.items[].extra'];
  check(
    'added：data.items[].extra 新增 object，breaking=false',
    extra && extra.kind === 'added' && extra.to === 'object' && extra.breaking === false,
    extra
  );
  check(
    'added 行号 = pretty 文本里 "extra": { 所在行',
    extra && extra.line === lineOf('"extra": {') && newLines[extra.line - 1].includes('"extra": {'),
    extra && { line: extra.line, expect: lineOf('"extra": {') }
  );

  // 根对象新增 msg
  const msg = byPath['msg'];
  check('added：根对象新增 msg（string）', msg && msg.kind === 'added' && msg.to === 'string' && msg.breaking === false, msg);
  check('added 行号 = pretty 文本里 "msg": "ok" 所在行', msg && msg.line === lineOf('"msg": "ok"'), msg && { line: msg.line, expect: lineOf('"msg": "ok"') });

  // 不变的不报：orderNo / skuId / qty / tags 都没变化；data.tags 新响应是空数组，不能报任何删除
  check('值变了但类型没变（orderNo / skuId / qty）不报变化', !byPath['data.orderNo'] && !byPath['data.items[].skuId'] && !byPath['data.items[].qty'], Object.keys(byPath));
  check('新响应里是空数组的 tags：不报任何删除/变化', !Object.keys(byPath).some((p) => p.indexOf('tags') === 0), Object.keys(byPath));
  check('变化总条数 = 4（amount / note / extra / msg）', r.changes.length === 4, r.changes.map((c) => c.path));
  check('汇总：breaking=2（amount + note），added=2（extra + msg）', r.breaking === 2 && r.added === 2, { breaking: r.breaking, added: r.added });

  // 每条 change 的形状固定
  const shapeOk = r.changes.every(
    (c) =>
      typeof c.path === 'string' &&
      ['removed', 'added', 'type-changed'].indexOf(c.kind) >= 0 &&
      typeof c.breaking === 'boolean' &&
      (c.line === null || (Number.isInteger(c.line) && c.line >= 1))
  );
  check('每条 change 形状：path/kind/breaking/line 合法', shapeOk, r.changes);
}

section('2. schemaDiff：数组元素并集 / 空数组 / 混合类型');

{
  // 数组元素多字段：不同元素各带各的字段，按并集比；新增字段取「新响应里第一次出现」的行
  const oldA = { items: [{ skuId: 1, a: 1 }, { skuId: 2, b: 2 }] };
  const newA = { items: [{ skuId: 3, a: 1 }, { skuId: 4, b: 2, c: 3 }] };
  const ra = diffJsonStructure(oldA, newA);
  check('异构对象数组：只报新增 items[].c', ra.ok && ra.changes.length === 1 && ra.changes[0].path === 'items[].c' && ra.changes[0].kind === 'added' && ra.changes[0].to === 'number', ra);
  const la = JSON.stringify(newA, null, 2).split('\n');
  check('元素并集新增字段的行号 = 它第一次出现的行（第二个元素里）', ra.ok && ra.changes[0].line === la.findIndex((l) => l.includes('"c": 3')) + 1, ra.ok ? ra.changes[0] : ra);

  // 旧数组里有、新数组并集里没有 → removed
  const rb = diffJsonStructure({ items: [{ a: 1, old: true }] }, { items: [{ a: 2 }] });
  check('元素并集删除字段：items[].old removed，from boolean，line null', rb.ok && rb.changes.length === 1 && rb.changes[0].path === 'items[].old' && rb.changes[0].kind === 'removed' && rb.changes[0].from === 'boolean' && rb.changes[0].line === null, rb);

  // 空数组不推子结构：旧样本有 skuId，新响应是 [] → 不能误报删除
  const rc = diffJsonStructure({ items: [{ skuId: 1, name: 'a' }] }, { items: [] });
  check('空数组不误报：旧 items[].skuId 不会因新响应 items=[] 被报成删除', rc.ok && rc.changes.length === 0 && rc.breaking === 0 && rc.added === 0, rc);

  // 旧数组是空、新数组有元素：旧侧没有样本，新形状只算新增（非破坏）
  const rd = diffJsonStructure({ items: [] }, { items: [{ skuId: 1 }, { skuId: 2, name: 'x' }] });
  check('旧空数组 → 新对象数组：新字段报 added（不报破坏）', rd.ok && rd.breaking === 0 && rd.added === 2 && rd.changes.length === 2, rd);
  const ld = JSON.stringify({ items: [{ skuId: 1 }, { skuId: 2, name: 'x' }] }, null, 2).split('\n');
  const skuChange = rd.ok ? rd.changes.find((c) => c.path === 'items[].skuId') : null;
  const nameChange = rd.ok ? rd.changes.find((c) => c.path === 'items[].name') : null;
  check('旧空数组新增：items[].skuId line 指向第一个元素的 skuId 行', skuChange && skuChange.line === ld.findIndex((l) => l.includes('"skuId": 1')) + 1, skuChange);
  check('旧空数组新增：items[].name line 指向第二个元素里的 name 行', nameChange && nameChange.line === ld.findIndex((l) => l.includes('"name": "x"')) + 1, nameChange);

  // 空数组 vs 空数组 / 旧有值新空标量数组 → 都没变化
  check('两边都是空数组：无变化', JSON.stringify(diffJsonStructure({ a: [] }, { a: [] })) === JSON.stringify({ ok: true, changes: [], breaking: 0, added: 0 }), diffJsonStructure({ a: [] }, { a: [] }));
  const rEmptyScalar = diffJsonStructure({ tags: ['a', 'b'] }, { tags: [] });
  check('旧标量数组 → 新空数组：不比子结构，无变化', rEmptyScalar.ok && rEmptyScalar.changes.length === 0, rEmptyScalar);

  // 多类型数组：只比类型集合；集合不同 → type-changed，用 mixed(...) 标签
  const rm = diffJsonStructure({ v: [1, 2] }, { v: [1, 'x'] });
  check('数组元素类型变化：v[] number → mixed(number|string)，breaking=true', rm.ok && rm.changes.length === 1 && rm.changes[0].path === 'v[]' && rm.changes[0].kind === 'type-changed' && rm.changes[0].from === 'number' && rm.changes[0].to === 'mixed(number|string)' && rm.changes[0].breaking === true, rm);
  check('数组元素类型变化行号 = 新数组第一个元素所在行', rm.ok && rm.changes[0].line === 3, rm.ok ? rm.changes[0] : rm);
  const rmSame = diffJsonStructure({ v: [1, null, 'a'] }, { v: ['a', null, 1] });
  check('mixed 数组类型集合相同（顺序不同）→ 无变化', rmSame.ok && rmSame.changes.length === 0, rmSame);
  const rm2 = diffJsonStructure({ v: [{ a: 1 }] }, { v: [{ a: 1 }, 'x'] });
  check('对象数组混入标量：object → mixed(object|string)', rm2.ok && rm2.changes.length === 1 && rm2.changes[0].path === 'v[]' && rm2.changes[0].from === 'object' && rm2.changes[0].to === 'mixed(object|string)', rm2);
  const rm3 = diffJsonStructure({ v: [1] }, { v: [{ a: 1 }, 'x'] });
  check('纯 number → 混合(object|string) 也是一条 type-changed', rm3.ok && rm3.changes.length === 1 && rm3.changes[0].from === 'number' && rm3.changes[0].to === 'mixed(object|string)', rm3);

  // 数组套数组：逐层展开，路径继续加 []
  const rn = diffJsonStructure({ m: [[1]] }, { m: [[1, 'a']] });
  check('数组套数组：路径 m[][]，number → mixed(number|string)', rn.ok && rn.changes.length === 1 && rn.changes[0].path === 'm[][]' && rn.changes[0].kind === 'type-changed' && rn.changes[0].from === 'number' && rn.changes[0].to === 'mixed(number|string)', rn);

  // 标量元素类型变化：number → string
  const rs = diffJsonStructure({ tags: [1, 2] }, { tags: [1, 'a'] });
  check('标量数组元素类型变化：tags[] number → mixed(number|string)', rs.ok && rs.changes.length === 1 && rs.changes[0].path === 'tags[]' && rs.changes[0].to === 'mixed(number|string)', rs);
  const rs2 = diffJsonStructure({ tags: [1, 2] }, { tags: ['a', 'b'] });
  check('标量数组整体换类型：tags[] number → string', rs2.ok && rs2.changes.length === 1 && rs2.changes[0].from === 'number' && rs2.changes[0].to === 'string', rs2);
}

section('3. schemaDiff：无变化 / 根类型 / 非法输入 / 行号索引');

{
  const same = diffJsonStructure({ a: 1, b: { c: 'x', d: [1, 2] } }, { a: 2, b: { c: 'y', d: [3, 4, 5] } });
  check('结构相同、值不同 → 无变化（不比具体值）', same.ok && same.changes.length === 0 && same.breaking === 0 && same.added === 0, same);

  const rootChange = diffJsonStructure({ a: 1 }, [1, 2]);
  check('根类型变化：path=$，object → array，line=1，breaking=true', rootChange.ok && rootChange.changes.length === 1 && rootChange.changes[0].path === '$' && rootChange.changes[0].kind === 'type-changed' && rootChange.changes[0].from === 'object' && rootChange.changes[0].to === 'array' && rootChange.changes[0].line === 1 && rootChange.changes[0].breaking === true, rootChange);
  const rootArr = diffJsonStructure([1], [{ a: 1 }]);
  check('顶层数组元素类型变化：path=[]，line=2（pretty 第一行是 [）', rootArr.ok && rootArr.changes.length === 1 && rootArr.changes[0].path === '[]' && rootArr.changes[0].from === 'number' && rootArr.changes[0].to === 'object' && rootArr.changes[0].line === 2, rootArr);
  const topArrOk = diffJsonStructure([{ x: 1 }], [{ x: 2, y: 'z' }]);
  check('顶层数组对象元素新增字段：path=[].y，line 指向 y 所在行', topArrOk.ok && topArrOk.changes.length === 1 && topArrOk.changes[0].path === '[].y' && topArrOk.changes[0].kind === 'added' && topArrOk.changes[0].line === 4, topArrOk);

  const bads = [
    ['旧值为 null', null, {}],
    ['旧值为 undefined', undefined, {}],
    ['旧值是字符串', 'abc', {}],
    ['旧值是数字', 123, {}],
    ['新值为 null', {}, null],
    ['新值为 undefined', {}, undefined],
    ['新值是字符串', {}, 'abc'],
    ['新值是数字', {}, 123],
    ['新值是布尔', {}, true]
  ];
  for (const [label, o, n] of bads) {
    const r = diffJsonStructure(o, n);
    check('不可比较：' + label + ' → ok=false 且带 reason', r.ok === false && typeof r.reason === 'string' && r.reason.length > 0, r);
  }
  check('两个空对象 → 可比较、无变化', JSON.stringify(diffJsonStructure({}, {})) === JSON.stringify({ ok: true, changes: [], breaking: 0, added: 0 }));

  // parseJsonText 容错
  check('parseJsonText：空串 → ok=false', parseJsonText('').ok === false, parseJsonText(''));
  check('parseJsonText：全空白 → ok=false', parseJsonText('   \n\t ').ok === false, parseJsonText('   '));
  check('parseJsonText：null / undefined → ok=false', parseJsonText(null).ok === false && parseJsonText(undefined).ok === false);
  check('parseJsonText：非字符串 → ok=false', parseJsonText(42).ok === false && parseJsonText({}).ok === false);
  check('parseJsonText：非法 JSON → ok=false 且带 reason', parseJsonText('{bad').ok === false && typeof parseJsonText('{bad').reason === 'string', parseJsonText('{bad'));
  check('parseJsonText：合法对象 → ok=true 且拿到值', parseJsonText('{"a":1}').ok === true && parseJsonText('{"a":1}').value.a === 1);
  check('parseJsonText：数组 / 标量 JSON 都算合法', parseJsonText('[1,2]').ok === true && parseJsonText('"x"').ok === true && parseJsonText('123').ok === true);
  check('parseJsonText：带 BOM 的 JSON 也能解', parseJsonText('\uFEFF{"a":2}').ok === true && parseJsonText('\uFEFF{"a":2}').value.a === 2);

  // 行号索引：随便拿一份多层混合结构的 pretty 文本，拿索引逐节点核对「字段在哪一行」
  const sample = {
    code: 0,
    data: {
      list: [{ id: 1, tags: ['a', 'b'] }, { id: 2, nested: { ok: true, empty: {}, arr: [] } }],
      emptyObj: {},
      emptyArr: [],
      flag: null
    }
  };
  const { pretty, index } = buildLineIndex(sample);
  check('buildLineIndex：pretty 与 JSON.stringify(v,null,2) 逐字节一致', pretty === JSON.stringify(sample, null, 2));
  const sLines = pretty.split('\n');
  let lineOk = true;
  let lineChecked = 0;
  (function verifyNode(val, node, keyLabel) {
    if (!node || node.line < 1 || node.line > sLines.length) {
      lineOk = false;
      return;
    }
    if (keyLabel !== null) {
      const text = sLines[node.line - 1];
      const want = '"' + keyLabel + '":';
      if (text.indexOf(want) < 0) {
        lineOk = false;
      }
      lineChecked += 1;
    }
    if (Array.isArray(val)) {
      if (val.length && (!node.elems || node.elems.length !== val.length)) {
        lineOk = false;
        return;
      }
      val.forEach((el, i) => verifyNode(el, node.elems && node.elems[i], null));
    } else if (val && typeof val === 'object') {
      for (const k of Object.keys(val)) verifyNode(val[k], node.keys && node.keys[k], k);
    }
  })(sample, index, null);
  check('buildLineIndex：每个对象字段的行号都指向 pretty 文本里含 "key": 的那一行（核对 ' + lineChecked + ' 个字段）', lineOk && lineChecked > 0, { lineOk, lineChecked });
  check('prettyJson 与 JSON.stringify(v,null,2) 同一口径', prettyJson(sample) === JSON.stringify(sample, null, 2));
  check('行号从 1 起（根节点 line=1）', index.line === 1, index.line);
}

/* ============================================================
 * 4. electron/api-send.js：本地 server 真打
 * ============================================================ */
section('4. api-send 纯参数校验');

check('normalizeMethod：空 → GET', normalizeMethod('').method === 'GET' && normalizeMethod(undefined).method === 'GET', normalizeMethod(''));
check('normalizeMethod：大小写不敏感，统一大写', normalizeMethod('post').ok === true && normalizeMethod('post').method === 'POST' && normalizeMethod(' Delete ').method === 'DELETE', normalizeMethod('post'));
check('normalizeMethod：TRACE / TRACK / 自定义 不在白名单 → BAD_METHOD', ['TRACE', 'TRACK', 'CONNECT', 'FOO'].every((m) => normalizeMethod(m).ok === false && normalizeMethod(m).code === 'BAD_METHOD'), normalizeMethod('TRACE'));
check('normalizeTimeout：缺省 / 非法 / ≤0 → 10000', normalizeTimeout(undefined) === DEFAULT_TIMEOUT_MS && normalizeTimeout(null) === 10000 && normalizeTimeout('') === 10000 && normalizeTimeout(0) === 10000 && normalizeTimeout(-5) === 10000 && normalizeTimeout('abc') === 10000, [normalizeTimeout(undefined), normalizeTimeout(0), normalizeTimeout('abc')]);
check('normalizeTimeout：正常值取整', normalizeTimeout(250) === 250 && normalizeTimeout('1500') === 1500 && normalizeTimeout(123.9) === 123, [normalizeTimeout(250), normalizeTimeout('1500')]);
check('normalizeTimeout：超过上限按 30000 算', normalizeTimeout(30001) === MAX_TIMEOUT_MS && normalizeTimeout(999999) === 30000 && MAX_TIMEOUT_MS === 30000, normalizeTimeout(999999));
check('isTextualContentType：json / text / xml / js 算文本', isTextualContentType('application/json; charset=utf-8') && isTextualContentType('text/html') && isTextualContentType('application/problem+json') && isTextualContentType('application/xml') && isTextualContentType('application/javascript') && isTextualContentType('') === true);
check('isTextualContentType：image/png / octet-stream / pdf 算二进制', !isTextualContentType('image/png') && !isTextualContentType('application/octet-stream') && !isTextualContentType('application/pdf') && !isTextualContentType('audio/mpeg'));
{
  const h = normalizeHeaders('X-Token: abc\nHost: evil\nContent-Length: 1\nX-Dup: 1\nx-dup: 2\n\nbad-line\nX-Colon: a:b:c');
  check('normalizeHeaders：文本形态解析 + 跳过 Host/Content-Length/坏行', h['X-Token'] === 'abc' && h['X-Dup'] === undefined && h['x-dup'] === '2' && h['X-Colon'] === 'a:b:c' && h.Host === undefined, h);
  check('normalizeHeaders：对象形态也只留合法头', normalizeHeaders({ 'X-A': '1', 'Bad Name': 'x', 'X-B': 'line1\r\nline2', 'X-C': 'ok' })['X-C'] === 'ok' && normalizeHeaders({ 'X-A': '1', 'Bad Name': 'x', 'X-B': 'line1\r\nline2' })['X-A'] === '1', normalizeHeaders({ 'X-A': '1', 'Bad Name': 'x', 'X-B': 'line1\r\nline2', 'X-C': 'ok' }));
  const many = {};
  for (let i = 0; i < 80; i += 1) many['X-H' + i] = String(i);
  check('normalizeHeaders：最多 50 个请求头', Object.keys(normalizeHeaders(many)).length === 50, Object.keys(normalizeHeaders(many)).length);
}

/* ============================================================
 * 5. 起本地 http server
 * ============================================================ */
const sockets = new Set();
let base = '';

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Server': 'local-test' });
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { orderNo: 'SO202612260001', amount: 99.9 } }));
        return;
      }
      if (u.pathname === '/text') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('hello plain 文本');
        return;
      }
      if (u.pathname === '/echo') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const out = JSON.stringify({
            received: Buffer.concat(chunks).toString('utf8'),
            contentType: req.headers['content-type'] || '',
            contentLength: req.headers['content-length'] || '',
            xCustom: req.headers['x-token'] || '',
            host: req.headers.host || '',
            method: req.method
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(out);
        });
        return;
      }
      if (u.pathname === '/status/404') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      if (u.pathname === '/status/500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":"boom"}');
        return;
      }
      if (u.pathname === '/redirect') {
        res.writeHead(302, { Location: '/json', 'Content-Type': 'text/plain' });
        res.end('redirecting');
        return;
      }
      if (u.pathname === '/empty') {
        res.writeHead(204, { 'Content-Type': 'text/plain' });
        res.end();
        return;
      }
      if (u.pathname === '/slow') {
        // 故意不回任何东西：等客户端超时中止
        return;
      }
      if (u.pathname === '/slow-body') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.write('partial...');
        // 故意不 end：响应头已回、正文卡住，客户端也必须按超时中止
        return;
      }
      if (u.pathname === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('a'.repeat(1100000));
        return;
      }
      if (u.pathname === '/big-utf8') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(Buffer.from('中'.repeat(400000), 'utf8'));
        return;
      }
      if (u.pathname === '/binary') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.alloc(12345, 0x89));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('no route');
    });
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve(server);
    });
  });
}

async function stopServer(server) {
  for (const s of Array.from(sockets)) {
    try {
      s.destroy();
    } catch (e) {
      /* ignore */
    }
  }
  sockets.clear();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function runHttpTests() {
  section('5. api-send：真实本地 HTTP（200 / 非 2xx / POST / 超时 / 网络错误 / 截断 / 二进制）');

  // ---- 200 + JSON ----
  {
    const r = await sendRequest({ method: 'get', url: base + '/json' });
    const keys = Object.keys(r).sort().join(',');
    check('200 JSON：ok=true / status=200 / method 归一化成 GET', r.ok === true && r.status === 200 && r.method === 'GET', r);
    check('200 JSON：bodyText 是原始 JSON 文本', typeof r.bodyText === 'string' && JSON.parse(r.bodyText).data.orderNo === 'SO202612260001', r.bodyText);
    check('200 JSON：contentType / headers 带回来', String(r.contentType).indexOf('application/json') === 0 && r.headers && r.headers['x-server'] === 'local-test', { ct: r.contentType, headers: r.headers });
    check('200 JSON：sizeBytes = 响应体字节数、truncated=false', r.sizeBytes === Buffer.byteLength(r.bodyText) && r.truncated === false, { size: r.sizeBytes, len: Buffer.byteLength(r.bodyText) });
    check('200 JSON：durationMs 是非负数字', typeof r.durationMs === 'number' && r.durationMs >= 0, r.durationMs);
    check('成功回包形状固定（11 个键）', keys === 'bodyText,contentType,durationMs,headers,method,ok,sizeBytes,status,statusText,truncated,url', keys);
  }

  // ---- 文本 / 非 2xx / 3xx 不跟随 ----
  {
    const t = await sendRequest({ url: base + '/text' });
    check('text/plain：bodyText 原样解出中文', t.ok === true && t.bodyText === 'hello plain 文本' && String(t.contentType).indexOf('text/plain') === 0, t.bodyText);
    const r404 = await sendRequest({ url: base + '/status/404' });
    check('非 2xx（404）：仍然是 ok=true（传输成功）+ status=404 + 原文 body', r404.ok === true && r404.status === 404 && r404.bodyText === 'not found' && r404.truncated === false, r404);
    const r500 = await sendRequest({ url: base + '/status/500' });
    check('非 2xx（500 JSON）：status=500，bodyText 可解析', r500.ok === true && r500.status === 500 && JSON.parse(r500.bodyText).error === 'boom', r500);
    const r302 = await sendRequest({ url: base + '/redirect' });
    check('3xx 不自动跟随：原样回 302 + Location 不消费', r302.ok === true && r302.status === 302 && r302.headers.location === '/json', r302);
    const r204 = await sendRequest({ url: base + '/empty' });
    check('204 无响应体：ok=true、bodyText 空串、sizeBytes=0', r204.ok === true && r204.status === 204 && r204.bodyText === '' && r204.sizeBytes === 0, r204);
  }

  // ---- POST body 原样收到 / 自动 Content-Type / 头解析 ----
  {
    const rawBody = '{\n  "name": "张三",\n  "note": "第一行\\n第二行",\n  "n": 1\n}';
    const r = await sendRequest({
      method: 'post',
      url: base + '/echo',
      headers: { 'X-Token': 'tk-123', 'Content-Type': 'application/json; charset=utf-8' },
      body: rawBody
    });
    const echoed = r.ok ? JSON.parse(r.bodyText) : null;
    check('POST：服务端收到的 body 与发送的逐字节一致（中文/换行/转义原样）', !!echoed && echoed.received === rawBody, echoed && { got: echoed.received, want: rawBody });
    check('POST：method 归一化为 POST，自定义头送到', r.method === 'POST' && !!echoed && echoed.method === 'POST' && echoed.xCustom === 'tk-123', echoed);
    check('POST：Content-Type 原样送到，Content-Length 按 UTF-8 字节数自动算对', !!echoed && echoed.contentType === 'application/json; charset=utf-8' && Number(echoed.contentLength) === Buffer.byteLength(rawBody), echoed && { ct: echoed.contentType, cl: echoed.contentLength, want: Buffer.byteLength(rawBody) });
  }
  {
    // 没 Content-Type 且 body 以 { 开头 → 自动 application/json
    const r = await sendRequest({ method: 'PUT', url: base + '/echo', body: '{"a":1}' });
    const echoed = r.ok ? JSON.parse(r.bodyText) : null;
    check('PUT：没写 Content-Type 且 body 以 { 开头 → 自动 application/json', !!echoed && echoed.contentType === 'application/json' && echoed.received === '{"a":1}' && echoed.method === 'PUT', echoed);
    const r2 = await sendRequest({ method: 'PATCH', url: base + '/echo', body: '[1,2]' });
    const e2 = r2.ok ? JSON.parse(r2.bodyText) : null;
    check('PATCH：body 以 [ 开头同样自动 application/json', !!e2 && e2.contentType === 'application/json' && e2.received === '[1,2]', e2);
    const r3 = await sendRequest({ method: 'POST', url: base + '/echo', headers: 'Content-Type: text/plain\nX-Token: from-text\nHost: evil.example\nContent-Length: 1\nbad-line\n', body: '{"a":1}' });
    const e3 = r3.ok ? JSON.parse(r3.bodyText) : null;
    check('POST：手写的 Content-Type 不被覆盖（text/plain 保留）', !!e3 && e3.contentType === 'text/plain' && e3.received === '{"a":1}', e3);
    check('POST：headers 文本可解析；Host / Content-Length 被接管（不送 evil 的 1）', !!e3 && e3.xCustom === 'from-text' && e3.host !== 'evil.example' && Number(e3.contentLength) === Buffer.byteLength('{"a":1}'), e3);
  }
  {
    // GET / HEAD 不带 body
    const r = await sendRequest({ method: 'GET', url: base + '/echo', body: 'should-not-be-sent' });
    const e = r.ok ? JSON.parse(r.bodyText) : null;
    check('GET：带了 body 也不发送（服务端收到空体）', !!e && e.method === 'GET' && e.received === '', e);
    const h = await sendRequest({ method: 'HEAD', url: base + '/json', body: 'ignored' });
    check('HEAD：请求成功，无响应体（bodyText 空、sizeBytes 0）', h.ok === true && h.method === 'HEAD' && h.status === 200 && h.bodyText === '' && h.sizeBytes === 0, h);
  }

  // ---- 超时：server 完全不回 / 回了一半卡住 ----
  {
    const t0 = Date.now();
    const r = await sendRequest({ method: 'GET', url: base + '/slow', timeoutMs: 250 });
    const elapsed = Date.now() - t0;
    check('超时（server 不回）：ok=false / code=TIMEOUT / 带 message', r.ok === false && r.code === 'TIMEOUT' && typeof r.message === 'string' && r.message.length > 0, r);
    check('超时失败对象只有 ok/code/message 三个键', Object.keys(r).sort().join(',') === 'code,message,ok', Object.keys(r));
    check('超时真的按 timeoutMs 中止（约 250ms，不拖到默认 10s）', elapsed >= 150 && elapsed < 3000, elapsed + 'ms');
  }
  {
    const t0 = Date.now();
    const r = await sendRequest({ method: 'GET', url: base + '/slow-body', timeoutMs: 250 });
    const elapsed = Date.now() - t0;
    check('超时（响应头已回、正文卡住）：同样 code=TIMEOUT 并中止', r.ok === false && r.code === 'TIMEOUT' && elapsed >= 150 && elapsed < 3000, { r, elapsed });
  }

  // ---- 网络错误：端口没人听 ----
  {
    const tmp = http.createServer();
    await new Promise((resolve) => tmp.listen(0, '127.0.0.1', resolve));
    const deadPort = tmp.address().port;
    await new Promise((resolve) => tmp.close(resolve));
    const r = await sendRequest({ method: 'GET', url: 'http://127.0.0.1:' + deadPort + '/x', timeoutMs: 5000 });
    check('网络错误（端口无服务）：ok=false / code=NETWORK / 带 message', r.ok === false && r.code === 'NETWORK' && typeof r.message === 'string' && r.message.length > 0, r);
    check('网络错误失败对象只有 ok/code/message 三个键', Object.keys(r).sort().join(',') === 'code,message,ok', Object.keys(r));
  }

  // ---- 入参非法：BAD_URL / BAD_METHOD，不抛异常 ----
  {
    const bads = await Promise.all([
      sendRequest({ url: 'ftp://127.0.0.1/x' }),
      sendRequest({ url: 'file:///C:/Windows/win.ini' }),
      sendRequest({ url: '' }),
      sendRequest({ url: 'not a url' }),
      sendRequest({}),
      sendRequest(null),
      sendRequest('http://127.0.0.1/json')
    ]);
    check('BAD_URL：非 http(s) / 空 / 非法 / 非对象入参 都回 BAD_URL，不抛', bads.every((r) => r && r.ok === false && r.code === 'BAD_URL' && typeof r.message === 'string'), bads);
    const bm = await sendRequest({ method: 'TRACE', url: base + '/json' });
    check('BAD_METHOD：TRACE 被白名单拦下（没有发出去）', bm.ok === false && bm.code === 'BAD_METHOD' && typeof bm.message === 'string', bm);
  }

  // ---- 截断：文本超 1MB ----
  {
    const r = await sendRequest({ url: base + '/big' });
    check('截断：1.1MB 文本 → truncated=true，sizeBytes 是完整收到的字节数', r.ok === true && r.truncated === true && r.sizeBytes === 1100000, { ok: r.ok, truncated: r.truncated, sizeBytes: r.sizeBytes });
    check('截断：bodyText 只留前 1MB（' + MAX_BODY_BYTES + ' 字节）', Buffer.byteLength(r.bodyText, 'utf8') === MAX_BODY_BYTES && r.bodyText.length === MAX_BODY_BYTES, { bytes: Buffer.byteLength(r.bodyText, 'utf8'), len: r.bodyText.length });
  }
  {
    // 多字节字符被切在字节边界上：不能留下残缺的替换符 U+FFFD
    const r = await sendRequest({ url: base + '/big-utf8' });
    const chars = 1048576 / 3; // 349525 个完整「中」，剩 1 字节是被切半的下一个字符
    check('截断（中文）：truncated=true，sizeBytes=1,200,000', r.ok === true && r.truncated === true && r.sizeBytes === 1200000, { ok: r.ok, truncated: r.truncated, sizeBytes: r.sizeBytes });
    check('截断（中文）：不留切半的乱码替换符，保留完整字符 ' + Math.floor(chars) + ' 个', Math.floor(chars) === 349525 && r.bodyText.length === 349525 && r.bodyText.indexOf('\uFFFD') < 0, { len: r.bodyText.length, hasReplacement: r.bodyText.indexOf('\uFFFD') >= 0 });
  }

  // ---- 二进制响应：不塞乱码 ----
  {
    const r = await sendRequest({ url: base + '/binary' });
    check('二进制（image/png 12345 字节）：bodyText 是可读提示', r.ok === true && r.bodyText === '[二进制响应 12345 字节，content-type=image/png]', r.bodyText);
    check('二进制：sizeBytes=12345、truncated=false、contentType=image/png', r.ok === true && r.sizeBytes === 12345 && r.truncated === false && r.contentType === 'image/png', r);
    check('二进制：bodyText 里没有解码乱码（无 U+FFFD / 无原始字节）', r.bodyText.indexOf('\uFFFD') < 0 && r.bodyText.indexOf('\uFFFD') < 0, r.bodyText);
  }

  // ---- 端到端：发一次拿到 JSON → 与旧示例 diff，行号和 pretty 文本对得上 ----
  {
    const r = await sendRequest({ url: base + '/json' });
    const oldExample = JSON.stringify({ code: 0, message: 'ok', data: { orderNo: 'OLD', amount: '99' } });
    const parsedNew = parseJsonText(r.bodyText);
    const parsedOld = parseJsonText(oldExample);
    const d = diffJsonStructure(parsedOld.value, parsedNew.value);
    check('端到端：/json 响应与旧示例 diff → data.amount string → number', d.ok && d.changes.length === 1 && d.changes[0].path === 'data.amount' && d.changes[0].from === 'string' && d.changes[0].to === 'number', d);
    const pretty = JSON.stringify(parsedNew.value, null, 2);
    const ln = d.ok && d.changes[0] ? d.changes[0].line : -1;
    check('端到端：diff 的行号在 pretty 文本里正好是 "amount": 99.9 那一行', ln > 0 && pretty.split('\n')[ln - 1].includes('"amount": 99.9'), { ln, line: pretty.split('\n')[ln - 1] });
  }
}

/* ============================================================
 * 6. IPC 接线
 * ============================================================ */
async function runIpcTests() {
  section('6. ipc-api-send：register(deps) → handle(\'api:send\')');
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-api-send.js'), 'utf8');
  check('IPC 模块导出 register 函数', typeof require(path.join(ROOT, 'electron', 'ipc', 'ipc-api-send.js')).register === 'function');
  check('IPC 用 deps.handle 注册，没有裸 ipcMain.handle', /const\s*\{\s*handle\s*\}\s*=\s*deps/.test(ipcSrc) && !/ipcMain\s*\.\s*handle\s*\(/.test(stripComments(ipcSrc)));
  check('IPC 调 electron/api-send.js（相对路径 ../api-send）', /require\(['"]\.\.\/api-send['"]\)/.test(ipcSrc));

  let registered = null;
  require(path.join(ROOT, 'electron', 'ipc', 'ipc-api-send.js')).register({
    handle: (channel, fn) => {
      registered = { channel, fn };
    }
  });
  check('注册的通道名 = api:send', !!registered && registered.channel === 'api:send', registered && registered.channel);
  check('handler 是 async 函数', !!registered && registered.fn && registered.fn.constructor && registered.fn.constructor.name === 'AsyncFunction');

  if (registered) {
    const r1 = await registered.fn({}, { method: 'GET', url: base + '/json' });
    check('IPC handler 正常转发：回 { ok:true, status:200 }', r1 && r1.ok === true && r1.status === 200 && typeof r1.bodyText === 'string', r1);
    const r2 = await registered.fn({}, null);
    check('IPC 参数不合法（null）：回 { ok:false, code, message } 对象而不是抛错', r2 && r2.ok === false && r2.code === 'BAD_URL' && typeof r2.message === 'string', r2);
    const r3 = await registered.fn({}, []);
    check('IPC 参数不合法（数组）：回失败对象', r3 && r3.ok === false && typeof r3.code === 'string', r3);
    const r4 = await registered.fn({}, 'GET /json');
    check('IPC 参数不合法（字符串）：回失败对象', r4 && r4.ok === false && typeof r4.code === 'string', r4);
    const r5 = await registered.fn({}, { method: 'POST', url: base + '/echo', headers: { 'X-Token': 'via-ipc' }, body: '{"via":"ipc"}' });
    const e5 = r5 && r5.ok ? JSON.parse(r5.bodyText) : null;
    check('IPC handler 转发 POST：body / 头都送到，自动 JSON Content-Type', !!e5 && e5.received === '{"via":"ipc"}' && e5.xCustom === 'via-ipc' && e5.contentType === 'application/json', e5);
  }
}

/* ============================================================
 * 7. 源码级断言
 * ============================================================ */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
}

function runSourceTests() {
  section('7. 源码级断言：RecordDetail / ApiSendPanel / 样式 / 主进程不落盘');

  const rd = fs.readFileSync(path.join(ROOT, 'src', 'components', 'RecordDetail.tsx'), 'utf8');
  const ap = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ApiSendPanel.tsx'), 'utf8');
  const sendSrc = fs.readFileSync(path.join(ROOT, 'electron', 'api-send.js'), 'utf8');
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-api-send.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  const css06 = fs.readFileSync(path.join(ROOT, 'src', 'styles', '06-api-send.css'), 'utf8');
  const cssAll = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
  /** 去掉注释后的源码：断言「调用点」时必须用它 —— 注释里写的「→ onRecordUpdated?.(saved)」不能算调用 */
  const rdCode = stripComments(rd);
  const apCode = stripComments(ap);

  // ---- preload / 通道名对齐 ----
  check('preload 已有 sendApi → invoke(\'api:send\')（主进程侧名字一致）', /sendApi:\s*\(payload\)\s*=>\s*invoke\('api:send',\s*payload\)/.test(preloadSrc));
  check('api-send.js 注册的通道名与 preload 一致（api:send）', ipcSrc.indexOf("handle('api:send'") >= 0);

  // ---- RecordDetail：Props / 按钮 ----
  check('RecordDetail Props 加了 onRecordUpdated?: (saved: any) => void', /onRecordUpdated\?:\s*\(saved:\s*any\)\s*=>\s*void/.test(rd));
  check('RecordDetail 引用 ApiSendPanel（import + 渲染）', /import ApiSendPanel/.test(rd) && rd.indexOf('<ApiSendPanel') > 0);
  check('RecordDetail 头部有「发一次」按钮文案', rd.indexOf('>\n              发一次\n            </Button>') > 0 || /\n\s*发一次\s*\n\s*<\/Button>/.test(rd));
  check('「发一次」按钮：size="small" type="primary" + loading={sendBusy} + disabled={!sendTarget.ready}', /size="small"\s+type="primary"\s+loading=\{sendBusy\}\s+disabled=\{!sendTarget\.ready\}\s+onClick=\{sendOnce\}/.test(rd));
  check(
    '「发一次」按钮只在 isApis 时渲染（isApis 分支以 api-send-action 包裹，仍以 : null 收尾）',
    /\{isApis \? \(\s*<span className="api-send-action">[\s\S]{0,3200}?\) : null\}/.test(rd)
  );
  const idxHeadExtra = rdCode.indexOf('const headExtra = (');
  const idxSendBtn = rdCode.indexOf('aria-label="发一次');
  const idxEditBtn = rdCode.indexOf('icon={<EditOutlined />} onClick={onEdit}');
  check(
    '「发一次」按钮位于 headExtra 里、「编辑」按钮之前（头部动作区左侧）',
    idxHeadExtra > 0 && idxSendBtn > idxHeadExtra && idxEditBtn > idxSendBtn && idxEditBtn - idxSendBtn < 2200,
    { idxHeadExtra, idxSendBtn, idxEditBtn }
  );
  check('按钮有 Tooltip，禁用时标题来自 sendTarget.reason', /<Tooltip[\s\S]{0,400}?sendTarget\.reason[\s\S]{0,400}?<Button/.test(rd));
  check('disabled 按钮外包一层 span 以接住悬停（api-send-trigger-wrap）', rd.indexOf('api-send-trigger-wrap') > 0);
  check(
    '禁用原因常显在按钮旁（不只藏在 Tooltip 里）',
    /\{!sendTarget\.ready \? \([\s\S]{0,400}?className="api-send-reason"[\s\S]{0,400}?\{sendTarget\.reason\}/.test(rd)
  );
  check(
    '常显原因可聚焦、可被读屏读到（role="status" + tabIndex={0} + aria-live）',
    /className="api-send-reason"[\s\S]{0,400}?role="status"[\s\S]{0,200}?tabIndex=\{0\}[\s\S]{0,200}?aria-live="polite"/.test(rd)
  );
  check(
    '禁用时按钮用 aria-describedby 关联同一 id 的原因文本',
    /id="api-send-reason"/.test(rd) && /aria-describedby=\{!sendTarget\.ready \? 'api-send-reason' : undefined\}/.test(rd)
  );
  check(
    '常显原因样式在 06-api-send.css（可换行 + focus-visible）且已聚合进 styles.css',
    /\.api-send-action\s*\{[\s\S]{0,300}?flex-wrap:\s*wrap/.test(css06) &&
      /\.api-send-reason\s*\{[\s\S]{0,400}?overflow-wrap:\s*anywhere/.test(css06) &&
      /\.api-send-reason:focus-visible\s*\{/.test(css06) &&
      cssAll.indexOf('.api-send-reason') >= 0
  );

  // ---- RecordDetail：发送逻辑 ----
  check('渲染层调用 api.sendApi 只有一处（(api as any).sendApi）', (rd.match(/\(api as any\)\.sendApi/g) || []).length === 1, (rd.match(/\(api as any\)\.sendApi/g) || []).length);
  check('发送前用 buildApiSendPayload(data, sendTarget.url) 构造请求', /buildApiSendPayload\(data,\s*sendTarget\.url\)/.test(rd));
  check('连点闸门：sendGateRef 同步拦截 + 轮次号丢弃过期回包', /if \(sendGateRef\.current\) return;/.test(rd) && /round !== sendRoundRef\.current/.test(rd) && /sendRoundRef\.current \+= 1;/.test(rd));
  check('切换记录 / 关闭详情清空结果：effect 依赖 recordId 并 reset phase/result', /useEffect\(\(\) => \{\s*sendRoundRef\.current \+= 1;[\s\S]{0,220}?setSendPhase\('idle'\);[\s\S]{0,80}?setSendResult\(null\);[\s\S]{0,40}?\}, \[recordId\]\);/.test(rd));
  check('目标地址解析：url 已是 http(s) 直接用', /\^https\?:\\\/\\\/\$\/i\.test\(sendUrlRaw\)/.test(rd) || rd.indexOf('/^https?:\\/\\//i.test(sendUrlRaw)') > 0);
  check('目标地址解析：相对路径读站点 api.record(sendSiteId)，base 取 baseUrl || url，用 joinUrl 拼', /const readSite = \(api as any\)\.record;/.test(rd) && /readSite\(sendSiteId\)/.test(rd) && /site\.data\.baseUrl \|\| ''\)\.trim\(\) \|\| String\(site\.data\.url/.test(rd) && /joinUrl\(base, sendUrlRaw\)/.test(rd));
  check('目标地址解析：没绑站点（!sendSiteId）→ ready:false + 原因', /if \(!sendSiteId\)/.test(rd) && /没有绑定站点环境，拼不出完整地址/.test(rd));
  check('目标解析 effect 依赖 url / siteId / recordId（换记录或改地址会重算）', /\}, \[isApis, recordId, sendUrlRaw, sendSiteId\]\);/.test(rd));

  // ---- RecordDetail：回填（保存 + 旧快照 + onRecordUpdated） ----
  check('回填调 api.saveRecord({collection:\'apis\', id: recordId, ...})', /collection: 'apis',\s*id: recordId,/.test(rd));
  check('回填 data 用当前记录最新数据展开（{ ...curData, ... }，不丢字段）', /\{ \.\.\.curData, respExample: pretty, respExamplePrev: prevRaw \}/.test(rd));
  check('回填前留旧快照：respExamplePrev = 旧 respExample 原文', /const prevRaw = curData\.respExample/.test(rd) && /respExamplePrev: prevRaw/.test(rd));
  check('回填带上 tags / favorite（更新保存时不把这两个字段清空）', /tags: Array\.isArray\(record\.tags\) \? record\.tags : \[\]/.test(rd) && /favorite: !!record\.favorite/.test(rd));
  check('回填成功后调用 onRecordUpdated?.(saved)', /onRecordUpdated\?\.\(saved\)/.test(rd));
  check('回填成功 / 失败都有 toast', /toast\('已回填为响应示例/.test(rd) && /toast\('回填为响应示例失败：/.test(rd));
  check(
    '回填失败不会调用 onRecordUpdated（在 saved 校验之后才调，且整个文件只有这一处调用）',
    rdCode.indexOf('onRecordUpdated?.(saved)') > rdCode.indexOf("if (!saved || !saved.id) throw new Error('保存没有返回记录')") &&
      (rdCode.match(/onRecordUpdated\?\.\(saved\)/g) || []).length === 1,
    (rdCode.match(/onRecordUpdated\?\.\(saved\)/g) || []).length
  );

  // ---- RecordDetail：记入执行账本 ----
  check('账本写入：api.saveRecord({ collection: \'runs\', data: runData })', /api\.saveRecord\(\{ collection: 'runs', data: runData \}\)/.test(rd));
  check('账本字段：name / kind:\'api\' / result / apiRef: recordId / scene / ranAt', /name: draft\.name,/.test(rd) && /kind: 'api',/.test(rd) && /result: draft\.result,/.test(rd) && /apiRef: recordId,/.test(rd) && /scene: draft\.scene,/.test(rd) && /ranAt: Date\.now\(\)/.test(rd));
  check(
    '账本只在 Modal 确认后写入：保存函数只作为 onLogRun 传给面板，RecordDetail 里没有任何直接调用（发送成功不自动记账）',
    /onLogRun=\{logRunFromSend\}/.test(rdCode) && /const logRunFromSend = async/.test(rdCode) && (rdCode.match(/logRunFromSend\s*\(/g) || []).length === 0,
    rdCode.match(/logRunFromSend\s*\(/g) || []
  );
  check('账本成功后 setRunTick 让「最近执行」立刻重读', /setRunTick\(\(n\) => n \+ 1\)/.test(rd) && /\}, \[isApis, recordId, runTick\]\);/.test(rd));

  // ---- RecordDetail：面板位置 ----
  const idxPanel = rd.indexOf('<ApiSendPanel');
  const idxWin = rd.indexOf('{windowMode ? (');
  const idxFlatFields = rd.indexOf('{visibleDetailFields.map((f: any) => renderFieldRow(f))}');
  check('结果面板渲染在字段区之前（同一份 children，三种壳共用）', idxPanel > 0 && idxPanel < idxWin && idxWin < idxFlatFields, { idxPanel, idxWin, idxFlatFields });
  check('面板只在 isApis 且 sendPhase !== \'idle\' 时挂载', /\{isApis && sendPhase !== 'idle' \? \(\s*<ApiSendPanel/.test(rd));
  check('面板拿到旧示例原文（oldExample = data.respExample）', /oldExample=\{data\.respExample === undefined \|\| data\.respExample === null \? '' : String\(data\.respExample\)\}/.test(rd));
  check('复制对比结果走 RecordDetail 内部的 copy(text, false, \'已复制\')', /onCopy=\{\(text\) => copy\(text, false, '已复制'\)\}/.test(rd));

  // ---- RecordDetail：steps 只读表 ----
  check('RecordDetail 导出 normalizeSteps（空行过滤 / 空值 → 空串 / 非法 → 空数组）', /export function normalizeSteps\(raw: any\): StepRow\[\]/.test(rd));
  check('RecordDetail 有 steps 类型分支（renderValue 的 case 与整行渲染）', /case 'steps':\s*return renderSteps\(raw\);/.test(rd) && /f\.type === 'steps' \? \(\s*renderStepsField\(f, data\[f\.key\]\)/.test(rd));
  check('steps 只读表表头：# | 步骤 | 预期结果', rd.indexOf('>\n              #\n            </th>') > 0 || /<th className="steps-col-no">#<\/th>/.test(rd));
  check('steps 表头含「步骤」「预期结果」', rd.indexOf('>步骤</th>') >= 0 && rd.indexOf('>预期结果</th>') >= 0);
  check('steps 单元格无值显示「—」', /r\.step \|\| <span className="muted">—<\/span>/.test(rd) && /r\.expect \|\| <span className="muted">—<\/span>/.test(rd));
  check('steps 空行过滤：step 与 expect 都为空就 continue', /if \(!step && !expect\) continue;/.test(rd));
  check('steps 只读：renderSteps 路径里没有 saveRecord / onChange 写回', (function () {
    const seg = rd.slice(rd.indexOf('const renderStepsTable'), rd.indexOf('const renderValue = (f: any)'));
    return seg.length > 0 && !/saveRecord|onChange|setData/.test(seg);
  })());
  check(
    'steps 只读渲染只写在 RecordDetail（RecordForm / collections 里没有本功能的只读表实现；编辑端 StepsTableEditor 是另一条线）',
    !/steps-col-expect|renderStepsTable|steps-table/.test(fs.readFileSync(path.join(ROOT, 'src', 'components', 'RecordForm.tsx'), 'utf8')) &&
      !/steps-col-expect|renderStepsTable|steps-table/.test(fs.readFileSync(path.join(ROOT, 'shared', 'collections.js'), 'utf8'))
  );

  // ---- ApiSendPanel ----
  check('ApiSendPanel 是默认导出的 React 组件', /export default function ApiSendPanel\(/.test(ap));
  check('ApiSendPanel 必填区块：本次响应 / 结构对比', ap.indexOf('本次响应') > 0 && ap.indexOf('结构对比') > 0);
  check('ApiSendPanel 三个动作按钮文案齐全：回填为响应示例 / 复制对比结果 / 记入执行账本', ap.indexOf('回填为响应示例') > 0 && ap.indexOf('复制对比结果') > 0 && ap.indexOf('记入执行账本') > 0);
  check('回填前要确认：Popconfirm + onConfirm={doBackfill}', /<Popconfirm[\s\S]{0,500}?onConfirm=\{doBackfill\}/.test(ap));
  check('回填按钮在已相同时禁用 / 失败/二进制/截断/空体时禁用', /const backfillDisabled = !canFill \|\| alreadySame \|\| filling;/.test(ap) && /!pending && !failed && !binary && !result\.truncated && !!fillText/.test(ap));
  check('本次响应必须带行号：用 CodeBlock（行号槽 + 高亮）渲染 JSON pretty 文本', /<CodeBlock code=\{view\.text\} lang="json" copyable=\{false\} maxHeight="none"/.test(ap) && /import CodeBlock from '\.\/CodeBlock'/.test(ap));
  check('JSON 响应用 JSON.stringify(parsed.value, null, 2) 与 diff 同一份 pretty 口径', /JSON\.stringify\(parsed\.value, null, 2\)/.test(ap) && /from '\.\.\/\.\.\/shared\/schemaDiff'/.test(ap));
  check('结构对比调 diffJsonStructure + parseJsonText（不自己重写 diff）', /diffJsonStructure\(oldVal, newParsed\.value\)/.test(ap) && /parseJsonText\(oldRaw\)/.test(ap) && /parseJsonText\(rawText\)/.test(ap));
  check('旧示例为空/非 JSON → 「没有可比的响应示例」', ap.indexOf('没有可比的响应示例') > 0);
  check('新响应非 JSON → 提示无法对比结构', ap.indexOf('本次响应不是合法的 JSON，无法对比结构') > 0);
  check('无变化 → 「结构没变」', ap.indexOf('结构没变') > 0);
  check('汇总：⚠ 破坏性 + 新增', ap.indexOf('⚠ 破坏性 {analysis.breaking}') > 0 && ap.indexOf('新增 {analysis.added}') > 0);
  check('变化行表格列：# / 行 / 字段路径 / 变化 / 判定', ap.indexOf('>字段路径</th>') > 0 && ap.indexOf('>变化</th>') > 0 && ap.indexOf('>判定</th>') > 0 && ap.indexOf('第 \' + c.line + \' 行') > 0);
  check('判定列：⚠ 破坏性 / 非破坏', ap.indexOf('⚠ 破坏性') > 0 && ap.indexOf('非破坏') > 0);
  check('变化文案：from → to / 已删除 / 新增', /c\.from \|\| '\?'\) \+ ' → ' \+ \(c\.to/.test(ap) && ap.indexOf("'已删除（原 '") > 0 && ap.indexOf("'新增 '") > 0);
  check('复制对比文本带行号 / 字段 / 变化 / 判定', /行：第 ' \+ c\.line \+ ' 行/.test(apCode) && /字段：' \+ String\(c\.path/.test(apCode) && /变化：' \+ formatChange\(c\)/.test(apCode) && /判定：' \+ judge/.test(apCode));
  check('记账 Modal：antd Modal，预填标题 接口手动验证-<标题>-MM-DD', /<Modal[\s\S]{0,260}?title="记入执行账本"/.test(ap) && ap.indexOf("'接口手动验证-' + t + '-' + mm + '-' + dd") > 0);
  check('记账 Modal：kind 固定 api、apiRef 固定 recordId（只读展示），result 可选 ok/bad/unknown', /接口测试（api）/.test(ap) && /value: 'ok'/.test(ap) && /value: 'bad'/.test(ap) && /value: 'unknown'/.test(ap) && /onLogRun\(\{[\s\S]{0,180}?result: draft\.result/.test(ap));
  check('记账预填 result：2xx → ok，否则 bad', /function defaultLedgerResult[\s\S]{0,220}?s >= 200 && s < 300\) return 'ok';[\s\S]{0,40}?return 'bad';/.test(ap));
  check('记账预填 scene：发一次 · 状态码 <status>', ap.indexOf("'发一次 · 状态码 ' + s") > 0);
  check('记账默认不触发：只有 openLedger 才 setLedgerOpen(true)，发送完成不自动记账', (ap.match(/setLedgerOpen\(true\)/g) || []).length === 1 && /const openLedger = \(\) => \{[\s\S]{0,400}?setLedgerOpen\(true\);/.test(ap) && !/useEffect\([\s\S]{0,300}?onLogRun/.test(ap));
  check('ApiSendPanel 不自己发请求（源码里没有 .sendApi( 调用）', !/\.sendApi\s*\(/.test(stripComments(ap)));
  check('请求构造助手：parseHeaderLines 跳过 Host / Content-Length、最多 50 个', /SKIP_SEND_HEADERS = \['host', 'content-length'\]/.test(ap) && /MAX_SEND_HEADERS = 50/.test(ap) && /if \(SKIP_SEND_HEADERS\.indexOf\(lower\) >= 0\) continue;/.test(ap));
  check('请求构造助手：body 只在非 GET/HEAD 带；{ 或 [ 开头自动 application/json', /if \(method !== 'GET' && method !== 'HEAD'\)/.test(ap) && /\/\^\\s\*\[\\\[{\]\/\.test\(body\)/.test(ap) && /headers\['Content-Type'\] = 'application\/json'/.test(ap));
  check('预览桩兼容：normalizeSendResult 兼容 body 字段与缺失的 contentType', /typeof r\.body === 'string'/.test(ap) && /headers\['content-type'\]/.test(ap));

  // ---- 主进程 api-send.js 约束 ----
  const cleaned = stripComments(sendSrc);
  check('api-send.js 纯 Node：不 require electron', !/require\(\s*['"]electron['"]\s*\)/.test(cleaned));
  check('api-send.js 不碰磁盘 / 不打日志：无 fs、无 console.*、无 debug.log 写入', !/require\(\s*['"](fs|node:fs|original-fs)['"]\s*\)/.test(cleaned) && !/console\.(log|error|warn|info|debug)\s*\(/.test(cleaned) && !/(writeFile|appendFile|createWriteStream|debug\.log)/.test(cleaned));
  check('api-send.js 用 http/https 原生模块（超时可 req.destroy 真正中止）', /require\('http'\)/.test(sendSrc) && /require\('https'\)/.test(sendSrc) && /req\.destroy\(\)/.test(sendSrc));
  check('api-send.js 不写死本机路径 / 不写绝对路径', !/[A-Za-z]:\\\\/.test(sendSrc) && sendSrc.indexOf('D:\\AI_Workspace') < 0);

  // ---- 样式 ----
  check('06-api-send.css 追加了面板样式（.api-send-panel / .api-send-diff / .steps-table）', css06.indexOf('.api-send-panel {') > 0 && css06.indexOf('.api-send-diff {') > 0 && css06.indexOf('.steps-table {') > 0);
  check('src/styles.css 已重拼包含 06 片段（.api-send-panel 在聚合文件里）', cssAll.indexOf('.api-send-panel {') > 0 && cssAll.indexOf('.api-send-diff tr.is-breaking td') > 0);
}

/* ============================================================
 * 8. ApiSendPanel 里的纯函数：esbuild 转译后真调（不是源码正则）
 * ============================================================ */
function loadPanelHelpers() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ApiSendPanel.tsx'), 'utf8');
  const { code } = esbuild.transformSync(src, { loader: 'tsx', format: 'cjs', jsx: 'automatic', target: 'node18', charset: 'utf8' });
  const schemaDiff = require(path.join(ROOT, 'shared', 'schemaDiff.js'));
  const stubRequire = (id) => {
    if (id === 'react') return { useMemo: (f) => f(), useState: (v) => [typeof v === 'function' ? v() : v, () => {}] };
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
    if (id === 'antd') return {};
    if (id === './CodeBlock') return { __esModule: true, default: () => null };
    if (id === '../msg') return { toast: () => {} };
    if (id === '../../shared/schemaDiff') return schemaDiff;
    throw new Error('ApiSendPanel 测试桩没登记的依赖：' + id);
  };
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', code)(stubRequire, mod, mod.exports);
  return mod.exports;
}

function runPanelHelperTests() {
  section('8. ApiSendPanel 纯函数行为（请求构造 / 回包归一化 / 对比分析 / 复制文本 / 记账预填）');
  let P;
  try {
    P = loadPanelHelpers();
  } catch (e) {
    check('ApiSendPanel 能被转译并加载出纯函数', false, e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : e);
    return;
  }
  check('ApiSendPanel 导出纯函数助手', typeof P.parseHeaderLines === 'function' && typeof P.buildApiSendPayload === 'function' && typeof P.normalizeSendResult === 'function' && typeof P.analyzeSendDiff === 'function' && typeof P.buildDiffCopyText === 'function');

  // ---- parseHeaderLines ----
  {
    const h = P.parseHeaderLines('  X-Token :  abc  \n\nHost: evil.example\ncontent-length: 1\nBad Line: x\nNoColon\nX-Colon: a:b:c\nX-Empty:\n');
    check('parseHeaderLines：按第一个冒号切、去首尾空白、忽略空行/无冒号/非法名字', JSON.stringify(h) === JSON.stringify({ 'X-Token': 'abc', 'X-Colon': 'a:b:c', 'X-Empty': '' }), h);
    check('parseHeaderLines：跳过 Host / Content-Length（大小写不敏感）', !('Host' in h) && !('content-length' in h) && !Object.keys(h).some((k) => k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length'), h);
    const dup = P.parseHeaderLines('X-A: 1\nx-a: 2');
    check('parseHeaderLines：同名（大小写不敏感）后者覆盖前者，不留下两个键', JSON.stringify(dup) === JSON.stringify({ 'x-a': '2' }), dup);
    const many = [];
    for (let i = 0; i < 80; i += 1) many.push('X-H' + i + ': ' + i);
    check('parseHeaderLines：最多 50 个请求头', Object.keys(P.parseHeaderLines(many.join('\n'))).length === 50, Object.keys(P.parseHeaderLines(many.join('\n'))).length);
    check('parseHeaderLines：空 / undefined / 非字符串 → 空对象', JSON.stringify(P.parseHeaderLines('')) === '{}' && JSON.stringify(P.parseHeaderLines(undefined)) === '{}' && JSON.stringify(P.parseHeaderLines(123)) === '{}');
  }

  // ---- buildApiSendPayload ----
  {
    const abs = 'http://127.0.0.1:8080/api/order';
    const p1 = P.buildApiSendPayload({ method: 'post', url: '/api/order', headers: 'X-Token: tk\nContent-Length: 1\nHost: evil', body: '{"a":1}' }, abs);
    check('buildApiSendPayload：method 大写，url 用解析好的完整地址', p1.method === 'POST' && p1.url === abs, p1);
    check('buildApiSendPayload：headers 解析结果 + 自动 Content-Type: application/json', JSON.stringify(p1.headers) === JSON.stringify({ 'X-Token': 'tk', 'Content-Type': 'application/json' }), p1.headers);
    check('buildApiSendPayload：body 原样带上（不改一个字符）', p1.body === '{"a":1}', p1.body);

    const p2 = P.buildApiSendPayload({ method: 'get', url: '/x', headers: 'Content-Type: application/json', body: '{"a":1}' }, abs);
    check('buildApiSendPayload：GET 不带 body（即使记录里有）', p2.method === 'GET' && p2.body === undefined && !('body' in p2), p2);
    const p3 = P.buildApiSendPayload({ method: 'HEAD', url: '/x', body: 'x' }, abs);
    check('buildApiSendPayload：HEAD 不带 body', p3.body === undefined && !('body' in p3), p3);
    const p4 = P.buildApiSendPayload({ method: 'DPOST', url: '/x', body: 'hello plain' }, abs);
    check('buildApiSendPayload：普通文本 body 不自动加 JSON Content-Type', p4.body === 'hello plain' && !p4.headers, p4);
    const p5 = P.buildApiSendPayload({ method: 'PUT', url: '/x', body: '[1,2]' }, abs);
    check('buildApiSendPayload：body 以 [ 开头 → 自动 application/json', p5.headers && p5.headers['Content-Type'] === 'application/json', p5.headers);
    const p6 = P.buildApiSendPayload({ method: 'POST', url: '/x', headers: 'content-type: text/plain', body: '{"a":1}' }, abs);
    check('buildApiSendPayload：手写 Content-Type（小写键）不被覆盖、不重复补', p6.headers && p6.headers['content-type'] === 'text/plain' && !('Content-Type' in p6.headers), p6.headers);
    const p7 = P.buildApiSendPayload({ url: '/x', body: '{"a":1}' }, abs);
    check('buildApiSendPayload：缺 method 按 GET（不带 body）', p7.method === 'GET' && p7.body === undefined, p7);
    const p8 = P.buildApiSendPayload({ method: 'POST', url: '/x', body: '' }, abs);
    check('buildApiSendPayload：空串 body 不带', p8.body === undefined && !p8.headers, p8);
    const p9 = P.buildApiSendPayload(null, abs);
    check('buildApiSendPayload：data 为空也不抛（GET + 目标地址）', p9.method === 'GET' && p9.url === abs, p9);
  }

  // ---- normalizeSendResult ----
  {
    const mockLike = P.normalizeSendResult({ ok: true, status: 200, statusText: 'OK', durationMs: 128, sizeBytes: 128, headers: { 'content-type': 'application/json' }, body: '{"code":0}', truncated: false, url: 'http://x/y' });
    check('normalizeSendResult：兼容预览桩的 body 字段与从 headers 补 contentType', mockLike.ok === true && mockLike.bodyText === '{"code":0}' && mockLike.contentType === 'application/json' && mockLike.status === 200 && mockLike.durationMs === 128, mockLike);
    const native = P.normalizeSendResult({ ok: true, url: 'http://x/y', method: 'POST', status: 201, statusText: 'Created', durationMs: 5, sizeBytes: 12, headers: { 'content-type': 'text/plain' }, bodyText: 'hi', truncated: true, contentType: 'text/plain' });
    check('normalizeSendResult：主进程回包原样认（bodyText / contentType / truncated / method）', native.ok === true && native.bodyText === 'hi' && native.contentType === 'text/plain' && native.truncated === true && native.method === 'POST' && native.status === 201, native);
    const fail = P.normalizeSendResult({ ok: false, code: 'TIMEOUT', message: '请求超时' });
    check('normalizeSendResult：失败回包 ok=false、保留 code/message、status undefined', fail.ok === false && fail.code === 'TIMEOUT' && fail.message === '请求超时' && fail.status === undefined, fail);
    const junk = P.normalizeSendResult(null);
    check('normalizeSendResult：空回包也不抛（ok=false、bodyText 空串）', junk.ok === false && junk.bodyText === '' && junk.headers && typeof junk.headers === 'object', junk);
  }

  // ---- analyzeSendDiff ----
  {
    const oldEx = JSON.stringify({ code: 0, data: { orderNo: 'SO1', amount: 99, items: [{ skuId: 1, note: 'x' }] } });
    const newBody = JSON.stringify({ code: 0, data: { orderNo: 'SO2', amount: '99.90', items: [{ skuId: 2 }] }, extra: true });
    const okRes = { ok: true, status: 200, bodyText: newBody, truncated: false };
    const changed = P.analyzeSendDiff(okRes, oldEx);
    check('analyzeSendDiff：结构变了 → state=changed，breaking=2（amount + items[].note），added=1（extra）', changed.state === 'changed' && changed.breaking === 2 && changed.added === 1 && changed.changes.length === 3, changed);

    const same = P.analyzeSendDiff(okRes, newBody);
    check('analyzeSendDiff：和示例结构一样 → state=same，文案「结构没变」', same.state === 'same' && same.message === '结构没变', same);

    const noOld = P.analyzeSendDiff(okRes, '');
    check('analyzeSendDiff：旧示例为空 → 没有可比的响应示例', noOld.state === 'none' && noOld.message.indexOf('没有可比的响应示例') === 0, noOld);
    const badOld = P.analyzeSendDiff(okRes, '{not json');
    check('analyzeSendDiff：旧示例不是合法 JSON → 没有可比的响应示例', badOld.state === 'none' && badOld.message.indexOf('没有可比的响应示例') === 0, badOld);
    const primOld = P.analyzeSendDiff(okRes, '"just a string"');
    check('analyzeSendDiff：旧示例是 JSON 但不是对象/数组 → 没有可比的响应示例', primOld.state === 'none' && primOld.message.indexOf('没有可比的响应示例') === 0, primOld);
    const nonJsonNew = P.analyzeSendDiff({ ok: true, status: 200, bodyText: '<html>oops</html>', truncated: false }, oldEx);
    check('analyzeSendDiff：新响应非 JSON → 提示无法对比结构', nonJsonNew.state === 'none' && nonJsonNew.message.indexOf('本次响应不是合法的 JSON，无法对比结构') >= 0, nonJsonNew);
    const truncated = P.analyzeSendDiff({ ok: true, status: 200, bodyText: '{"code":0,"data":{"a":', truncated: true }, oldEx);
    check('analyzeSendDiff：响应被截断 → 提示截断不完整、无法对比结构', truncated.state === 'none' && truncated.message.indexOf('截断') >= 0 && truncated.message.indexOf('无法对比结构') >= 0, truncated);
    const failed = P.analyzeSendDiff({ ok: false, code: 'TIMEOUT', message: '超时' }, oldEx);
    check('analyzeSendDiff：请求失败 → state=none，不对比', failed.state === 'none' && failed.message.indexOf('请求没有成功') >= 0, failed);
    const binary = P.analyzeSendDiff({ ok: true, status: 200, bodyText: '[二进制响应 12 字节，content-type=image/png]', truncated: false }, oldEx);
    check('analyzeSendDiff：二进制响应 → 提示无法对比结构', binary.state === 'none' && binary.message.indexOf('二进制') >= 0 && binary.message.indexOf('无法对比') >= 0, binary);
    const emptyNew = P.analyzeSendDiff({ ok: true, status: 204, bodyText: '', truncated: false }, oldEx);
    check('analyzeSendDiff：新响应体为空 → state=none', emptyNew.state === 'none' && emptyNew.message.indexOf('为空') >= 0, emptyNew);
    const primitiveNew = P.analyzeSendDiff({ ok: true, status: 200, bodyText: '123', truncated: false }, oldEx);
    check('analyzeSendDiff：新响应是合法 JSON 但不是对象/数组 → state=none（带原因）', primitiveNew.state === 'none' && primitiveNew.message.length > 0, primitiveNew);
  }

  // ---- buildDiffCopyText ----
  {
    const oldEx = JSON.stringify({ code: 0, data: { amount: 99, gone: true } });
    const newBody = JSON.stringify({ code: 0, data: { amount: '99.90', added: 'x' } });
    const analysis = P.analyzeSendDiff({ ok: true, status: 200, bodyText: newBody, truncated: false }, oldEx);
    const text = P.buildDiffCopyText('下单接口', analysis);
    const rows = text.split('\n');
    check('复制文本：首行写明对比对象和接口标题', rows[0] === '结构对比：本次响应 vs 响应示例（下单接口）', rows[0]);
    check('复制文本：汇总破坏性 / 新增', rows[1] === '共 3 处变化：⚠ 破坏性 2，新增 1', rows[1]);
    check('复制文本：每一行变化都带 #、行号、字段路径、变化、判定', rows.slice(2).length === 3 && rows.slice(2).every((l) => /^#\d+\t行：(第 \d+ 行|—)\t字段：\S+\t变化：.+\t判定：(⚠ 破坏性|非破坏)$/.test(l)), rows);
    check('复制文本：type-changed 行是 number → string，且给它真实行号', rows.some((l) => l.indexOf('字段：data.amount') >= 0 && l.indexOf('变化：number → string') >= 0 && /行：第 \d+ 行/.test(l) && l.indexOf('⚠ 破坏性') >= 0), rows);
    check('复制文本：removed 行号显示为 —，文案「已删除（原 …）」', rows.some((l) => l.indexOf('字段：data.gone') >= 0 && l.indexOf('行：—') >= 0 && l.indexOf('变化：已删除（原 boolean）') >= 0 && l.indexOf('⚠ 破坏性') >= 0), rows);
    check('复制文本：added 行是「新增 string」+ 非破坏', rows.some((l) => l.indexOf('字段：data.added') >= 0 && l.indexOf('变化：新增 string') >= 0 && /行：第 \d+ 行/.test(l) && l.indexOf('判定：非破坏') >= 0), rows);
    check('复制文本：行号与 pretty 文本里字段实际所在行一致', (() => {
      const lines = JSON.stringify(JSON.parse(newBody), null, 2).split('\n');
      return rows.every((l) => {
        const m = /行：第 (\d+) 行\t字段：(.+?)\t/.exec(l);
        if (!m) return true;
        const key = m[2].split('.').pop();
        return lines[Number(m[1]) - 1].indexOf('"' + key + '":') >= 0;
      });
    })(), rows);
    const sameText = P.buildDiffCopyText('t', P.analyzeSendDiff({ ok: true, status: 200, bodyText: newBody, truncated: false }, newBody));
    check('复制文本：无变化时写「结构没变（0 处变化）」', sameText.indexOf('结构没变（0 处变化）') >= 0, sameText);
    const noneText = P.buildDiffCopyText('t', { state: 'none', message: '没有可比的响应示例' });
    check('复制文本：无可比结果时原样写原因', noneText.indexOf('没有可比的响应示例') >= 0, noneText);
  }

  // ---- 记账预填 / 展示助手 ----
  {
    check('defaultLedgerName：接口手动验证-<标题>-MM-DD（月日补零）', P.defaultLedgerName('登录接口', new Date(2026, 5, 9)) === '接口手动验证-登录接口-06-09', P.defaultLedgerName('登录接口', new Date(2026, 5, 9)));
    check('defaultLedgerName：12 月 31 日也是两位', P.defaultLedgerName('下单', new Date(2026, 11, 31)) === '接口手动验证-下单-12-31', P.defaultLedgerName('下单', new Date(2026, 11, 31)));
    check('defaultLedgerName：标题为空用「接口」兜底，标题两侧空白去掉', P.defaultLedgerName('   ', new Date(2026, 0, 2)) === '接口手动验证-接口-01-02' && P.defaultLedgerName('  下单  ', new Date(2026, 0, 2)) === '接口手动验证-下单-01-02');
    check('defaultLedgerResult：2xx 且成功 → ok', P.defaultLedgerResult({ ok: true, status: 200 }) === 'ok' && P.defaultLedgerResult({ ok: true, status: 201 }) === 'ok' && P.defaultLedgerResult({ ok: true, status: 299 }) === 'ok');
    check('defaultLedgerResult：非 2xx / 失败 / 无状态码 → bad', P.defaultLedgerResult({ ok: true, status: 302 }) === 'bad' && P.defaultLedgerResult({ ok: true, status: 404 }) === 'bad' && P.defaultLedgerResult({ ok: true, status: 500 }) === 'bad' && P.defaultLedgerResult({ ok: false, status: 200 }) === 'bad' && P.defaultLedgerResult(null) === 'bad');
    check('defaultLedgerScene：有状态码 → 发一次 · 状态码 <N>', P.defaultLedgerScene({ ok: true, status: 200 }) === '发一次 · 状态码 200' && P.defaultLedgerScene({ ok: true, status: 404 }) === '发一次 · 状态码 404');
    check('defaultLedgerScene：没有状态码的失败 → 发一次 · 请求失败（CODE）', P.defaultLedgerScene({ ok: false, code: 'TIMEOUT' }) === '发一次 · 请求失败（TIMEOUT）' && P.defaultLedgerScene({ ok: false }) === '发一次 · 请求失败（NETWORK）');
    check('formatBytes：B / KB / MB 与非法值', P.formatBytes(0) === '0 B' && P.formatBytes(512) === '512 B' && P.formatBytes(1536) === '1.5 KB' && P.formatBytes(1048576) === '1.00 MB' && P.formatBytes(undefined) === '—');
    check('statusTone：2xx ok / 3xx redirect / 4xx client / 5xx server / 无 none', P.statusTone(200) === 'ok' && P.statusTone(302) === 'redirect' && P.statusTone(404) === 'client' && P.statusTone(503) === 'server' && P.statusTone(undefined) === 'none');
    check('formatChange：type-changed / removed / added 三种文案', P.formatChange({ kind: 'type-changed', from: 'number', to: 'string' }) === 'number → string' && P.formatChange({ kind: 'removed', from: 'boolean' }) === '已删除（原 boolean）' && P.formatChange({ kind: 'added', to: 'array' }) === '新增 array');
  }
}

/* ============================================================
 * 汇总
 * ============================================================ */
async function main() {
  let server = null;
  try {
    server = await startServer();
    await runHttpTests();
    await runIpcTests();
  } finally {
    if (server) await stopServer(server);
  }
  runPanelHelperTests();
  runSourceTests();

  const checks = results.filter((r) => !r.section);
  const failed = checks.filter((r) => !r.ok);

  console.log('===== 接口「发一次」+ 契约结构 diff + 执行账本（v1.16.0 批 A）测试 =====');
  for (const r of results) {
    if (r.section) {
      console.log('\n--- ' + r.section + ' ---');
      continue;
    }
    console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  }
  console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' passed' + (failed.length ? '，' + failed.length + ' failed' : ''));
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('测试脚本自身异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
