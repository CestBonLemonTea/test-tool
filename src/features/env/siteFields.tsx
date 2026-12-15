import React, { useMemo, useState } from 'react';
import { Input, Button, Checkbox, Tooltip, Modal } from 'antd';
import { PlusOutlined, DeleteOutlined, ImportOutlined, EyeOutlined, EyeInvisibleOutlined } from '@ant-design/icons';
import { parseKeyValueText } from '../../../shared/envResolve';
import { toast } from '../../msg';

/**
 * 「网站管理」记录上的两个环境字段（v0.81.0）的**渲染**部分：
 *   baseUrl    根地址 —— 这套环境的地址前缀，接口只存路径，完整地址 = 根地址 + 路径
 *   variables  环境变量 —— 变量名 / 值 / 是否密钥（密钥在界面上打码）
 *
 * 字段定义在 `shared/collections.js`（唯一事实源），本文件只提供两个自定义控件，
 * 由 RecordForm / RecordDetail 按 type `envvars` 挂上来。
 *
 * 存储形状兼容三种（读的时候都得认，写回保持原形状）：
 *   [{key,value,secret}]         ← 推荐，数组
 *   [{name,value,desc,secret}]   ← 老 VarsEditor 那套叫 name
 *   "KEY=VALUE\n..."             ← 手填的纯文本
 */

export type EnvVarRow = { key: string; value: string; secret: boolean };

/** 字段类型标记：RecordForm / RecordDetail 里认这个 type */
export const ENV_VARS_FIELD = 'envvars';

function pickKey(o: any): string {
  if (!o || typeof o !== 'object') return '';
  const k = o.key != null ? o.key : o.name;
  return String(k == null ? '' : k).trim();
}

function pickValue(o: any): string {
  if (!o || typeof o !== 'object') return '';
  return String(o.value == null ? '' : o.value);
}

function pickSecret(o: any): boolean {
  return !!(o && (o.secret === true || o.secret === 'true' || o.secret === 1));
}

export type ParsedVars = { rows: EnvVarRow[]; asString: boolean };

/** 把记录里的 variables 读成可编辑的行（永不抛异常） */
export function parseEnvVars(raw: any): ParsedVars {
  const asString = typeof raw === 'string';
  let list: any = raw;

  if (asString) {
    const text = String(raw).trim();
    if (!text) return { rows: [], asString };

    /* 看着像 JSON（数组 / 对象）就先按 JSON 读；读不出来落文本分支，
       而不是像 v0.81.0 那样「read 不出就当没有」—— 那时 `list` 从来不会变成 null，
       `if (list == null)` 是个永远进不去的死分支，纯文本记录在界面上显示成 0 行。 */
    if (text.charAt(0) === '[' || text.charAt(0) === '{') {
      try {
        list = JSON.parse(text);
      } catch (_e) {
        list = undefined;
      }
    } else {
      list = undefined;
    }

    if (list === undefined) {
      // KEY=VALUE 文本格式，一行一条（规则与生成器共用 shared/envResolve 那一份）
      const rows: EnvVarRow[] = parseKeyValueText(text).map((r) => ({
        key: r.key,
        value: r.value,
        secret: false
      }));
      return { rows, asString };
    }
  }

  if (Array.isArray(list)) {
    const rows = list.filter((x) => x && typeof x === 'object').map((x) => ({
      key: pickKey(x),
      value: pickValue(x),
      secret: pickSecret(x)
    }));
    return { rows, asString };
  }

  if (list && typeof list === 'object') {
    // {KEY: "value"} 或 {KEY: {value, secret}}
    const rows = Object.keys(list).map((k) => {
      const v = (list as any)[k];
      if (v && typeof v === 'object') return { key: k, value: pickValue(v), secret: pickSecret(v) };
      return { key: k, value: String(v == null ? '' : v), secret: false };
    });
    return { rows, asString };
  }

  return { rows: [], asString };
}

