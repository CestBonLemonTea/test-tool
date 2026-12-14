/* v0.36.1 修复的 5 个 bug */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const mainSrc = require('./_electron-src.cjs').readElectronSource();
const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
const skinSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'SkinCard.tsx'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
const nsisSrc = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
const jmxgenSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'jmxgen.js'), 'utf8');
const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'ScriptGenPage.tsx'), 'utf8');
const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
/* v0.95.0：设置的键清单 / 默认值 / 归一搬到了 shared/settings-schema.js 这张表上。
 * 原来下面几条断言 grep 的是 electron/ 里的手写清单（allowed 数组 + DEFAULT_SETTINGS +
 * publicSettings 表达式），清单搬家后它们必然失效 —— 改成直接断言 schema 里的对应条目。 */
const settingsSchema = require(path.join(__dirname, '..', 'shared', 'settings-schema.js'));

/* ============================================================
 * #1 安装提示：说清楚「可能在托盘里」
 * ============================================================ */
check('安装提示提到托盘', /托盘/.test(nsisSrc), 'no tray hint');
/*
 * v1.3.3：文案从四段压成两句（用户反馈字太多），断言跟着改成「语义还在」：
 * 自动关、点取消是出口、托盘这个词——不再钉具体句式。
 */
check('安装提示说会自动关', /点「确定」我关掉它/.test(nsisSrc), 'no auto-close hint');
check('进程检测仍用 find 退出码', /find \/I/.test(nsisSrc), 'no find');
check('进程检测用 StrCmp \$R2', /StrCmp \$R2 "0"/.test(nsisSrc), 'no strcmp');
check('托盘菜单有退出', /label: '退出'/.test(mainSrc), 'no quit menu');

// #1：默认保持 tray（用户要求保留托盘功能），只是把提示说清楚
check('默认 closeAction 是 tray', settingsSchema.DEFAULTS.closeAction === 'tray', settingsSchema.DEFAULTS.closeAction);
check('读取逻辑 quit 优先判断', /closeAction === 'quit' \? 'quit' : 'tray'/.test(mainSrc), 'wrong fallback');
check('设置里还能选两种行为', /value: 'tray'/.test(settingsSrc) && /value: 'quit'/.test(settingsSrc), 'options missing');
check('安装提示说清缩在托盘也算在运行', /可能缩在托盘里/.test(nsisSrc), 'no clarification');
check('安装提示给出取消出口', /点「取消」中止/.test(nsisSrc), 'no cancel exit');
check('设置页显示逻辑同步', /closeAction === 'quit' \? 'quit' : 'tray'/.test(settingsSrc), 'ui not synced');
check('设置页说明提到后台进程', /会在后台留进程/.test(settingsSrc), 'no hint');
/*
 * v0.99.0：mockApi 的默认值从 schema 的 DEFAULTS 派生，源码里已经没有
 * `closeAction: 'tray'` 这行字面量了。断言改成**真实派生值**（真跑一遍 mockApi），
 * 比 grep 文本更硬：它验的是「预览里关窗口的行为」而不是「源码里有没有这串字符」。
 */
{
  const mockSettings361 = require('./lib/mock-settings.cjs').loadMockSettings();
  const schema361 = require('../shared/settings-schema.js');
  check('mock 能被真实加载（esbuild 打包 + 假 window）', mockSettings361.ok, mockSettings361.error);
  check(
    'mock 默认也是 tray（= schema.DEFAULTS，预览与真机同口径）',
    mockSettings361.ok && mockSettings361.defaults.closeAction === 'tray' &&
      mockSettings361.defaults.closeAction === schema361.DEFAULTS.closeAction,
    mockSettings361.ok ? mockSettings361.defaults.closeAction : mockSettings361.error
  );
}

/* ============================================================
 * #2 透明度滑块：v0.43 皮肤收口时整块下线
 *
 * 当时的修法（草稿态 + 松手才保存）本身没问题，但滑块存在的唯一理由是
 * 「配合背景图压暗/提亮」，背景图下线后滑块没人用了，跟着删。
 * 所以这里从「验证有」翻成「验证没有」——语义比原来更严：
 * 谁把滑块加回来，这组断言立刻红。
 * ============================================================ */
check('SkinCard 没有透明度草稿态', !/opacityDraft/.test(skinSrc), 'draft is back');
check('SkinCard 没有 Slider / onChangeComplete', !/<Slider/.test(skinSrc) && !/onChangeComplete/.test(skinSrc), 'slider is back');
check('没有拖动预览函数', !/previewOpacity/.test(skinSrc), 'preview fn is back');
check('没有松手保存函数', !/commitOpacity/.test(skinSrc), 'commit fn is back');
check('没有滑块显示值', !/shownOpacity/.test(skinSrc), 'shownOpacity is back');

/* ============================================================
 * #3 低透明度文字清晰度：补丁随背景图一起下线
 *
 * 当年这一组是「给半透明面板打补丁」：算 alpha、按透明度加白阴影、
 * 自动把 --text / --muted 加深。面板改回不透明纯白之后，这些运行时
 * 补救手段全部失去意义，而且它们本身就是在绕开对比度问题。
 * 现在对比度由 token 保证（见 test-skin.cjs 的真算断言）。
 * ============================================================ */
