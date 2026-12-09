import React, { useState } from 'react';
import { Select, Tooltip } from 'antd';
import { toast } from '../../msg';
import { useEnv, currentSiteOf, setCurrentEnv, isProdSite, toSiteEnv } from './store';

/**
 * 页头右上角的全局「当前环境」切换器（v0.81.0）。
 *
 * 位置：挂在页面外壳 `.main` 的最上面（App.tsx），所有页面都能看到 ——
 * 不放进各页面自己的 .pg-actions，否则设置页、用例页那些没走 PageShell 的
 * 页面就没有它了。
 *
 * 一条真相：settings.currentSiteId。切换就写它（走现有 api.saveSettings 通道），
 * 「接口记录」的完整地址列订阅同一个 store，切完立刻跟着变。
 *
 * 生产环境的处理：整条变黄底 + 写明「生产」，因为这时接口地址打到线上，
 * 复制出去就是**真实请求** —— 只靠下拉里一个红色小标签不够醒目。
 */

const ENV_LABEL: Record<string, string> = {
  test: '测试',
  staging: '预发',
  prod: '生产',
  other: '其他'
};

export default function EnvSwitcher() {
  const env = useEnv();
  const cur = currentSiteOf(env);
  const curEnv = cur ? toSiteEnv(cur) : null;
  const prod = isProdSite(cur);
  const [saving, setSaving] = useState(false);

  /*
   * 选项文案必须带环境标签（v0.81.1）。
   *
   * 用户反馈：下拉里只有「CRM」这种名字，一旦同一个系统有测试/预发/生产三条同名记录，
   * 根本看不出选的是哪台机器 —— 而这一选就决定下面所有地址打到哪儿。
   * 所以文案统一成「名字 · 环境」，没有环境字段的退化成名字本身。
   * 标签取值跟右边那颗胶囊同一套（ENV_LABEL），不另起一套映射。
   */
  const options = env.sites.map((s: any) => {
    const name = String((s && s.title) || (s && s.data && s.data.name) || '未命名');
    const e = toSiteEnv(s);
    const tag = e && e.env && e.env.length ? ENV_LABEL[e.env[0]] || e.env[0] : '';
    return {
      value: String(s && s.id),
      label: tag ? name + ' · ' + tag : name
    };
  });

  const onPick = async (v: any) => {
    const next = v == null ? '' : String(v);
    setSaving(true);
    try {
      await setCurrentEnv(next);
      if (!next) {
        toast('当前环境已清空', 'info');
      } else {
        const hit = env.sites.find((s: any) => String(s && s.id) === next);
        const name = String((hit && hit.title) || '');
        toast('当前环境：' + (name || next) + (isProdSite(hit) ? '（生产，请求打真数据）' : ''));
      }
    } catch (e: any) {
      toast('切换环境失败：' + String((e && e.message) || e || '未知原因'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const baseUrl = curEnv ? curEnv.baseUrl : '';
  const envTag = curEnv && curEnv.env.length ? ENV_LABEL[curEnv.env[0]] || curEnv.env[0] : '';

  return (
    <div className={'env-bar' + (prod ? ' env-bar--prod' : '')}>
      {/*
        两层（v0.81.1）：外层是吸顶通栏（背景/sticky/右对齐），
        内层胶囊才是可见的边框与底色 —— 生产环境的黄底只包内容，
        不再把整条通栏刷成一条黄带（用户反馈「黄框样式不太对」）。
      */}
      <div className="env-bar-inner">
        <span className="env-bar-label">当前环境</span>

        {env.error ? (
          <Tooltip title={'环境列表没读出来：' + env.error + '（不影响用页面，重开一次试试）'}>
            <span className="env-bar-error">读取失败</span>
          </Tooltip>
        ) : null}

        <Select
          className="env-bar-select"
          size="small"
          value={env.currentId || undefined}
          placeholder="未选环境"
          loading={env.loading || saving}
          disabled={saving}
          allowClear={!!env.currentId}
          onChange={onPick}
          options={options}
          notFoundContent="还没有环境记录，去「网站管理」建一条"
          /*
           * 弹层样式跟触发器对齐（v0.81.1）：触发器是 small（24px 高），
           * 弹层原来用默认行高 32px + 固定 260px 宽，悬在一个 168px 的小框下面，
           * 看着像「另一个控件弹出来的」——用户反馈过「下拉框样式不统一」。
           * 宽度改成跟触发器一致（popupMatchSelectWidth 默认 true），行高/字号在
           * styles.css 的 .env-bar-popup 里压到 26px / 12px。
           */
          popupClassName="env-bar-popup"
          aria-label="当前环境"
        />

        {baseUrl ? (
          <Tooltip title={baseUrl}>
            <span className="env-bar-base mono">{baseUrl}</span>
          </Tooltip>
        ) : env.currentId && !env.loading ? (
          <span className="env-bar-base env-bar-base--empty">这套环境还没填根地址</span>
        ) : null}

        {envTag ? <span className={'env-bar-tag' + (prod ? ' is-prod' : '')}>{envTag}</span> : null}

        {prod ? <span className="env-bar-warn">生产环境 · 接口地址是真的，别乱复制</span> : null}
      </div>
    </div>
  );
}
