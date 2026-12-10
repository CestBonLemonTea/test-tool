import React, { useMemo } from 'react';
import { Input, Button, Checkbox, Tooltip } from 'antd';
import { PlusOutlined, DeleteOutlined } from '@ant-design/icons';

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
  let list: any = raw;
  let asString = false;

  if (typeof raw === 'string') {
    asString = true;
    const text = raw.trim();
    if (!text) return { rows: [], asString };
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        list = JSON.parse(text);
      } catch (_e) {
        list = null;
      }
    }
    if (list == null) {
      // KEY=VALUE 文本格式，一行一条
      const rows: EnvVarRow[] = [];
      for (const line of text.split(/\r?\n/)) {
        const s = line.trim();
        if (!s || s.startsWith('#')) continue;
        const i = s.indexOf('=');
        if (i <= 0) continue;
        rows.push({ key: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), secret: false });
      }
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
     * 为什么不一概返回 ''：parseEnvVars 目前对「手填 KEY=VALUE 纯文本」这条
     * 老形状解析不出行（它里面那个分支实际上走不到，见 parseEnvVars），
     * 如果这里直接清空，用户一条老的纯文本变量表就会在保存时被静默抹掉。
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

  const update = (next: EnvVarRow[]) => onChange(serializeEnvVars(next, asString));
  const setCell = (i: number, patch: Partial<EnvVarRow>) => {
    const next = rows.slice();
    next[i] = Object.assign({}, next[i], patch);
    update(next);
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
            {rows.map((r, i) => (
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
                  <Input
                    size="small"
                    className={r.secret ? 'mono' : ''}
                    value={r.value}
                    placeholder={r.secret ? '存密码 / token' : '默认值'}
                    onChange={(e) => setCell(i, { value: e.target.value })}
                  />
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
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted env-vars-empty">还没有变量。点下面「添加变量」，加 token、租户号这类跟着环境走的键值。</div>
      )}
      <Button
        size="small"
        type="link"
        icon={<PlusOutlined />}
        onClick={() => update(rows.concat([{ key: '', value: '', secret: false }]))}
      >
        添加变量
      </Button>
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
