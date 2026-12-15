'use strict';
/**
 * v1.3.9：模块页头 desc 统一成「一句简短的功能简介」
 *
 * 用户反馈：这些模块页头的描述太长、像在列清单（"手机号 / 身份证 / 银行卡 / 地址…"）。
 * 要求：统统改成一句简短的功能简介。
 *
 * 改了两处（前端页头读的就是这两处）：
 *   · `shared/collections.js` 的 COLLECTIONS[].desc / TOOLS[].desc
 *   · README 的「入口 / 一句话」那张表
 * 另外 `CasePage.tsx` 的页头描述单独写死在 JSX 里，也改了。
 *
 * 断言钉住三条：
 *   ① 每条 desc 非空（别改着改着改没了）
 *   ② 每条 desc 不超过 20 字（页头是一行，长了就折行、挤掉标题视觉重量）
 *   ③ 不再出现「罗列式」内容（"手机号 / 身份证 / …" 这种列举 + 省略号的写法）
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
const check = (n, ok, d) => {
  if (ok) {
    passed += 1;
    console.log('PASS  ' + n);
  } else {
    failed += 1;
    console.log('FAIL  ' + n + (d !== undefined ? '  -> ' + JSON.stringify(d).slice(0, 130) : ''));
  }
};

/* 用 esbuild 把 shared/collections.js 转成 cjs 再读（它引了纯 JS 依赖，直接 require 也行） */
const cs = require(path.join(ROOT, 'shared', 'collections.js'));

const all = []
  .concat(cs.COLLECTIONS || [])
  .concat(cs.TOOLS || []);

console.log('===== 模块页头 desc =====');
console.log('共 ' + all.length + ' 条\n');

/* ① 非空 */
const empty = all.filter((x) => !x.desc || !String(x.desc).trim());
check('每条模块都有 desc（没有空描述）', empty.length === 0, empty.map((x) => x.key));

/* ② 不超过 20 字（中文按字符算） */
const tooLong = all.filter((x) => String(x.desc || '').length > 20);
check(
  '每条 desc 不超过 20 字（页头一行放得下）',
  tooLong.length === 0,
  tooLong.map((x) => x.key + ':' + String(x.desc).length)
);

/* ③ 不出现「罗列 + 省略号」的写法（那是原来被吐槽的那种） */
const listy = all.filter((x) => /…\s*$/.test(String(x.desc || '')) || /\/.*\/.*\//.test(String(x.desc || '')));
check('desc 不再是「A / B / C…」式罗列', listy.length === 0, listy.map((x) => x.key + ':' + x.desc));

/* ④ 关键语义没丢：scriptgen 仍要说清它管两件事 */
check(
  'scriptgen 的 desc 仍提到「压测脚本」和「快照清理」',
  /压测脚本/.test(cs.TOOLS.find((t) => t.key === 'scriptgen').desc) &&
    /快照/.test(cs.TOOLS.find((t) => t.key === 'scriptgen').desc),
  cs.TOOLS.find((t) => t.key === 'scriptgen').desc
);

/* ⑤ README 的「一句话」表也同步了（不是只有页头改） */
{
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const t = cs.COLLECTIONS.find((c) => c.key === 'sites');
  check(
    'README 的模块表也用了同一套简短描述（不是只有页头改）',
    readme.indexOf(t.desc) >= 0,
    t.desc
  );
}

console.log('\n' + passed + '/' + (passed + failed) + ' passed');
process.exit(failed ? 1 : 0);
