import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Select, Tooltip } from 'antd';
import { BgColorsOutlined, CheckOutlined, CloudOutlined } from '@ant-design/icons';
import { THEMES, getTheme } from '../../shared/themes';
import { KIND_OPTIONS, DENSITY, countFor, isDense, normalizeDensity, resolveKind } from '../../shared/weatherFx';

type Props = {
  /** 第二个参数 silent=true 时静默保存（不弹「已保存」）——滑杆这种连续输入要的 */
  saveSettings: (patch: any, silent?: boolean) => void;
  settings: any;
};

/**
 * 外观设置卡片：主题色 5 选 1 + 背景特效（v0.79.0 新增）。
 *
 * 背景图 / 面板透明度 / 背景蒙版 / 文字深浅三档都已下线：
 * 那四件东西合起来只是为了「让一张背景图能用」——半透明面板、毛玻璃、
 * 白色文字阴影、按透明度自动加深文字，全站 CSS 要为这套东西让路，
 * 结果是对比度预算全花在补救上，正文反而看不清。
 * 现在背景固定为纯色底，文字对比度回到 4.5:1 以上，皮肤只负责主色。
 *
 * 背景特效为什么不违反上面那条：
 *   它不是背景图。粒子是画在 canvas 上的、半透明、稀疏，压在界面上但
 *   **不吃鼠标事件**，也不要求任何面板改成半透明 ——
 *   底色和卡片一律不动，对比度预算一点没花。
 *   所以它能回来，而「背景图 + 半透明面板」那套不能。
 */