check('不再有面板 alpha 计算', !/0\.62 \+/.test(appSrc), 'alpha calc is back');
check('不再用 0.35 下限', !/0\.35 \+/.test(appSrc), 'still 0.35');
check('不再注入文字阴影变量', !/--skin-text-shadow/.test(appSrc), 'shadow var is back');
check('不再有文字加深逻辑', !/needDeep/.test(appSrc), 'needDeep is back');
check('CSS 不再引用文字阴影变量', !/--skin-text-shadow/.test(cssSrc), 'css still uses shadow var');
check('侧栏标题仍单独加强', /\.nav-group-label/.test(cssSrc), 'no nav label css');
check('前端不再读 bgTextMode', !/bgTextMode/.test(appSrc) && !/bgTextMode/.test(skinSrc), 'still reads bgTextMode');
check('SkinCard 不再有文字颜色选择', !/文字颜色/.test(skinSrc), 'text color ui is back');

/* ============================================================
 * #4 jmx 版本跟设置走
 * ============================================================ */
check('jmxgen 接受 jmeterVersion', /opts\.jmeterVersion/.test(jmxgenSrc), 'no param');
check('jmxgen 不再硬编码 5.6.3', !/jmeter="5\.6\.3"/.test(jmxgenSrc), 'still hardcoded');
check('jmxgen 用变量写版本', /esc\(jmeterVersion\)/.test(jmxgenSrc), 'no var');
check('IPC 从 settings 读版本', /jmeterVersionOf\(settings\.jmeterPath\)/.test(mainSrc), 'no read');
check('preview 返回版本', /jmeterVersion: jmeterVersion \|\| '5\.6\.3'/.test(mainSrc), 'not returned');
check('前端显示版本', /jmeterVersion/.test(scriptSrc), 'ui not showing');

/* ============================================================
 * #5 Allure 目录设置
 * ============================================================ */
check('settings 有 allureDir 默认值', settingsSchema.DEFAULTS.allureDir === '', settingsSchema.DEFAULTS.allureDir);
check('publicSettings 暴露 allureDir', settingsSchema.publicSettingsOf({ allureDir: 'D:/allure' }).allureDir === 'D:/allure', 'not exposed');
check('ALLOWED_KEYS 含 allureDir', settingsSchema.ALLOWED_KEYS.indexOf('allureDir') >= 0, 'not allowed');
check('allure:scan 优先用 allureDir', /settings\.allureDir \|\| settings\.projectDir/.test(mainSrc), 'not used');
check('设置页有 Allure 目录 UI', /Allure 报告目录/.test(settingsSrc), 'no ui');
check('设置页能选 Allure 目录', /doPickAllureDir/.test(settingsSrc), 'no picker');

/* ============================================================
 * 回归：确认原有功能没坏
 * ============================================================ */
const { generateJmx } = require('../shared/jmxgen.js');
const { parseJmx } = require('../electron/jmx.js');

// 默认版本
const g1 = generateJmx({
  apis: [{ data: { name: 'T', method: 'GET', url: 'http://x.com/a', headers: '', body: '', bodyType: 'none' } }],
  name: 'T'
});
const p1 = parseJmx(g1.xml, 't.jmx');
check('默认版本 5.6.3', p1.jmeterVersion === '5.6.3', p1.jmeterVersion);

// 指定版本
const g2 = generateJmx({
  apis: [{ data: { name: 'T', method: 'GET', url: 'http://x.com/a', headers: '', body: '', bodyType: 'none' } }],
  name: 'T',
  jmeterVersion: '5.4.3'
});
const p2 = parseJmx(g2.xml, 't.jmx');
check('指定版本生效', p2.jmeterVersion === '5.4.3', p2.jmeterVersion);
check('指定版本后仍可解析', p2.parseError === '', p2.parseError);
check('指定版本后结构正确', p2.threadGroups.length === 1 && p2.samplers.length === 1, {
  tg: p2.threadGroups.length,
  s: p2.samplers.length
});

// 空版本兜底
const g3 = generateJmx({
  apis: [{ data: { name: 'T', method: 'GET', url: 'http://x.com/a', headers: '', body: '', bodyType: 'none' } }],
  name: 'T',
  jmeterVersion: ''
});
check('空版本兜底 5.6.3', parseJmx(g3.xml, 't.jmx').jmeterVersion === '5.6.3', 'not fallback');

/* ============================================================
 * mock 字段白名单（老坑 #58 的翻版）
 * ============================================================ */
const mockSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'mockApi.ts'), 'utf8');
check('mock 有 bgTextMode', /bgTextMode/.test(mockSrc), 'mock missing');
check('mock 有 allureDir', /allureDir/.test(mockSrc), 'mock missing');
check('mock boot 白名单含 bgTextMode', /bgTextMode: settings\.bgTextMode/.test(mockSrc), 'not in whitelist');
check('mock boot 白名单含 allureDir', /allureDir: settings\.allureDir/.test(mockSrc), 'not in whitelist');
check('mock jmxgenPreview 返回版本', /jmeterVersion: '5\.6\.3'/.test(mockSrc), 'mock no version');

const failed = results.filter((r) => !r.ok);
console.log('===== v0.36.1 修复测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