/** 写回时保持读进来时的形状 */
export function serializeEnvVars(rows: EnvVarRow[], asString: boolean): any {
  const clean = (rows || []).map((r) => {
    const o: any = { key: r.key, value: r.value };
    if (r.secret) o.secret = true;
    return o;
  });
  if (asString) return clean.length ? JSON.stringify(clean) : '';
  return clean;
}

/**
 * 保存前清理：丢掉「没有变量名」的行。
 *
 * 病根：编辑器里点「+ 添加变量」会先插一行 `{key:'',value:'',secret:false}`，
 * 用户没填就直接保存，这一行就被原样写进记录 —— 详情里只剩三个 placeholder
 * 的残影，列表「变量数」也不会算它（countEnvVars 只数有 key 的），数据自相矛盾。
 * 账号那边早就有同一手 `dropEmptyAccounts`，变量这层一直漏着。
 *
 * 口径（和 parseEnvVars / serializeEnvVars 同一套）：
 *   - 变量名是这行的唯一身份，**名字空 → 丢掉**（有 secret 标记也救不回来，
 *     没有名字的密钥谁也认不出是哪个）；
 *   - 名字有、值空 → **保留**。用户可能先占位、回头再填值，删掉就是吃掉用户输入；
 *   - 解析得出来的行全被丢光 → 返回空字符串（不是 `[]`），和 dropEmptyAccounts 一致，
 *     免得库里多一个「有值但为空」的字段形状；
 *   - 原来存的是字符串（JSON 文本）就继续返回字符串；解析不出任何行的纯文本
 *     原样保留（见下面那个兜底，别在保存时把人家的老数据清空）。
 *
 * 为什么在保存时清、不在输入时清：用户点完「添加变量」正要敲名字，此时 key 还是空的，
 * 输入时清会把**正在输入的那一行**当场删掉（光标和焦点一起没了）。点保存才是
 * 「我填完了」的信号，这时候再收口最稳。
 */
export function dropEmptyEnvVars(raw: any): any {
  const { rows, asString } = parseEnvVars(raw);
  const clean = rows.filter((r) => String(r.key || '').trim());
  if (!clean.length) {
    /**
     * 兜底：一行都没解析出来、但原值是一段非空字符串时**原样保留**。
     *
     * 什么时候会走到：v0.82.2 之前 parseEnvVars 的文本分支是死的（见那里的注释），
     * 现在纯文本能读出来了，所以这条只剩「一段根本不含 `=` 的字符串」会命中 ——
     * 那种形状谁也不认识，看不清就不要替人清空。
     * 清理只对**解析得出来的、确实没有名字**的行负责；看不懂的形状不归它管。
     */
    if (!rows.length && typeof raw === 'string' && raw.trim()) return raw;
    return '';
  }
  return serializeEnvVars(clean, asString);
}

/** 变量条数（列表页「变量数」列用） */
export function countEnvVars(raw: any): number {
  return parseEnvVars(raw).rows.filter((r) => r.key).length;
}

/* ------------------------------------------------------------------ *
 * 编辑器
 * ------------------------------------------------------------------ */

type EditorProps = {
  value: any;
  onChange: (next: any) => void;
};