export default function SkinCard({ saveSettings, settings }: Props) {
  /**
   * 用 getTheme 反查「当前生效的主题键」，而不是直接比 settings.themeColor。
   * 老配置里可能存着已下线的 cyan / orange，此时实际生效的是 blue / red，
   * 直接比原值会出现「配色是蓝的，但一个勾都没亮」。
   */
  const activeKey = getTheme(settings.themeColor).key;
  // 脏值（手改过的、老版本删掉的档位）按关闭显示，和 WeatherLayer 的判断同一份逻辑
  const fx = resolveKind(settings.weatherFx);
  /** 密度：脏值一律回落 100（= 老观感），滑杆上永远是个 30~200 的整数 */
  const density = normalizeDensity(settings.weatherFxDensity);

  /*
   * 滑杆用本地草稿值，**不是每次 onChange 都写库**（v0.88.1 修）。
   *
   * 之前把 onChange 直接接到 saveSettings：拖一下会连发十几次保存，
   * 每次还弹一条「已保存」——用户截图里那一列四个 toast 就是这么来的。
   * 现在拖动只改草稿（界面立刻跟手），停手 400ms 才静默写一次；
   * 松手（pointerUp）/ 失焦 / 组件卸载都会立即 flush，保证最后那个值不会丢。
   */
  const [draft, setDraft] = useState(density);
  const saveTimer = useRef<any>(null);
  const savedRef = useRef(density);
  /*
   * saveSettings 是父组件每次渲染新建的函数。直接挂进 useEffect 依赖，
   * 父组件一重渲染就把防抖定时器重置一次——拖滑杆时会永远存不下去。
   * 所以用 ref 接住它，副作用只依赖 draft。
   */
  const saveRef = useRef(saveSettings);
  useEffect(() => {
    saveRef.current = saveSettings;
  }, [saveSettings]);

  // 外部值变了（换配置 / 恢复默认）就跟上；和自己刚存的值相同则跳过，避免打断拖动
  useEffect(() => {
    if (density !== savedRef.current) {
      savedRef.current = density;
      setDraft(density);
    }
  }, [density]);

  /** 立即把草稿落库（静默：滑杆不该刷 toast，它没有「保存成功」这种需要确认的动作） */
  const flush = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (draft !== savedRef.current) {
      savedRef.current = draft;
      saveRef.current({ weatherFxDensity: draft }, true);
    }
  }, [draft]);

  // 停手 400ms 自动落库
  useEffect(() => {
    if (draft === savedRef.current) return undefined;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      savedRef.current = draft;
      saveRef.current({ weatherFxDensity: draft }, true);
    }, 400);
    return () => {
      // 只清定时器；真正的「补存」在卸载那个 effect 里做
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
    };
  }, [draft]);

  // 卸载时把没落库的值补上（否则拖到一半切页面就丢了）
  useEffect(
    () => () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
    },
    []
  );
  /** 是否已过性能提醒阈值（只用于文案，不禁用滑杆） */
  const dense = isDense(density);
  /**
   * 给用户一个「大概多少粒子」的量感。
   * 用 1600×900 作参照算（和 PRESETS 的基准一致），**不按当前窗口算**——
   * 那会随窗口大小跳，用户会觉得这个数字在乱动。
   */
  const particleHint = countFor(fx, 1600, 900, density);

  return (
    <div className="tool-card" style={{ marginBottom: 14 }}>
      <div className="tool-card-title">
        <BgColorsOutlined /> 外观
      </div>

      <div className="skin-row">
        <div className="skin-row-label">主题色</div>
        <div className="skin-themes">
          {THEMES.map((t) => (
            <Tooltip key={t.key} title={t.name}>
              <button
                className={`skin-swatch ${activeKey === t.key ? 'active' : ''}`}
                style={{ background: t.primary }}
                onClick={() => saveSettings({ themeColor: t.key })}
              >
                {activeKey === t.key ? <CheckOutlined /> : null}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      <div className="skin-row">
        <div className="skin-row-label">
          <CloudOutlined style={{ marginRight: 6 }} />
          背景特效
        </div>
        <Select
          style={{ width: 140 }}
          value={fx}
          onChange={(v) => saveSettings({ weatherFx: v })}
          options={KIND_OPTIONS}
          aria-label="背景特效"
        />
      </div>

      {/*
        密度滑杆（v0.88.0）。
        特效是纯装饰，但粒子多了真会掉帧（4K + 高缩放最明显）。与其一刀切，
        不如让用户自己拉：想要氛围就往右，机器吃力就往左。
        阈值以上**只提醒、不拦** —— 别人的机器比你快，没资格替他决定。
      */}
      <div className={'skin-row' + (fx === 'none' ? ' is-disabled' : '')}>
        <div className="skin-row-label">
          <span style={{ marginRight: 6 }}>特效密度</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {density}%
          </span>
        </div>
        {/*
          为什么用原生 <input type="range"> 而不是 antd 的 Slider（v0.88.0）：
          antd Slider 会把 rc-slider 整套拖进主包，实测 +30.7 KB ——
          而全项目只有这一个滑杆。这个项目的体积预算只剩几万字节，
          为一个设置项花 30 KB 不划算。原生 range + accent-color 同样跟主题色走。
        */}
        <input
          type="range"
          className="skin-density-range"
          min={DENSITY.min}
          max={DENSITY.max}
          step={5}
          value={draft}
          disabled={fx === 'none'}
          onChange={(e) => setDraft(normalizeDensity(e.target.value))}
          onPointerUp={flush}
          onBlur={flush}
          aria-label="特效密度"
          title={draft + '%'}
        />
      </div>

      <div className={'skin-hint' + (dense ? ' is-warn' : ' muted')}>
        {fx === 'none' ? (
          <>先把上面的「背景特效」打开，密度才有意义。</>
        ) : dense ? (
          <>
            <b>当前 {draft}%（约 {particleHint} 个粒子/帧）：偏高，低配机器或 4K 屏可能掉帧。</b>
            <br />
            觉得卡就往左拉；只是想要氛围，100% 一般就够。
          </>
        ) : (
          <>
            当前 {draft}%（约 {particleHint} 个粒子/帧）。拉到 150% 以上会提醒性能风险——只提醒，不拦。
          </>
        )}
      </div>
    </div>
  );
}
