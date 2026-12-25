import React from 'react';
import { Tag, Tooltip } from 'antd';

/**
 * 整条用例的「通过」标签：列表标题前和详情抽屉标题共用同一个。
 * 沿用「环境」标签的灰/绿两态，灰=未标记、绿=已标记；点击是切换，不是只读徽章。
 * 忙碌时保留当前颜色并变淡，忽略重复点击；键盘 Enter / 空格等同点击。
 */
export default function CasePassTag({
  passed,
  busy,
  onToggle
}: {
  passed: boolean;
  busy?: boolean;
  onToggle: () => void;
}) {
  const tip = busy
    ? '正在保存这条用例的状态…'
    : passed
      ? '已标记通过；点一下撤销整条的通过状态'
      : '未标记通过；点一下把这条用例标为通过（所有预期结果一起勾上）';
  const fire = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!busy) onToggle();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onToggle();
    }
  };
  return (
    <Tooltip title={tip}>
      <Tag
        color={passed ? 'green' : 'default'}
        className={'case-pass-tag ' + (passed ? 'case-pass-tag-on' : 'case-pass-tag-off') + (busy ? ' case-pass-tag-busy' : '')}
        role="button"
        tabIndex={0}
        aria-pressed={passed}
        aria-busy={busy ? true : undefined}
        aria-label={(passed ? '已通过：' : '标记通过：') + tip}
        onClick={fire}
        onKeyDown={onKey}
      >
        通过
      </Tag>
    </Tooltip>
  );
}