export function EnvVarsEditor({ value, onChange }: EditorProps) {
  const { rows, asString } = useMemo(() => parseEnvVars(value), [value]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  /**
   * P3-2：标了「密钥」的变量**默认掩码**，点眼睛按钮才看明文 ——
   * 和详情页 RecordDetail 的 secret 字段同一个口径（以前这里用普通 Input 明文显示）。
   */
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  /**
   * 一行密钥的「是否已点开明文」状态槽。
   *
   * 用行号做 key 会有一个小坑：上面删掉一行、下标整体前移，原先点开的那一行
   * 就会把「已显示」状态带给新占这个位置的另一行。所以优先用变量名（改名/重排都跟着走），
   * 没填名字的新行才退回行号。
   */
  const revealKeyOf = (r: EnvVarRow, i: number) => (r.key ? 'k:' + r.key : 'i:' + i);

  const update = (next: EnvVarRow[]) => onChange(serializeEnvVars(next, asString));
  const setCell = (i: number, patch: Partial<EnvVarRow>) => {
    const next = rows.slice();
    next[i] = Object.assign({}, next[i], patch);
    update(next);
  };

  /**
   * 粘贴导入：解析规则就是 parseKeyValueText 那一份（和生成器同一个函数）。
   *
   * 三条取舍：
   *   - **重名跳过、不覆盖**：覆盖是静默改值，用户看不出哪条被动了；跳过至少有回执说清数量。
   *   - **追加，不清空已有**：导入是「再补几条」这个动作，要清空就自己删行。
   *   - **密钥标记带不进来**：文本形状里没有「这是密钥」这一位，所以导入后一律 false，
   *     提示里明说「密钥请导入后自己勾」，不猜。
   */
  const importPaste = () => {
    const parsed = parseKeyValueText(pasteText);
    if (!parsed.length) {
      toast('这段里没认出变量：一行一个 KEY=VALUE，# 开头的行会被跳过', 'error');
      return;
    }
    const taken = new Set(rows.map((r) => r.key));
    const added: EnvVarRow[] = [];
    let skipped = 0;
    parsed.forEach((p) => {
      if (taken.has(p.key)) {
        skipped += 1;
        return;
      }
      taken.add(p.key);
      added.push({ key: p.key, value: p.value, secret: false });
    });
    if (added.length) update(rows.concat(added));
    setPasteOpen(false);
    setPasteText('');
    toast(
      skipped ? '导入 ' + added.length + ' 个变量，跳过 ' + skipped + ' 个重名' : '导入 ' + added.length + ' 个变量'
    );
  };

  return (
    <div className="env-vars">
      {rows.length ? (
        <table className="jmx-table env-vars-table">
          <thead>
            <tr>
              <th style={{ width: '34%' }}>变量名</th>
              <th>值</th>
              <th style={{ width: 74 }} title="密钥不在界面上显示明文">密钥</th>
              <th style={{ width: 40 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const rKey = revealKeyOf(r, i);
              return (
              <tr key={i}>
                <td>
                  <Input
                    size="small"
                    className="mono"
                    value={r.key}
                    placeholder="token"
                    onChange={(e) => setCell(i, { key: e.target.value.trim() })}
                  />
                </td>
                <td>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                    <Input
                      size="small"
                      className={r.secret ? 'mono' : ''}
                      /*
                        密钥行默认 type=password（掩码），点右边眼睛按钮才切成 text。
                        没有走 Input.Password：它自带的眼睛按钮 aria-label 是英文且不可改，
                        这里要和 RecordDetail 一样给中文「显示 / 隐藏『变量名』明文」。
                      */
                      style={{ flex: 1, minWidth: 0 }}
                      type={r.secret && !revealed[rKey] ? 'password' : 'text'}
                      value={r.value}
                      placeholder={r.secret ? '存密码 / token' : '默认值'}
                      onChange={(e) => setCell(i, { value: e.target.value })}
                    />
                    {r.secret ? (
                      <Button
                        type="text"
                        size="small"
                        icon={revealed[rKey] ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                        aria-label={
                          (revealed[rKey] ? '隐藏' : '显示') +
                          '「' +
                          (r.key || '第 ' + (i + 1) + ' 个变量') +
                          '」明文'
                        }
                        onClick={() => setRevealed((prev) => ({ ...prev, [rKey]: !prev[rKey] }))}
                      />
                    ) : null}
                  </div>
                </td>
                <td style={{ textAlign: 'center' }}>
                  <Checkbox
                    checked={r.secret}
                    aria-label={'把「' + (r.key || '第 ' + (i + 1) + ' 个变量') + '」标记为密钥'}
                    onChange={(e) => setCell(i, { secret: e.target.checked })}
                  />
                </td>
                <td>
                  <Button
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label={'删除变量' + (r.key ? '「' + r.key + '」' : '第 ' + (i + 1) + ' 个')}
                    onClick={() => update(rows.filter((_, idx) => idx !== i))}
                  />
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <div className="muted env-vars-empty">
          还没有变量。点下面「添加变量」，加 token、租户号这类跟着环境走的键值；手里已经有一段 <code>KEY=VALUE</code> 就点「粘贴导入」。
        </div>
      )}
      {/* 两个动作并排一行（v0.91.2 用户批注）：原来是 type="link" 的按钮，各占一行、看着像两条链接 */}
      <div className="env-vars-actions">
        <Button
          size="small"
          icon={<PlusOutlined />}
          onClick={() => update(rows.concat([{ key: '', value: '', secret: false }]))}
        >
          添加变量
        </Button>
        <Button size="small" icon={<ImportOutlined />} className="env-vars-paste" onClick={() => setPasteOpen(true)}>
          粘贴导入
        </Button>
      </div>

      <Modal
        title="粘贴导入变量"
        open={pasteOpen}
        okText="导入"
        cancelText="取消"
        onOk={importPaste}
        onCancel={() => {
          setPasteOpen(false);
          setPasteText('');
        }}
        destroyOnClose
      >
        <p className="muted" style={{ marginTop: 0 }}>
          一行一个 <code>KEY=VALUE</code>：第一个 <code>=</code> 之前是变量名，之后整段是值（值里再有 <code>=</code> 也保留）。
          <code>#</code> 开头的行当注释跳过。重名的会跳过，不覆盖已有的。
        </p>
        <Input.TextArea
          rows={8}
          className="mono"
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
          placeholder={'token=abc123\nhost=https://api.example.com\ntenant=1001'}
          aria-label="粘贴 KEY=VALUE 变量表"
        />
        <p className="muted" style={{ marginBottom: 0 }}>
          文本里没有「密钥」这一位 —— 密码类变量导入后自己勾「密钥」那一列，别把明文留在库里。
        </p>
      </Modal>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 详情里的只读展示
 * ------------------------------------------------------------------ */

export function EnvVarsView({ value }: { value: any }) {
  const { rows } = useMemo(() => parseEnvVars(value), [value]);
  const shown = rows.filter((r) => r.key);
  if (!shown.length) return <span className="muted">—</span>;
  return (
    <table className="jmx-table env-vars-table">
      <thead>
        <tr>
          <th style={{ width: '34%' }}>变量名</th>
          <th>值</th>
          <th style={{ width: 60 }} />
        </tr>
      </thead>
      <tbody>
        {shown.map((r, i) => (
          <tr key={i}>
            <td className="mono">{r.key}</td>
            <td className={r.secret ? 'mono muted' : 'mono'}>
              {r.secret ? '••••••' : r.value || '—'}
            </td>
            <td>{r.secret ? <span className="env-var-secret">密钥</span> : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/* ------------------------------------------------------------------ *
 * 字段定义
 * ------------------------------------------------------------------ */

/*
 * 字段定义在 `shared/collections.js`（sites 的 baseUrl / variables），这里是渲染。
 * 曾经为了「数据层还没落地也能看见字段」在本文件补过一份定义，数据层落地后已删掉 ——
 * 两份定义必然分叉（改了一处 label，另一处还是旧的）。
 */

/** sites 的字段 key（渲染层要用它过滤列表列，别再写字面量） */
export const ENV_VARS_KEY = 'variables';
export const BASE_URL_KEY = 'baseUrl';

/** 接口记录列表：数据层把 url 改叫「路径或完整地址」之后，
    列表里已经有「完整地址（当前环境）」这一列，原 url 列再列一次就是两列说同一件事 */
export function listFieldsWithEnv(conf: any): string[] {
  const list = Array.isArray(conf && conf.listFields) ? conf.listFields.slice() : [];
  if (conf && conf.key === 'apis') return list.filter((k: string) => k !== 'url');
  return list;
}
