'use strict';

const { safeStorage } = require('electron');
const crypto = require('crypto');
const { promisify } = require('util');

/**
 * scrypt 的 promise 版。
 *
 * 为什么这里要显式标注：`promisify` 的类型是「照抄原函数的参数表再去掉 callback」，
 * 而 node:util 对 `crypto.scrypt` 的声明只写了 3 个参数
 * （password / salt / keylen），第 4 个 `options` 在 @types/node 里是重载、
 * promisify 取的是第一个重载 —— 于是 `scrypt(pin, salt, len, SCRYPT_OPTS)`
 * 被报「Expected 3 arguments, but got 4」。
 *
 * **这是标注问题，不是真 bug**：运行时 scrypt 接受第 4 个 options（Node 10+ 就有），
 * 这里传的 N/r/p/maxmem 一直生效（改这些参数会让同一 PIN 算出不同 hash，能测出来）。
 *
 * @type {(password: string, salt: string, keylen: number, options?: {N?: number, r?: number, p?: number, maxmem?: number}) => Promise<Buffer>}
 */
const scrypt = promisify(crypto.scrypt);

const PREFIX_ENC = 'enc:';
const PREFIX_RAW = 'raw:';

/**
 * PIN 的口令学参数。
 *
 * N=16384 是 Node 的默认值（scrypt 的内存成本 ≈ 128*N*r ≈ 16 MB）。
 * 为什么要显式写出来：以后想调参只改这里，不要散落在两处。
 */
const SCRYPT_KEY_LEN = 32;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function available() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch (e) {
    return false;
  }
}

/**
 * 用 Windows DPAPI（Electron safeStorage）加密。
 *
 * P3-3 修复前：DPAPI 不可用时这里**退化**成 `raw:` + base64 —— 那层 base64
 * 只要读一下就能解回明文，等于「写了密文的壳，存的还是明文」：库被拷走
 * （备份 / 同步盘 / 另一台机器）照样能直接看懂所有密码。
 *
 * 现在的口径：**宁可存不进去，也不存退化形态**。
 *   · DPAPI 可用 → `enc:` + safeStorage 密文（正常路径）
 *   · DPAPI 不可用 → 抛带 code 的错误（`ENCRYPT_UNAVAILABLE`），由调用方决定
 *     「拒绝保存」还是「告诉用户这台机器不能存敏感字段」。不静默、不降级。
 *
 * 为什么不干脆返回空串：空串会被当成「用户把密码清空了」写回库里 ——
 * 那就从「存不了明文」变成了「悄悄毁掉老数据」，比退化更糟。
 *
 * **历史数据仍然可读**：已经落成 `raw:` 的老记录，decryptResult 照旧能解出来
 * （见下面的分支）。不动它，是因为「改不回明文的老用户」比「新数据不再退化」
 * 更该优先保护 —— 要清掉这批老 raw 记录得单独给用户一个显式动作。
 */
function encrypt(plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  const s = String(plain);
  if (!available()) {
    /*
     * Object.assign 而不是「new Error 再往上挂字段」：返回值类型自然就是
     * Error & {code: string}，不用写 any 强转（检查脚本会盯类型错误）。
     */
    throw Object.assign(
      new Error('这台机器的系统加密（DPAPI）不可用，为了不存明文，敏感字段没有保存'),
      { code: 'ENCRYPT_UNAVAILABLE' }
    );
  }
  return PREFIX_ENC + safeStorage.encryptString(s).toString('base64');
}

/**
 * 加密前的可用性检查（给「想在保存前就给用户一句人话提示」的调用方用）。
 *
 * 直接用 encrypt() 抛错也行 —— 那个错会在 IPC 那层被包成带 code 的错误；
 * 这里只是把手口提前，不用在界面里靠「保存失败」才发现。
 *
 * @returns {{ok:boolean, code?:string, message?:string}}
 */
function canEncrypt() {
  if (available()) return { ok: true };
  return {
    ok: false,
    code: 'ENCRYPT_UNAVAILABLE',
    message: '这台机器的系统加密（DPAPI）不可用，敏感字段将不会被保存（不会退回明文）'
  };
}

/**
 * 解密，并且**区分「解出来是空」和「根本解不开」**。
 *
 * P0-1（v0.50.1）：原来的 decrypt 在 DPAPI 解不开时静默返回 ''，
 * 上层（store.hydrate → save）把它当成「用户把密码清空了」再加密写回，
 * 于是跨机器导库 / 换 Windows 账户后，随便编辑一次记录就把密文永久抹掉。
 * 所以失败必须能被看见，不能只是一段空串。
 *
 * @returns {{ok: boolean, value: string, reason?: string}}
 *   ok:false 表示这段密文在本机解不开（**值不能当成空密码**）
 */
function decryptResult(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: '' };
  const s = String(value);
  try {
    if (s.startsWith(PREFIX_RAW)) return { ok: true, value: Buffer.from(s.slice(PREFIX_RAW.length), 'base64').toString('utf8') };
    if (s.startsWith(PREFIX_ENC)) return { ok: true, value: safeStorage.decryptString(Buffer.from(s.slice(PREFIX_ENC.length), 'base64')) };
    // 没有前缀 = 老数据里的明文，原样当成功（v7 迁移会负责重新加密）
    return { ok: true, value: s };
  } catch (e) {
    return { ok: false, value: '', reason: String((e && e.message) || e || 'decrypt-failed') };
  }
}

/**
 * 兼容旧用法：只要值。
 *
 * **不要用它判断「密码是不是空的」** —— 解不开时它和真正的空值一样返回 ''。
 * 需要区分的地方一律用 decryptResult。
 */
function decrypt(value) {
  return decryptResult(value).value;
}

/**
 * 生成 PIN 哈希（异步）。
 *
 * M4：原来用 scryptSync —— 每次解锁 / 改密码都把主线程卡住几十到几百毫秒，
 * 那段时间**所有** IPC 都排队（连运行动画的定时器都会被拖），
 * 用户看到的是「点解锁之后整个窗口僵一下」。
 * 改成异步：口令学强度不变，主线程不再被占。
 *
 * @returns {Promise<{salt: string, hash: string}>}
 */
async function hashPin(pin, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const buf = await scrypt(String(pin), useSalt, SCRYPT_KEY_LEN, SCRYPT_OPTS);
  return { salt: useSalt, hash: Buffer.from(buf).toString('hex') };
}

/**
 * 校验 PIN（异步，等时比较）。
 *
 * 注意：**调用方必须 await**。以前是同步布尔值，直接 `if (verifyPin(...))` 会永远拿到
 * 一个 Promise（真值）→ 任何 PIN 都通过。所以这里把返回值做成 Promise，
 * 老写法会立刻失效并暴露出来，而不是静默放行。
 *
 * @returns {Promise<boolean>}
 */
async function verifyPin(pin, salt, hash) {
  if (!salt || !hash) return false;
  try {
    const buf = await scrypt(String(pin), salt, SCRYPT_KEY_LEN, SCRYPT_OPTS);
    const a = Buffer.from(buf);
    const b = Buffer.from(String(hash), 'hex');
    // 长度不同 timingSafeEqual 会抛，先自己判掉
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

module.exports = { available, canEncrypt, encrypt, decrypt, decryptResult, hashPin, verifyPin };