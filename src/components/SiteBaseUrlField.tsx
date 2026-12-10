import React from 'react';
import { Input } from 'antd';
import { siteBaseUrlState } from '../features/env/siteBaseUrl';

/**
 * 站点编辑抽屉里的「根地址」字段（v0.81.3）。
 *
 * 以前地址和根地址要填两次 —— 用户抱怨「明明同一台机器」。
 * 现在根地址**留空 = 用地址的域名自动补**，这个组件负责把这件事说清：
 *   · placeholder 直接放算出来的值，用户一眼看到「不填也行」；
 *   · 下方一行灰字写清当前是自动还是手填；
 *   · 地址里连域名都没有（纯路径 `/admin`）时，这里转成必填并给出原因，
 *     否则老数据上会悄悄生成一个空根地址。
 *
 * 派生值只在界面上显示，**不会写回** data.baseUrl（写回就等于「自动」变「手填」，
 * 之后用户改地址根地址就不跟着变了）。算法在 shared/envResolve.js，这里不重复实现。
 */
export type SiteBaseUrlFieldProps = {
  value: string;
  /** 同一个表单里「地址」字段的当前值，用来派生域名 */
  url: string;
  status?: 'error' | 'warning';
  onChange: (next: string) => void;
};

export default function SiteBaseUrlField({ value, url, onChange }: SiteBaseUrlFieldProps) {
  const st = siteBaseUrlState(url, value);
  return (
    <div className="site-baseurl">
      <Input
        value={value}
        status={st.needsManual ? 'error' : st.looksWrong ? 'warning' : undefined}
        placeholder={st.placeholder}
        aria-label="根地址"
        aria-describedby="site-baseurl-note"
        onChange={(e) => onChange(e.target.value)}
      />
      <div
        id="site-baseurl-note"
        className={'site-baseurl-note' + (st.needsManual ? ' is-required' : '')}
        data-source={st.source}
      >
        {st.needsManual ? <b>必填</b> : null}
        {st.derivedNote}
      </div>
      {st.warn ? <div className="site-baseurl-warn">{st.warn}</div> : null}
      <div className="site-baseurl-hint">{st.hint}</div>
    </div>
  );
}
