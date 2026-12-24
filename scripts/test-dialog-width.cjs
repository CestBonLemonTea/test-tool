'use strict';
/**
 * 弹窗宽度的同一口径（v1.2.0）。
 *
 * 病根：一条记录的「编辑窗」和「详情窗」是两个独立组件，宽度各写各的
 * （编辑 DIALOG_W.md=640 / 详情写死 840），谁也管不着谁 —— 用户截图批注
 * 「一大一小很难看」。光把两个数字改成一样还不够，下次有人只改一边就原地复活，
 * 所以这里守两件事：
 *   1. 两颗都走 dialogWidthOf(conf)，谁都不许再自己定义宽度；
 *   2. 全站 Modal 的宽度必须是 DIALOG_W 四档之一（抽屉 Drawer 按 dialogWidth.ts
 *      里写明的理由不并档，不在本套件的射程内）。
 *
 * 白名单只有一类：420 的 yes/no 确认框（「转化为变量」「移除密码」「恢复数据库」），
 * 正文一两行，硬拉到 480 只会让按钮离文字更远 —— 这条理由写在 dialogWidth.ts 里。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra || '') });

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ---------- 1. 一份口径：dialogWidthOf ---------- */
const widthTs = read('src/dialogWidth.ts');
check('DIALOG_W 仍是四档', /sm:\s*480/.test(widthTs) && /md:\s*640/.test(widthTs) && /lg:\s*720/.test(widthTs) && /xl:\s*860/.test(widthTs));
check('导出 dialogWidthOf（缺省 xl）', /export function dialogWidthOf\(conf: any, fallback: keyof typeof DIALOG_W = 'xl'\): number/.test(widthTs));
check('抽屉不并档的理由仍在（别有人顺手把 Drawer 也塞进四档）', /抽屉（Drawer）不进来/.test(widthTs));

/* ---------- 2. 编辑 / 详情同宽 ---------- */
const formSrc = read('src/components/RecordForm.tsx');
const detailSrc = read('src/components/RecordDetail.tsx');
check('编辑窗宽度读 dialogWidthOf(conf)', /width=\{dialogWidthOf\(conf\)\}/.test(formSrc));
check('详情窗宽度读 dialogWidthOf(conf)', /width=\{dialogWidthOf\(conf\)\}/.test(detailSrc));
check('编辑窗不再写死 DIALOG_W.md', !/width=\{DIALOG_W\.md\}/.test(formSrc));
check('详情窗不再写死 840', !/width=\{840\}/.test(detailSrc));
check('两个窗口用的是同一个函数（不是各写一遍数字）', formSrc.includes('dialogWidthOf') && detailSrc.includes('dialogWidthOf'));

/* ---------- 3. 全站 Modal 裸数字（Drawer 除外） ---------- */
const YESNO_OK = new Set([
  'src/components/RecordForm.tsx:883',
  'src/pages/SettingsPage.tsx:1692',
  'src/pages/SettingsPage.tsx:1734'
]);
const TIERS = new Set([480, 640, 720, 860]);
const offenders = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.tsx')) {
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const m = line.match(/width=\{(\d+)\}/);
        if (!m) return;
        // 向上找最近的 <Modal / <Drawer 开标签（属性可能跨几行）
        let owner = '';
        for (let k = i; k >= 0 && k >= i - 10; k--) {
          if (/<Drawer\b/.test(lines[k])) { owner = 'drawer'; break; }
          if (/<Modal\b/.test(lines[k])) { owner = 'modal'; break; }
        }
        if (owner !== 'modal') return;
        const px = Number(m[1]);
        if (TIERS.has(px)) return;
        if (YESNO_OK.has(rel + ':' + (i + 1))) return;
        offenders.push(rel + ':' + (i + 1) + ' = ' + px);
      });
    }
  }
})(SRC);
check('全站 Modal 宽度只有四档（或 420 的 yes/no 白名单）', offenders.length === 0, offenders.join(' | '));

/* ---------- 报告 ---------- */
const passed = results.filter((r) => r.ok).length;
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '  -> ' + r.extra));
console.log('\n' + passed + '/' + results.length + ' passed');
process.exit(passed === results.length ? 0 : 1);
