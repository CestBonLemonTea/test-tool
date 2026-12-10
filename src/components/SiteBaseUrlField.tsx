import React from 'react';
import { Input } from 'antd';
import { siteBaseUrlState, BASE_URL_EXCEPTION_HINT } from '../features/env/siteBaseUrl';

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
  /*
    警告和常驻说明并成一行：下面本来就有派生说明一行，再各占一行就是三行灰字。

    分隔用空格不用「；」：warn 自己已经以「。」结尾，再补「；」会拼出「。；」这种
    谁看了都别扭的标点组合（这是评审时被抓出来的）。
  */
  /*
    自动推导出来的时候，上面那行已经写着「自动：https://…」，
    常驻说明就不必再讲一遍「留空自动补域名」，只留那条例外即可，
    否则两行灰字说的是同一件事。
  */
  const hintText = st.source === 'auto' ? BASE_URL_EXCEPTION_HINT : st.hint;
  const tail = st.warn ? st.warn + ' ' + hintText : hintText;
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
      {/*
        常驻说明只在「已经能从地址里推出东西」时才出现（source 不是 none）。
        还没填地址时它说的「留空自动补域名」和上面那行派生说明完全重复，
        两行灰字并排就是评审说的「看着像噪声」。
      */}
      {st.source === 'none' ? null : (
        <div className="site-baseurl-hint" title={tail}>
          {st.warn ? <span className="site-baseurl-warn">{st.warn} </span> : null}
          {hintText}
        </div>
      )}
    </div>
  );
}
