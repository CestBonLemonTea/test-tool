'use strict';
/**
 * 「站点是不是环境」+「根地址从哪来」的纯函数单测（shared/envResolve.js）。
 *
 * ============================================================
 * 为什么单独一个套件
 * ============================================================
 * 1. `siteIsEnv` 是**升级兼容的开关**：存量记录没有 asEnv 字段，
 *    如果哪天有人把它改成「必须是 true 才算」，所有用户的环境列表会一夜清空。
 *    这种错不会抛异常、不会报错，只会安安静静少一堆东西 —— 只能靠测试钉住。
 * 2. `originOf` 决定「根地址留空时能不能自动派生」。它错一个字符（比如把 /admin
 *    也算进 origin），拼出来的接口地址就整条打偏，而且界面看着还挺正常。
 *
 * 纯 unit 档：只 require shared/envResolve.js + 内存运算，不碰磁盘、不碰 electron。
 */
const path = require('path');
const { siteIsEnv, originOf, siteBaseUrlSourceOf } = require(
  path.join(__dirname, '..', 'shared', 'envResolve.js')
);

const results = [];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ============================================================
 * 1. siteIsEnv：兼容口径
 *
 * 规则只有一条：**只有 data.asEnv === false 才不算环境**。
 * 其它一切（undefined / null / 缺字段 / 字符串 'false'）都算环境。
 * ============================================================ */
check('asEnv === false → 不是环境', siteIsEnv({ id: 's1', data: { asEnv: false } }) === false, siteIsEnv({ id: 's1', data: { asEnv: false } }));
check('asEnv 字段缺失（存量记录）→ 仍是环境', siteIsEnv({ id: 's1', data: { baseUrl: 'https://a.com' } }) === true, siteIsEnv({ id: 's1', data: { baseUrl: 'https://a.com' } }));
check('asEnv === undefined → 仍是环境', siteIsEnv({ data: { asEnv: undefined } }) === true, siteIsEnv({ data: { asEnv: undefined } }));
check('asEnv === null → 仍是环境（空值不等于「否」）', siteIsEnv({ data: { asEnv: null } }) === true, siteIsEnv({ data: { asEnv: null } }));
check('asEnv === true → 是环境', siteIsEnv({ data: { asEnv: true } }) === true, siteIsEnv({ data: { asEnv: true } }));
check(
  "asEnv 是字符串 'false' → 仍是环境（严格 === false，脏数据不误伤）",
  siteIsEnv({ data: { asEnv: 'false' } }) === true,
  siteIsEnv({ data: { asEnv: 'false' } })
);
check('裸字段形状 {asEnv:false} 也认', siteIsEnv({ asEnv: false }) === false, siteIsEnv({ asEnv: false }));
check('记录为 null → 不抛，按「是环境」处理（保守一侧）', siteIsEnv(null) === true, siteIsEnv(null));
check('空对象 → 是环境', siteIsEnv({}) === true, siteIsEnv({}));
{
  const rec = { id: 's1', data: { asEnv: false, name: '只当站点用' } };
  siteIsEnv(rec);
  check('siteIsEnv 是只读的（不改记录）', rec.data.asEnv === false && rec.data.name === '只当站点用', rec.data);
}

/* ============================================================
 * 2. originOf：协议 + 主机 + 端口，别的都不要
 * ============================================================ */
check('普通 https 地址 → origin', originOf('https://a.com/x') === 'https://a.com', originOf('https://a.com/x'));
check('http 保持 http（不悄悄升级成 https）', originOf('http://a.com') === 'http://a.com', originOf('http://a.com'));
check('带端口保留端口', originOf('https://a.com:8443/admin') === 'https://a.com:8443', originOf('https://a.com:8443/admin'));
check('带路径 → 只留 origin', originOf('https://a.com/v1/api/x') === 'https://a.com', originOf('https://a.com/v1/api/x'));
check('带 query / hash 一并丢掉', originOf('https://a.com/x?y=1#top') === 'https://a.com', originOf('https://a.com/x?y=1#top'));
check('默认端口被 URL 规范化掉（:443 等于没写）', originOf('https://a.com:443/x') === 'https://a.com', originOf('https://a.com:443/x'));
check('协议 / 主机大小写归一', originOf('HTTPS://A.COM/x') === 'https://a.com', originOf('HTTPS://A.COM/x'));
check('前后空白被 trim', originOf('  https://a.com/x  ') === 'https://a.com', originOf('  https://a.com/x  '));
check('非法地址（http://）→ 空串，不抛', originOf('http://') === '', originOf('http://'));
check('裸域名（没有协议）→ 空串', originOf('a.com/x') === '', originOf('a.com/x'));
check('相对路径 → 空串', originOf('/admin') === '' && originOf('api/x') === '', originOf('/admin'));
check('file: → 空串（拼接口地址没意义）', originOf('file:///C:/x') === '', originOf('file:///C:/x'));
check('ftp: → 空串', originOf('ftp://a.com/x') === '', originOf('ftp://a.com/x'));
check('javascript: → 空串', originOf('javascript:alert(1)') === '', originOf('javascript:alert(1)'));
check('空串 / null / undefined → 空串，不抛', eq([originOf(''), originOf(null), originOf(undefined)], ['', '', '']), [originOf(''), originOf(null), originOf(undefined)]);

/* ============================================================
 * 3. siteBaseUrlSourceOf：manual / auto / none
 *
 * 界面靠它显示「自动」标记。判错不会坏地址，但会骗人：
 * 用户以为自己填过根地址，其实一直在跟随地址。
 * ============================================================ */
check('手填了 baseUrl → manual', siteBaseUrlSourceOf({ data: { baseUrl: 'https://m.com' } }) === 'manual', siteBaseUrlSourceOf({ data: { baseUrl: 'https://m.com' } }));
check(
  '手填的 baseUrl 带子路径 / 尾斜杠也算 manual',
  siteBaseUrlSourceOf({ data: { baseUrl: 'https://m.com/v1/', url: 'https://auto.com/x' } }) === 'manual',
  siteBaseUrlSourceOf({ data: { baseUrl: 'https://m.com/v1/', url: 'https://auto.com/x' } })
);
check(
  'baseUrl 缺字段 + url 是完整地址 → auto',
  siteBaseUrlSourceOf({ data: { url: 'https://auto.com/admin' } }) === 'auto',
  siteBaseUrlSourceOf({ data: { url: 'https://auto.com/admin' } })
);
check(
  "baseUrl 是空串 + url 是完整地址 → auto（'留空'就是自动）",
  siteBaseUrlSourceOf({ data: { baseUrl: '', url: 'https://auto.com:8443/admin' } }) === 'auto',
  siteBaseUrlSourceOf({ data: { baseUrl: '', url: 'https://auto.com:8443/admin' } })
);
check(
  'baseUrl 只有空白 → 不算手填，走 auto',
  siteBaseUrlSourceOf({ data: { baseUrl: '   ', url: 'https://auto.com/x' } }) === 'auto',
  siteBaseUrlSourceOf({ data: { baseUrl: '   ', url: 'https://auto.com/x' } })
);
check('什么都没有 → none', siteBaseUrlSourceOf({ data: {} }) === 'none', siteBaseUrlSourceOf({ data: {} }));
check(
  'baseUrl 空 + url 只有路径 /admin → none（派生不出来）',
  siteBaseUrlSourceOf({ data: { baseUrl: '', url: '/admin' } }) === 'none',
  siteBaseUrlSourceOf({ data: { baseUrl: '', url: '/admin' } })
);
check('baseUrl 空 + url 是 file: → none（非 http(s) 不派生）', siteBaseUrlSourceOf({ data: { url: 'file:///C:/x' } }) === 'none', siteBaseUrlSourceOf({ data: { url: 'file:///C:/x' } }));
check('裸字段形状（{baseUrl}）也认', siteBaseUrlSourceOf({ baseUrl: 'https://m.com' }) === 'manual', siteBaseUrlSourceOf({ baseUrl: 'https://m.com' }));
check('记录为 null → none，不抛', siteBaseUrlSourceOf(null) === 'none', siteBaseUrlSourceOf(null));

/* ============================================================
 * 4. 三个函数都在公共出口上（渲染层 / 主进程共用同一份实现）
 * ============================================================ */
{
  const mod = require(path.join(__dirname, '..', 'shared', 'envResolve.js'));
  check(
    'siteIsEnv / originOf / siteBaseUrlSourceOf 都已导出',
    typeof mod.siteIsEnv === 'function' && typeof mod.originOf === 'function' && typeof mod.siteBaseUrlSourceOf === 'function',
    Object.keys(mod)
  );
  check(
    '三者的语义互相自洽：auto 时 siteBaseUrlOf 返回值 === originOf(url)',
    mod.siteBaseUrlOf({ data: { url: 'https://auto.com/v1/x' } }) === mod.originOf('https://auto.com/v1/x')
  );
}

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 站点是否环境 / 根地址来源测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
