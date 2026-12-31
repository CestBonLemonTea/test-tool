import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Select, Input, InputNumber, Modal, Tag, Popconfirm, Space, Alert, Switch, Segmented, Progress, Tooltip } from 'antd';
import {
  LockOutlined,
  FolderOpenOutlined,
  DownloadOutlined,
  UploadOutlined,
  SaveOutlined,
  KeyOutlined,
  DeleteOutlined,
  TagOutlined,
  HistoryOutlined,
  DatabaseOutlined,
  DashboardOutlined,
  CheckCircleOutlined,
  WarningOutlined,
  BookOutlined,
  FileTextOutlined,
  CloudDownloadOutlined,
  ReloadOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { fmtTime } from '../utils';
import { createDebouncedSaver, DebouncedSaver } from '../utils/debounceMap';
import {
  subscribeUpdateStore,
  getUpdateSnapshot,
  checkForUpdate,
  startUpdateDownload,
  cancelUpdateDownload,
  installReadyUpdate
} from '../features/update/updateStore';

/** 字节数 → 人类可读（1.2 MB / 850 KB） */
const fmtBytes = (n: number) => {
  if (!n || n <= 0) return '0 B';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
};

/**
 * 库体积提醒线（100 MB）。
 *
 * 为什么是 100 MB：sql.js 是纯内存库，每次保存都要全量导出 + 重写整个库
 * （见 electron/store.js 顶部「写库前的字节闸」那段）。100 MB 时一次保存已经是
 * 几百毫秒的同步阻塞，用户开始感觉「点一下保存要等一下」。到这个量级就该提醒清理了。
 */
const DB_WARN_BYTES = 100 * 1024 * 1024;

/** 速度 → MB/s */
const fmtSpeed = (bps: number) => {
  if (!bps || bps <= 0) return '';
  if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
  return Math.round(bps / 1024) + ' KB/s';
};

/** 剩余秒数 → 1分20秒 */
const fmtEta = (sec: number) => {
  if (!sec || sec <= 0) return '';
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
};
import OptionEditor from '../components/OptionEditor';
import EnvCard from '../components/EnvCard';
import SkinCard from '../components/SkinCard';
import AiAccessCard from '../components/AiAccessCard';
import { DIALOG_W } from '../dialogWidth';

type Props = {
  boot: any;
  onChanged: () => void;
};

/**
 * 设置页的分区表（v0.91.2）。
 * 抽成模块级常量：导航渲染和滚动高亮必须是**同一份**清单，
 * 否则改一处漏一处，就会出现「点得到但不高亮」的项。
 */
const SETTINGS_SECTIONS = [
  // 6 个分组（原来是 10 个，太散）
  { id: 'sec-dirs', label: '目录配置' },
  { id: 'sec-env', label: '开发环境' },
  { id: 'sec-ai', label: 'AI 接入' },
  { id: 'sec-skin', label: '外观' },
  { id: 'sec-behavior', label: '行为与安全' },
  { id: 'sec-data', label: '数据与备份' },
  { id: 'sec-about', label: '关于' }
];

export default function SettingsPage({ boot, onChanged }: Props) {
  /** 当前看到（或刚点过）的分区；滚动时由下面的 scroll spy 更新 */
  const [activeSec, setActiveSec] = useState(SETTINGS_SECTIONS[0].id);

  /*
   * 滚动高亮（v0.91.2）。用 scroll 监听而不是 IntersectionObserver：
   * 这里要的是「最后一个顶到导航下沿的节」，是个**顺序**判断，
   * observer 只能告诉你某个元素进了/出了视口，判断当前节还得自己再排一次序。
   *
   * rAF 节流：scroll 事件在触控板上一次能发几十个，直接 setState 会拖慢滚动。
   */
  React.useEffect(() => {
    const scroller = document.querySelector('.main') as HTMLElement | null;
    if (!scroller) return;
    let raf = 0;
    const calc = () => {
      raf = 0;
      const navEl = document.querySelector('.settings-nav') as HTMLElement | null;
      const navH = navEl ? navEl.getBoundingClientRect().height : 40;
      // 判定线：导航下沿再往下 24px（留一点缓冲，免得刚滚到就被判成下一节）
      const line = scroller.getBoundingClientRect().top + navH + 24;
      let cur = SETTINGS_SECTIONS[0].id;
      for (const s of SETTINGS_SECTIONS) {
        const el = document.getElementById(s.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= line) cur = s.id;
      }
      // 滚到底时强制亮最后一项：「关于」那节太短，顶不到判定线
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8) {
        cur = SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1].id;
      }
      setActiveSec(cur);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(calc);
    };
    calc();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  const [info, setInfo] = useState<any>(null);
  const [backups, setBackups] = useState<any[]>([]);
  const [pinOpen, setPinOpen] = useState(false);
  const [oldPin, setOldPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [pinBusy, setPinBusy] = useState(false);
  /**
   * 「移除密码」独立一套状态，**绝不复用 oldPin**。
   *
   * 用户复现过的问题：设置密码 → 移除密码 → 直接报「密码不对」。
   * 根因是移除按钮原来是个 Popconfirm（不弹输入框），却拿设置弹窗的 oldPin 去调
   * clearPin —— 而 oldPin 在设置成功后就被清空了，等于每次都在用空密码验证。
   * 现在移除走独立 Modal + 独立 state，输入框里输入什么就是什么。
   */
  const [clearPinOpen, setClearPinOpen] = useState(false);
  const [clearPinValue, setClearPinValue] = useState('');
  const [clearPinBusy, setClearPinBusy] = useState(false);
  /** 最近一次工作区推导的提示（边输边存是静默的，靠这行字让人看见结果） */
  const [dirSyncTip, setDirSyncTip] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [casesDir, setCasesDir] = useState('');
  const [jmxDir, setJmxDir] = useState('');
  const [jmeterPath, setJmeterPath] = useState('');
  const [jmeterVersion, setJmeterVersion] = useState('');
  const [reportDir, setReportDir] = useState('');
  const [allureDir, setAllureDir] = useState('');
  const [projectDir, setProjectDir] = useState('');
  /** 示例数据：条数 + 清除中 */
  const [demoCount, setDemoCount] = useState(0);
  const [demoBusy, setDemoBusy] = useState(false);
  const [kbDir, setKbDir] = useState('');
  const [notesDir, setNotesDir] = useState('');

  /*
   * 应用内更新：状态住在模块级 store，不随设置页卸载。
   * 这里只订阅；切去其他页面后主进程继续下载，模块仍接收进度，回来直接看到最新进度/完成态。
   */
  const updateSnap = useSyncExternalStore(subscribeUpdateStore, getUpdateSnapshot, getUpdateSnapshot);
  const updateState = updateSnap.state;
  const updateInfo = updateSnap.info;
  const updatePct = updateSnap.pct;
  const updateSpeed = updateSnap.speed;
  const updateEta = updateSnap.eta;
  const updateConns = updateSnap.conns;
  const updateReceived = updateSnap.received;
  const updateTotal = updateSnap.total;
  const updateError = updateSnap.error;
  const updating = updateState === 'checking';
  /** 更新包缓存概况（目录、大小、待安装包）；下载状态变化后刷新 */
  const [updateCache, setUpdateCache] = useState<any>(null);
  const [cleaningCache, setCleaningCache] = useState(false);
  const refreshUpdateCache = async () => {
    try {
      const r = await api.updateCacheInfo();
      if (r && r.ok) setUpdateCache(r);
    } catch (e) {
      /* 读不到缓存概况不影响更新卡片其他操作 */
    }
  };
  useEffect(() => {
    refreshUpdateCache();
  }, [updateState]);
  const [clearTarget, setClearTarget] = useState<string | undefined>(undefined);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearCountdown, setClearCountdown] = useState(0);
  const [clearBusy, setClearBusy] = useState(false);
  // 选中的 .db 待确认恢复（整库覆盖是破坏性操作）
  const [dbConfirm, setDbConfirm] = useState<any>(null);
  const [restoring, setRestoring] = useState('');

  const settings = boot.settings || {};

  /**
   * 目录输入框的「边输边存」（8 个目录字段共用这个入口，但**每个字段各有各的计时器**）。
   *
   * 为什么不用 onBlur（踩坑 #100）：
   *   用户填完目录直接点侧栏切页面时，blur 不一定触发，
   *   或者触发了但保存还没完成，回来就变空了。
   *   所以改成输入后 600ms 自动静默保存。
   *
   * 为什么必须每字段独立计时（踩坑 #100 第二次，v0.42.1 修）：
   *   原来 8 个字段共用一个 useRef 计时器，每次输入都先清掉上一个计时器。
   *   在「用例目录」敲完 600ms 内去改「压测目录」，前一个字段的计时器就被清掉了，
   *   那个 key 的值永远不落库，界面上一点提示都没有 ——
   *   这就是「填了目录切页面再回来变空」的真正原因。
   *   现在按字段存计时器（实现见 utils/debounceMap.ts），互不干扰。
   */
  const dirSaverRef = useRef<DebouncedSaver | null>(null);
  /** 已经发出、但服务端回执还没确认的输入：防止旧 settings 把用户正在输入的字洗掉 */
  const dirSentRef = useRef<Map<string, string>>(new Map());
  const dirSaver =
    dirSaverRef.current ||
    (dirSaverRef.current = createDebouncedSaver((patch) => {
      const key = Object.keys(patch)[0];
      if (key) dirSentRef.current.set(key, patch[key]);
      // 静默保存：不弹 toast，否则输入框每停一下就刷一条「已保存」
      saveSettings(patch, true);
    }, 600));

  /** 目录输入的防抖保存入口（保留原来的调用写法：saveDirDebounced('casesDir', 值)） */
  const saveDirDebounced = (key: string, value: string) => {
    dirSaver.save(key, value);
  };

  /** 立刻发出所有还没落库的目录（切页面 / 关窗口 / 窗口失焦时兜底用） */
  const flushAllDirs = () => {
    dirSaver.flushAll();
  };

  /**
   * 卸载（切到别的页面）时必须立刻落库：
   * 600ms 还没到就切页面的话，计时器会随组件一起消失，刚输入的目录就丢了。
   */
  useEffect(() => {
    return () => {
      flushAllDirs();
    };
    // dirSaver 存在 ref 里，整个生命周期只有一份实例，故意不写依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 兜底：关窗口 / 页面隐藏 / 窗口失焦都先落库，不给「丢了还没提示」留口子 */
  useEffect(() => {
    const flush = () => flushAllDirs();
    const onVisibility = () => {
      // 只切到后台才 flush；切回前台不用多存一次
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    window.addEventListener('blur', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('blur', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * settings 回执回来了，能不能拿它覆盖输入框。
   *
   * 有待保存（还没发出）或已发出但服务端还没确认的输入时不覆盖：
   * 否则「保存 A 字段」触发的 onChanged 刷新，会把用户正在输入的 B 字段洗回旧值，
   * 表现出来就是「一边填一边被清空」，和 P0 是同一类「静默丢输入」。
   */
  const canSyncDir = (key: string, saved: string) => {
    if (dirSaver.hasPending(key)) return false;
    const sent = dirSentRef.current.get(key);
    if (sent === undefined) return true;
    if (sent === (saved || '')) {
      // 服务端已经回执了这个值，之后可以正常同步
      dirSentRef.current.delete(key);
      return true;
    }
    return false;
  };

  /**
   * 目录类设置的初始化。
   *
   * 踩坑 #100：原来这里漏了 workspaceDir / allureDir / projectDir ——
   * 它们从来没被赋过值，所以「填完切换页面再回来就变空」
   * （组件重挂载时 state 回到初始的空串）。
   *
   * 以后加新目录字段，只要往这里补一行 + 依赖数组补一项。
   *
   * 每行都套 canSyncDir：正在输入 / 刚保存还没回执的字段不覆盖，
   * 否则「保存 A 触发刷新」会把正在输入的 B 洗回旧值（v0.42.1 P0 的同类问题）。
   */
  useEffect(() => {
    if (canSyncDir('workspaceDir', settings.workspaceDir)) setWorkspaceDir(settings.workspaceDir || '');
    if (canSyncDir('casesDir', settings.casesDir)) setCasesDir(settings.casesDir || '');
    if (canSyncDir('jmxDir', settings.jmxDir)) setJmxDir(settings.jmxDir || '');
    if (canSyncDir('jmeterPath', settings.jmeterPath)) setJmeterPath(settings.jmeterPath || '');
    if (canSyncDir('reportDir', settings.reportDir)) setReportDir(settings.reportDir || '');
    if (canSyncDir('allureDir', settings.allureDir)) setAllureDir(settings.allureDir || '');
    if (canSyncDir('kbDir', settings.kbDir)) setKbDir(settings.kbDir || '');
    if (canSyncDir('notesDir', settings.notesDir)) setNotesDir(settings.notesDir || '');
    if (canSyncDir('projectDir', settings.projectDir)) setProjectDir(settings.projectDir || '');
  }, [
    settings.workspaceDir,
    settings.casesDir,
    settings.jmxDir,
    settings.jmeterPath,
    settings.reportDir,
    settings.allureDir,
    settings.kbDir,
    settings.notesDir,
    settings.projectDir
  ]);

  /** 检查更新 */
  const doCheckUpdate = async (force?: boolean) => {
    try {
      const res = await checkForUpdate(!!force);
      if (!res || !res.ok) {
        toast((res && res.message) || '检查更新失败', 'error');
        return;
      }
      if (res.hasNew) {
        /*
         * v0.73.1：完整性拿不到就别只说「发现新版本」。
         *
         * 用户的真实遭遇：检查更新提示有新版本，点下载却报
         * 「没有拿到官方 latest.yml 的 sha512」，看着像平台坏了。
         * 真正原因是**取 latest.yml 失败**——它的下载地址会 302 到
         * release-assets.githubusercontent.com，那个域名在部分网络下不可达
         * （而 github.com 可达，所以「能检查到新版本」）。
         *
         * 所以这里把原因直接说出来，并且说明「可以手动下」。
         */
        if (res.integrity && !res.integrity.ok) {
          toast('发现新版本 v' + res.latest + '，但更新校验文件取不到：' + (res.integrity.message || '未知原因'), 'warning');
        } else {
          toast(res.cached ? `发现新版本 v${res.latest}（缓存）` : `发现新版本 v${res.latest}`);
        }
      } else {
        toast(res.cached ? '已是最新版本（缓存）' : '已是最新版本');
      }
    } catch (e: any) {
      toast('检查更新失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /** 下载安装包 */
  const doDownloadUpdate = async () => {
    const res = await startUpdateDownload();
    if (!res || res.busy) return;
    if (res.ok) {
      toast('下载完成');
    } else if (res.cancelled) {
      toast('已取消下载（这次没有下完，重试会从头下载）');
    } else if (res.integrity) {
      toast('拿不到校验文件，已停止下载：' + (res.message || '未知原因'), 'error');
    } else {
      toast((res && res.message) || '下载失败', 'error');
    }
  };

  /** 取消下载 */
  const doCancelDownload = async () => {
    try {
      await cancelUpdateDownload((text) => toast(text));
    } catch (e: any) {
      toast('取消失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /** 安装：确认后启动安装器，程序自己退出 */
  const doInstallUpdate = () => {
    Modal.confirm({
      title: '安装新版本',
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.8 }}>
          <div>点确认后程序会退出，随后出现一个更新小窗，静默完成安装并自动打开新版本。</div>
          <div style={{ marginTop: 8, color: 'var(--muted)' }}>
            小窗开始安装前可能弹出 UAC 确认框，点「是」即可；安装阶段不用再点下一步。
            <br />
            你的数据（密码库、用例、笔记）不受影响。
          </div>
        </div>
      ),
      okText: '退出并安装',
      cancelText: '稍后',
      onOk: async () => {
        try {
          const res = await installReadyUpdate();
          if (!res || !res.ok) {
            toast((res && res.message) || '启动安装器失败', 'error');
          }
          // 成功时程序会自己退出，这里不用做别的
        } catch (e: any) {
          toast('启动安装器失败：' + (e && e.message ? e.message : e), 'error');
        }
      }
    });
  };

  /** 打开更新包下载目录（固定为系统临时目录下的 test-tool-update） */
  const doOpenUpdateDir = async () => {
    try {
      const r = await api.updateOpenDir();
      if (!r || !r.ok) toast((r && r.message) || '打开更新缓存目录失败', 'error');
    } catch (e: any) {
      toast('打开更新缓存目录失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /** 清理更新缓存：下载中拒绝；已校验通过、待安装的那一个包保留 */
  const doCleanUpdateCache = async () => {
    if (cleaningCache) return;
    setCleaningCache(true);
    try {
      const r = await api.updateCleanup();
      if (!r) return;
      if (r.busy) {
        toast('正在下载更新，暂时不能清理缓存；请等下载结束或先取消下载', 'warning');
        return;
      }
      await refreshUpdateCache();
      const removedN = (r.removed || []).length;
      const skippedN = (r.skipped || []).length;
      if (skippedN) {
        toast(`已清理 ${removedN} 个文件，释放 ${fmtBytes(r.freedBytes || 0)}；${skippedN} 个文件正被占用，已跳过`, 'warning');
      } else if (removedN) {
        toast(`已清理 ${removedN} 个缓存文件，释放 ${fmtBytes(r.freedBytes || 0)}`);
      } else if ((r.kept || []).length) {
        toast('当前待安装的更新包已保留，没有其他缓存可清理');
      } else {
        toast('更新缓存已经是空的');
      }
    } catch (e: any) {
      toast('清理更新缓存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setCleaningCache(false);
    }
  };

  const doPickNotesDir = async () => {    try {
      const res = await api.notesPickDir();
      if (res && res.ok) {
        setNotesDir(res.dir || '');
        toast('笔记目录已更新');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doPickKbDir = async () => {
    try {
      const res = await api.kbPickDir();
      if (res && res.ok) {
        setKbDir(res.dir || '');
        toast('知识库目录已更新');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /* ---------- 示例数据 ---------- */
  const refreshDemoCount = async () => {
    try {
      const res = await api.demoCount();
      setDemoCount(res && res.ok ? Number(res.count) || 0 : 0);
    } catch (e) {
      setDemoCount(0);
    }
  };

  const doClearDemo = async () => {
    setDemoBusy(true);
    try {
      const res = await api.demoClear();
      if (!res.ok) {
        toast(res.message || '清除失败', 'error');
        return;
      }
      toast(`已清除 ${res.removed} 条示例数据`);
      setDemoCount(0);
      onChanged();
    } catch (e: any) {
      toast('清除失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setDemoBusy(false);
    }
  };

  /* 目录输入框的「边输边存」见文件前面的 dirSaver / saveDirDebounced（每字段独立计时器） */

  /** 选工作区目录（通用选择器） */
  const doPickWorkspaceDir = async () => {
    try {
      const res = await api.pickDir({ title: '选择工作区目录' });
      if (res && res.ok) {
        setWorkspaceDir(res.dir || '');
        // 静默保存：保存本身不弹「已保存」，这里要说的是推导结果
        const saved = await saveSettings({ workspaceDir: res.dir || '' }, true);
        if (!saved) return; // 保存失败已经 toast 过了
        toast(dirSyncText(saved.dirSync) || '工作区已设置，子目录会自动推导');
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /** 选项目代码目录 */
  const doPickProjectDir = async () => {
    try {
      const res = await api.pickDir({ title: '选择项目代码目录' });
      if (res && res.ok) {
        setProjectDir(res.dir || '');
        saveSettings({ projectDir: res.dir || '' });
        toast('项目目录已更新');
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doPickAllureDir = async () => {
    try {
      const res = await api.allurePickDir();
      if (res && res.ok) {
        setAllureDir(res.dir || '');
        saveSettings({ allureDir: res.dir || '' });
        toast('Allure 报告目录已更新');
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doPickReportDir = async () => {
    try {
      const res = await api.reportPickDir();
      if (res && res.ok) {
        setReportDir(res.dir || '');
        toast('压测报告目录已更新');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doPickJmxDir = async () => {
    try {
      const res = await api.jmxPickDir();
      if (res && res.ok) {
        setJmxDir(res.dir || '');
        toast('压测脚本目录已更新');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doPickJmeter = async () => {
    try {
      const res = await api.jmxPickJmeter();
      if (res && res.ok) {
        setJmeterPath(res.path || '');
        setJmeterVersion(res.version || '');
        toast(res.version ? `已找到 JMeter ${res.version}` : '已设置路径');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  // 确认按钮 3 秒后才能点：破坏性操作不做「点一下就到手」
  useEffect(() => {
    if (!clearOpen) {
      setClearCountdown(0);
      return;
    }
    setClearCountdown(3);
    const timer = setInterval(() => setClearCountdown((c) => (c > 0 ? c - 1 : 0)), 1000);
    return () => clearInterval(timer);
  }, [clearOpen]);

  const doPickCasesDir = async () => {
    try {
      const res = await api.casePickDir();
      if (res && res.ok) {
        setCasesDir(res.dir || '');
        toast('用例目录已更新');
        onChanged();
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const refreshInfo = () => {
    api.info().then(setInfo).catch(() => {});
    api.backups().then(setBackups).catch(() => {});
  };

  useEffect(() => {
    refreshInfo();
  }, []);

  /**
   * 被拒字段的提示文案。
   *
   * 后端的 message 已经带「「Maven 启动脚本」指向的文件不存在：…」这种完整说法，
   * 所以这里不再拼一遍字段名，只补「未保存」的结论和错误码（code 方便对着日志查）。
   * 多项一起被拒时逐条列出来，别糊成「部分字段未保存」——
   * 用户得知道是哪几个框里的值没进去，才知道要改哪儿。
   */
  const rejectedText = (list: any[]): string => {
    const parts = list.map((r) => {
      const why = r && r.message ? String(r.message) : '这一项没通过校验';
      const code = r && r.code ? '（' + r.code + '）' : '';
      return why + code;
    });
    return (list.length > 1 ? list.length + ' 项设置没有保存：' : '这项设置没有保存：') + parts.join('；');
  };

  /**
   * 工作区推导结果的提示文案。
   *
   * @param sync settings:set 回执里的 dirSync：
   *             { derived: 重算的字段, kept: 保留的用户值, created: 新建的目录,
   *               failed: 建失败的目录, skipped: 没有工作区根所以没建的, rootReady }
   */
  const dirSyncText = (sync: any): string => {
    if (!sync) return '';
    const derived = Array.isArray(sync.derived) ? sync.derived.length : 0;
    const created = Array.isArray(sync.created) ? sync.created.length : 0;
    const failed = Array.isArray(sync.failed) ? sync.failed.length : 0;
    const skipped = Number(sync.skipped) || 0;
    if (!derived) return '工作区已设置，子目录都保持你显式填的路径';
    const parts = sync.workspaceDir
      ? [`已设置工作区，${derived} 个子目录已自动推导`]
      : [`已清空工作区，${derived} 个子目录回到留空状态`];
    if (created) parts.push(`并创建了 ${created} 个目录`);
    else if (skipped) parts.push(`但工作区目录当前不存在，${skipped} 个目录暂未创建`);
    if (failed) parts.push(`但有 ${failed} 个目录创建失败（权限不足？）`);
    return parts.join('，');
  };

  /**
   * 保存设置。
   *
   * @param patch   要改的字段
   * @param silent  静默（不弹 toast）——给 debounce 自动保存用。
   *                不加这个的话，输入框每敲一下都会刷一条 toast。
   *                「被拒」的提示不受 silent 影响：静默指的是不夸"已保存"，
   *                不是把失败也咽下去（不然用户以为存上了）。
   * @returns       后端回执（settings:set 的返回值，改工作区时带 dirSync）；失败返回 null
   */
  const saveSettings = async (patch: any, silent = false): Promise<any> => {
    try {
      const res = await api.saveSettings(patch);
      /*
       * 被拒的键（jmeterPath / pythonPath / mvnPath / javaHome 四个可执行路径，
       * 以及 workspaceDir / casesDir 等 8 个目录类设置）：
       * 后端一个字都没写、保留旧值，回执里带 rejected: [{key, code, message}]。
       * 原来这里不看回执，一律 toast「已保存」—— 键没存进去却报成功，就是谎报。
       * 现在改成警告级并把「哪一项、为什么、错误码」说全；
       * 同时 onChanged() 会把界面刷回后端实际值（输入框是受控的），
       * 不会继续显示用户刚输入的、其实没生效的坏值。
       */
      const rejected = res && Array.isArray(res.rejected) ? res.rejected : [];
      if (rejected.length) {
        toast(rejectedText(rejected), 'warning');
      }
      const tip = dirSyncText(res && res.dirSync);
      if (tip) setDirSyncTip(tip);
      // 改工作区时说的是「推导/建目录」的结果，比其他字段的「已保存」有用得多
      if (!silent && !rejected.length) toast(tip || '已保存');
      onChanged();
      return res;
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
      return null;
    }
  };

  /** 打开「设置 / 修改密码」弹窗：先把上次残留的输入清干净，避免复用脏值 */
  const openPinModal = () => {
    setOldPin('');
    setNewPin('');
    setPinBusy(false);
    setPinOpen(true);
  };

  /** 打开「移除密码」弹窗：独立 state，和修改密码的 oldPin 互不影响 */
  const openClearPinModal = () => {
    setClearPinValue('');
    setClearPinBusy(false);
    setClearPinOpen(true);
  };

  /**
   * 设置 / 修改密码。
   *
   * 两种场景分开校验（用户报过「只输原密码、不输新密码，报错但原密码留在了框里」）：
   *   - 已设密码 → 必须填原密码（且后端也会验）；
   *   - 未设密码 → 不显示也不要原密码，传空串。
   */
  const doSetPin = async () => {
    const needOld = !!settings.hasPin;
    if (needOld && !oldPin.trim()) {
      toast('请输入原密码', 'error');
      return;
    }
    if (newPin.length < 4) {
      toast('密码至少 4 位', 'error');
      return;
    }
    setPinBusy(true);
    try {
      const res = await api.setPin(needOld ? oldPin : '', newPin);
      if (res && res.ok) {
        toast(needOld ? '密码已修改' : '密码已设置');
        setPinOpen(false);
        setOldPin('');
        setNewPin('');
        onChanged();
      } else {
        toast((res && res.message) || '设置失败', 'error');
      }
    } catch (e: any) {
      toast('设置失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setPinBusy(false);
    }
  };

  /**
   * 移除密码：用弹窗里输入的当前密码（clearPinValue），不再借用 oldPin。
   * 之前移除按钮是个不弹框的 Popconfirm，oldPin 早被清空 → 每次都是「密码不对」。
   */
  const doClearPin = async () => {
    if (!clearPinValue) {
      toast('请输入当前密码', 'error');
      return;
    }
    setClearPinBusy(true);
    try {
      const res = await api.clearPin(clearPinValue);
      if (res && res.ok) {
        toast('密码已移除');
        setClearPinOpen(false);
        setClearPinValue('');
        onChanged();
      } else {
        toast((res && res.message) || '密码不对', 'error');
      }
    } catch (e: any) {
      toast('移除失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setClearPinBusy(false);
    }
  };

  const doBackup = async () => {
    const res = await api.backupNow();
    if (res && res.file) {
      toast('已备份：' + res.file.split(/[\\/]/).pop());
      refreshInfo();
    } else {
      toast('备份失败', 'error');
    }
  };

  const doExport = async (includeSecrets: boolean) => {
    try {
      const res = await api.exportData(includeSecrets);
      if (res && res.ok) {
        const masked = Number(res.maskedFields) || 0;
        if (res.containsSecrets) {
          // 含明文导出不脱敏，回执必须说实话（普通导出才有 maskedFields）
          toast(`已导出 ${res.count} 条（含明文密码，未做脱敏，请勿外发）`, 'warning');
        } else {
          const maskedNote = masked > 0 ? `，其中 ${masked} 个字段已脱敏` : '（未命中需脱敏字段）';
          toast(`已导出 ${res.count} 条${maskedNote}`);
        }
      } else if (res && res.message) toast(res.message, 'error');
    } catch (e: any) {
      toast('导出失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doImport = async () => {
    try {
      const res = await api.importData();
      if (res && res.ok) {
        const extra = res.links ? `，关联 ${res.links} 条` : '';
        toast(`导入 ${res.imported} 条${res.skipped ? `，跳过 ${res.skipped} 条` : ''}${extra}`);
        onChanged();
      } else if (res && res.needConfirm) {
        // 选的是 .db：整库覆盖，先让用户确认
        setDbConfirm(res);
      } else if (res && res.message) {
        toast(res.message, 'error');
      }
    } catch (e: any) {
      toast('导入失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doRestore = async (file: string, confirm = false) => {
    setRestoring(file);
    try {
      const res = await api.restoreBackup(file, confirm);
      if (res && res.ok) {
        toast(`已恢复整库（${res.recordCount} 条记录）`);
        setDbConfirm(null);
        refreshInfo();
        onChanged();
      } else if (res && res.needConfirm) {
        /*
         * v1.3.8：后端要「二次确认」（NEED_CONFIRM）。
         *
         * 只对**备份目录之外**的 .db 触发（他自己的备份列表那条路后端直接放行）。
         * 这种文件可能是别人拷来的、来路不明的 —— 覆盖整库之前必须让用户明确知道
         * 「你要用这个文件替换掉现有的 N 条记录」。
         *
         * 用 window.confirm 而不是 Popconfirm：它要展示 recordCount / fromVersion
         * 这类动态文案，调用点在这儿（不在 JSX）没有现成的 Modal 可挂。
         */
        const lines = [
          '这份备份不在你的备份目录里（可能是别处拷来的）。',
          '继续会用它**覆盖**当前整个数据库' +
            (res.recordCount ? '，恢复后是 ' + res.recordCount + ' 条记录' : '') +
            (res.fromVersion ? '（结构 v' + res.fromVersion + '）' : '') + '',
          '',
          '确定要继续吗？'
        ];
        if (!window.confirm(lines.join('\n'))) {
          setRestoring('');
          return;
        }
        /* 带上 confirm:true 再调一次 —— 后端就认这个 */
        setRestoring('');
        await doRestore(file, true);
        return;
      } else {
        toast((res && res.message) || '恢复失败', 'error');
      }
    } catch (e: any) {
      toast('恢复失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setRestoring('');
    }
  };

  const doExportDb = async () => {
    try {
      const res = await api.exportDb();
      if (res && res.ok) toast(`已导出整库 ${(res.bytes / 1024).toFixed(1)} KB`);
      else if (res && res.message) toast(res.message, 'error');
    } catch (e: any) {
      toast('导出失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const backupBytes = backups.reduce((sum, b) => sum + (Number(b.size) || 0), 0);

  const doClearData = async () => {
    if (!clearTarget || clearCountdown > 0 || clearBusy) return;
    const target = clearTarget;
    setClearBusy(true);
    try {
      const res = await api.clearData(target);
      if (res && res.ok) {
        if (target === 'backups') {
          toast(res.removed ? `已清除 ${res.removed} 个备份文件` : '没有可清除的备份文件');
        } else {
          const files = Array.isArray(res.removed) && res.removed.length ? res.removed.join('、') : 'data.db';
          toast(`已重置本地数据（删除 ${files}）`);
        }
        setClearOpen(false);
        setClearTarget(undefined);
        refreshInfo();
        if (target === 'local') onChanged();
      } else {
        toast((res && res.message) || '清除失败', 'error');
      }
    } catch (e: any) {
      toast('清除失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setClearBusy(false);
    }
  };

  return (
    <div className="settings-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">设置</h1>
          <div className="page-desc">目录、环境、外观、行为、数据</div>
        </div>
      </div>

      {/*
        侧边快速导航（v0.91.2）。
        两件事以前没有：
          ① 滚动时不知道自己看到的是哪一节 —— 现在跟着滚动高亮当前节（scroll spy）；
          ② 点击只滚过去、不留痕迹 —— 现在点了立刻点亮，滑动时也持续跟着。
        判定规则：以「导航条下沿 + 24px」为判定线，取最后一个顶到这根线以上的小节。
        滚到底时强制亮最后一项（「关于」那节很短，不足以把线顶上去）。
      */}
      <nav className="settings-nav" aria-label="设置分区">
        {SETTINGS_SECTIONS.map((it) => (
          <a
            key={it.id}
            className={'settings-nav-item' + (activeSec === it.id ? ' is-active' : '')}
            aria-current={activeSec === it.id ? 'true' : undefined}
            onClick={(e) => {
              e.preventDefault();
              const el = document.getElementById(it.id);
              if (!el) return;
              // 点了就先亮，不等滚动结束（否则有一瞬间「点了没反应」）
              setActiveSec(it.id);
              // 手动算滚动位置：scrollIntoView 会被 sticky 导航挡住
              const scroller = document.querySelector('.main') as HTMLElement | null;
              if (!scroller) {
                el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                return;
              }
              const navEl = document.querySelector('.settings-nav') as HTMLElement | null;
              const navH = (navEl ? navEl.getBoundingClientRect().height : 40) + 12;
              const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - navH;
              scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
            }}
            href={`#${it.id}`}
          >
            {it.label}
          </a>
        ))}
      </nav>

      <div id="sec-dirs" className="tool-card" style={{ marginBottom: 14 }}>
        <div className="tool-card-title">
          <FolderOpenOutlined /> 目录配置
        </div>
        <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
          这里全是<b>只读索引</b>：平台只扫描，不修改、不复制你的文件。
        </div>

        {/* ===== 1 级：工作区 ===== */}
        <div className="dir-level-1">
          <div className="dir-level-badge">1 级</div>
          <div className="dir-row" style={{ borderTop: 'none' }}>
            <div className="dir-row-label">工作区目录</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={workspaceDir}
              placeholder="例如 D:\\你的工作区（配这一个，下面 7 个自动推导）"
              onChange={(e) => {
                setWorkspaceDir(e.target.value);
                saveDirDebounced('workspaceDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickWorkspaceDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">
            配了工作区后，下面的子目录<b>留空就自动用</b>「工作区/子目录名」——通常你只需要配这一个
          </div>
          {/* 推导结果（边输边存是静默的，这里让人看得见「到底推了几个、建了几个」） */}
          {dirSyncTip ? (
            <div className="dir-row-hint" style={{ color: 'var(--success-text)' }}>
              <CheckCircleOutlined /> {dirSyncTip}
            </div>
          ) : null}
        </div>

        {/* ===== 2 级：子目录 ===== */}
        <div className="dir-level-2">
          <div className="dir-level-badge">2 级</div>
          <div className="dir-level-title muted">子目录（留空 = 用工作区下的默认名）</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">测试用例</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={casesDir}
              placeholder="留空 → 工作区/test_cases"
              onChange={(e) => {
                setCasesDir(e.target.value);
                saveDirDebounced('casesDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickCasesDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">测试用例页：索引 markdown 用例</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">压测脚本</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={jmxDir}
              placeholder="留空 → 工作区/jmx"
              onChange={(e) => {
                setJmxDir(e.target.value);
                saveDirDebounced('jmxDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickJmxDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">压测脚本页：索引 .jmx 脚本</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">压测报告</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={reportDir}
              placeholder="留空 → 工作区/jmx/TestResult"
              onChange={(e) => {
                setReportDir(e.target.value);
                saveDirDebounced('reportDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickReportDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">「测试执行 → 导入压测报告」默认扫这里</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">Allure 报告</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={allureDir}
              placeholder="留空 → 不推导（通常指向项目里的 allure-results）"
              onChange={(e) => {
                setAllureDir(e.target.value);
                saveDirDebounced('allureDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickAllureDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">「报告分析」打开时递归找 allure-results</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">知识库</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={kbDir}
              placeholder="留空 → 工作区/知识库"
              onChange={(e) => {
                setKbDir(e.target.value);
                saveDirDebounced('kbDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickKbDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">知识库页：索引 markdown，跳过 _archive / _review</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">测试笔记</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={notesDir}
              placeholder="留空 → 工作区/notes"
              onChange={(e) => {
                setNotesDir(e.target.value);
                saveDirDebounced('notesDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickNotesDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted">测试笔记页：用 Typora 改，平台只读</div>
          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">项目代码</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              value={projectDir}
              placeholder="留空 → 工作区/Project"
              onChange={(e) => {
                setProjectDir(e.target.value);
                saveDirDebounced('projectDir', e.target.value);
              }}
            />
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doPickProjectDir}>
              选择…
            </Button>
          </div>
          <div className="dir-row-hint muted"><b>代码体检 / 代码调试</b> 默认扫这里（可临时改单个页面的扫描目录）</div>
        </div>
      </div>

      <div id="sec-env">
        <EnvCard saveSettings={saveSettings} settings={settings} />
      </div>

      {/* AI 接入：默认关闭，关着时平台不发任何网络请求（与 MCP 互不影响） */}
      <AiAccessCard />

      <div id="sec-skin">
        <SkinCard saveSettings={saveSettings} settings={settings} />
      </div>



      <div id="sec-behavior">
      <div className="tool-card" style={{ marginBottom: 14 }}>
        <div className="tool-card-title">
          <TagOutlined /> 选项配置
        </div>
        <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
          「环境」「标签」的下拉项都在这里维护，保存后新增和编辑表单立即生效。
          <br />
          接口模块 / 页面项目已经搬回各自的功能页：「接口记录」或「页面元素」右上角 <b>⋯</b> →「管理模块…」/「管理项目…」。
        </div>
        <OptionEditor />
      </div>

      <div className="tool-card" style={{ marginBottom: 14 }}>
        <div className="tool-card-title">
          <LockOutlined /> 安全
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0' }}>
          <div style={{ width: 120 }} className="muted">
            启动 / 锁屏密码
          </div>
          <div style={{ flex: 1 }}>
            {settings.hasPin ? (
              <Tag color="green">已设置</Tag>
            ) : (
              <Tag>未设置</Tag>
            )}
          </div>
          <Space>
            <Button size="small" icon={<KeyOutlined />} onClick={openPinModal}>
              {settings.hasPin ? '修改密码' : '设置密码'}
            </Button>
            {settings.hasPin ? (
              <Button size="small" danger onClick={openClearPinModal}>
                移除
              </Button>
            ) : null}
          </Space>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            闲置自动锁定
          </div>
          <Select
            value={settings.autoLockMinutes || 0}
            onChange={(v) => saveSettings({ autoLockMinutes: v })}
            style={{ width: 160 }}
            options={[
              { value: 1, label: '1 分钟' },
              { value: 5, label: '5 分钟' },
              { value: 10, label: '10 分钟' },
              { value: 30, label: '30 分钟' },
              { value: 0, label: '不自动锁定' }
            ]}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            需要先设置密码
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            复制密码后清空
          </div>
          <Select
            value={settings.clipboardClearSeconds || 0}
            onChange={(v) => saveSettings({ clipboardClearSeconds: v })}
            style={{ width: 160 }}
            options={[
              { value: 15, label: '15 秒' },
              { value: 30, label: '30 秒' },
              { value: 60, label: '60 秒' },
              { value: 120, label: '120 秒' },
              { value: 0, label: '不清空' }
            ]}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            复制的是密码时生效
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            打开网站时带密码
          </div>
          <Switch
            checked={settings.openCopyPassword !== false}
            onChange={(v) => saveSettings({ openCopyPassword: v })}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            浏览器不允许程序直接填表，所以打开的同时把密码放剪贴板，Ctrl+V 即可
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            点关闭按钮时
          </div>
          <Segmented
            size="small"
            value={settings.closeAction === 'quit' ? 'quit' : 'tray'}
            onChange={(v) => saveSettings({ closeAction: String(v) })}
            options={[
              { label: '缩到托盘', value: 'tray' },
              { label: '退出程序', value: 'quit' }
            ]}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            {settings.closeAction === 'quit'
              ? '点 X 直接退出，不会在后台留进程'
              : '点 X 隐藏到托盘（默认），按 Ctrl+Alt+T 或双击托盘图标唤回。注意：托盘时进程仍在后台，装新版前需先从托盘退出' }
          </span>
        </div>

        {/* 待办到期提醒（v1.23.0）：主进程按设定时刻发一条系统通知，只汇总条数；开关 / 时刻实时生效（内核每 30 秒看一次表） */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)', flexWrap: 'wrap' }}>
          <div style={{ width: 120 }} className="muted">
            待办到期提醒
          </div>
          <Switch
            aria-label="待办到期提醒开关"
            checked={settings.todoNotify !== false && settings.todoNotify !== 'false'}
            onChange={(v) => saveSettings({ todoNotify: v })}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            每天
          </span>
          <Input
            type="time"
            aria-label="待办每日提醒时刻"
            value={typeof settings.todoNotifyTime === 'string' && /^\d{2}:\d{2}$/.test(settings.todoNotifyTime) ? settings.todoNotifyTime : '09:30'}
            disabled={settings.todoNotify === false || settings.todoNotify === 'false'}
            onChange={(e) => saveSettings({ todoNotifyTime: e.target.value })}
            style={{ width: 112 }}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            每天到点发一条系统通知，只汇总「今天到期 + 已逾期（未完成）」的条数，不列标题；到点时程序没开、之后启动会补发当天一条（同一天只提醒一次）。另外，填了具体时刻的待办到点时会单独弹一条「待办到点提醒」（带标题，最多晚半分钟；没开则启动后补当天已到点的，同一条只提醒一次）
          </span>
        </div>
        {/* 下班时间（v1.24.0）：待办只选日期没选时刻的默认截止时刻；识别「下班前」也按它 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', flexWrap: 'wrap' }}>
          <div style={{ width: 120 }} className="muted">
            下班时间
          </div>
          <Input
            type="time"
            aria-label="待办下班时间（默认截止时刻）"
            value={typeof settings.todoDayEnd === 'string' && /^\d{2}:\d{2}$/.test(settings.todoDayEnd) ? settings.todoDayEnd : '18:00'}
            onChange={(e) => saveSettings({ todoDayEnd: e.target.value })}
            style={{ width: 112 }}
          />
          <span className="muted" style={{ fontSize: 12 }}>
            待办只设日期、没交代具体时刻时，默认按这个时刻截止（默认 18:00）；识别到「下班前 / 下班之前」也按它算
          </span>
        </div>

        {info && !info.encryptionAvailable ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 10 }}
            message="系统加密不可用，密码字段将无法保存"
            description="v1.3.7 起不再降级为可逆的弱编码 —— DPAPI 不可用时保存敏感字段会直接报错，而不是悄悄弱化。通常是 Windows 凭据服务异常，建议修复后再录入敏感信息。"
          />
        ) : null}
      </div>

      </div>

      <div id="sec-data" className="tool-card" style={{ marginBottom: 14 }}>
        <div className="tool-card-title">
          <SaveOutlined /> 数据与备份
        </div>

        {/* 示例数据 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0 10px' }}>
          <div style={{ width: 120 }} className="muted">
            示例数据
          </div>
          <div style={{ flex: 1 }}>
            {demoCount ? (
              <>
                <Tag color="blue" style={{ marginRight: 6 }}>
                  {demoCount} 条
                </Tag>
                <span className="muted" style={{ fontSize: 12 }}>
                  首次启动写入的示例（带「示例」标签）。看懂后可以清除，不影响你自己的数据。
                </span>
              </>
            ) : (
              <span className="muted" style={{ fontSize: 12 }}>
                没有示例数据（已清除或非首次启动）
              </span>
            )}
          </div>
          <Popconfirm
            title="清除所有示例数据？"
            description="只删带「示例」标签的记录 + 内置的示例项目/报告文件，你自己的数据不受影响。"
            okText="清除"
            cancelText="取消"
            onConfirm={doClearDemo}
            disabled={!demoCount}
          >
            <Button size="small" danger icon={<DeleteOutlined />} loading={demoBusy} disabled={!demoCount}>
              清除示例
            </Button>
          </Popconfirm>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0' }}>
          <div style={{ width: 120 }} className="muted">
            数据目录
          </div>
          <div className="mono" style={{ flex: 1, fontSize: 12, color: 'var(--text-body)', wordBreak: 'break-all' }}>
            {info ? info.dataDir : '-'}
          </div>
          <Button size="small" icon={<FolderOpenOutlined />} onClick={() => api.openDataDir()}>
            打开
          </Button>
        </div>

        {/*
          库体积 / 条数（数据来自 app:info 的 dbStats）。
          为什么要显示这个：库越大，每次保存的整库重写就越慢（sql.js 是纯内存库，
          没有增量写）。以前这是个黑盒 —— 用户只知道「越用越卡」，看不到卡在哪。
          数值是 O(1) 的（PRAGMA page_count × page_size + COUNT(*)），点开设置页没有代价。
        */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            库体积
          </div>
          <div style={{ flex: 1 }} className="muted">
            {info && info.dbStats ? (
              <>
                当前库 <b style={{ color: 'var(--text-body)' }}>{fmtBytes(info.dbStats.bytes)}</b>
                {' / '}
                {Number(info.dbStats.records || 0).toLocaleString()} 条
                {Number(info.dbStats.trash) > 0 ? `（回收站里还有 ${Number(info.dbStats.trash)} 条）` : ''}
                <span style={{ fontSize: 12 }}>　落盘文件 {fmtBytes(info.dbStats.fileBytes)}</span>
              </>
            ) : (
              // 老主进程 / 浏览器预览模式没有 dbStats：和上面「数据目录」一样显示 '-'，不硬编一个 0 骗人
              <span>-</span>
            )}
          </div>
          <Button size="small" icon={<ReloadOutlined />} onClick={refreshInfo}>
            刷新
          </Button>
        </div>
        {info && info.dbStats && Number(info.dbStats.bytes) > DB_WARN_BYTES ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 8 }}
            message="库偏大，建议清理大文本字段"
            description={
              '库越大，每次保存要整库重写的时间越长（这个程序的库是纯内存的，没有增量写）。' +
              '可以先清空回收站；接口记录里超长的 Body / 响应示例也可以换成摘要，完整内容留在报告目录或文件里。'
            }
          />
        ) : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            备份
          </div>
          {/*
            备份保留份数：**一个数管两处** ——
              1. 这里每日自动备份的轮转；
              2. jmx 局部编辑写回时同目录的 .bak 轮转。
            所以文案要写明两处都生效，否则用户改完不知道影响面。
          */}
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }} className="muted">
            <Tooltip title="关了只停止每天自动备份；手动「立即备份」和 JMX 写回前的备份照常">
              <Switch
                size="small"
                checked={settings.autoBackup !== false}
                onChange={(checked) => saveSettings({ autoBackup: checked })}
                aria-label="每日自动备份"
              />
            </Tooltip>
            <span style={{ color: 'var(--text-2)' }}>每日自动备份</span>
            <span>保留最近</span>
            <InputNumber
              size="small"
              min={1}
              max={100}
              step={1}
              precision={0}
              value={settings.backupKeep === undefined ? 10 : settings.backupKeep}
              onChange={(v) => {
                if (v === null || v === undefined) return;
                saveSettings({ backupKeep: v });
              }}
              style={{ width: 70 }}
            />
            <span>份（jmx 写回备份同样按这个数保留）</span>
          </div>
          <Button size="small" onClick={doBackup}>
            立即备份
          </Button>
        </div>

        {backups.length ? (
          <div style={{ marginTop: 6, maxHeight: 180, overflow: 'auto' }}>
            {backups.map((b) => (
              <div
                key={b.name}
                style={{ display: 'flex', gap: 10, padding: '5px 0', fontSize: 12, borderTop: '1px dashed var(--line-soft)' }}
              >
                <span className="mono" style={{ flex: 1 }}>
                  {b.name}
                </span>
                <span className="muted">{(b.size / 1024).toFixed(1)} KB</span>
                <span className="muted" style={{ width: 110, textAlign: 'right' }}>
                  {fmtTime(b.mtime)}
                </span>
                <Popconfirm
                  title="用这份备份恢复？"
                  description="当前数据会被整库覆盖，恢复前会自动给当前库留一份安全备份"
                  okText="恢复"
                  cancelText="取消"
                  onConfirm={() => doRestore(b.name)}
                >
                  <Button size="small" type="link" icon={<HistoryOutlined />} loading={restoring === b.name}>
                    恢复
                  </Button>
                </Popconfirm>
              </div>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '6px 0', borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ width: 120 }} className="muted">
            导入 / 导出
          </div>
          <div style={{ flex: 1 }} className="muted">
            JSON 只导集合记录（含关联和选项），不含用例通过状态、执行明细、AI 配置和 PIN；完整回滚 / 换机用 .db（本机密码需重录）
          </div>
          <Space>
            {/*
              四个按钮差别大，光看文字分不清（用户要求加 hover 提示）：
                导出整库   → .db 数据库文件（整库，含用例通过状态/执行明细/设置，可回滚）
                导出       → JSON（集合记录+关联+选项，不含用例通过状态/执行明细/AI 配置/PIN）
                导出含密码 → JSON + 明文密码（只在本机用）
                导入       → JSON 合并 或 .db 整库覆盖
            */}
            <Tooltip
              title={
                <div style={{ lineHeight: 1.7 }}>
                  <div>导出整个 <b>data.db</b> 数据库文件</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    · 包含所有集合、用例通过状态、执行明细、关联和设置
                    <br />· 用「恢复」能整库回滚到这个状态
                    <br />· 换机器完整搬家用这个；本机密码需重录
                  </div>
                </div>
              }
            >
              <Button size="small" icon={<DatabaseOutlined />} onClick={doExportDb}>
                导出整库
              </Button>
            </Tooltip>

            <Tooltip
              title={
                <div style={{ lineHeight: 1.7 }}>
                  <div>导出所有集合为 <b>JSON</b>（不含密码明文）</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    · 适合分享给别人 / 提交到仓库
                    <br />· 导入时是<b>合并</b>，不会覆盖现有数据
                    <br />· <b>不含</b>用例通过状态、执行明细、AI 配置和 PIN
                    <br />· 需要密码也带走？用右边「导出含密码」
                  </div>
                </div>
              }
            >
              <Button size="small" icon={<DownloadOutlined />} onClick={() => doExport(false)}>
                导出
              </Button>
            </Tooltip>

            <Popconfirm title="导出会包含明文密码，确定？" okText="确定" cancelText="取消" onConfirm={() => doExport(true)}>
              <Tooltip
                title={
                  <div style={{ lineHeight: 1.7 }}>
                    <div>导出所有集合为 <b>JSON + 明文密码</b></div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      · 只在自己机器间搬运用
                      <br />· <b style={{ color: 'var(--danger)' }}>别外发、别进 git</b>
                      <br />· 含 DPAPI 密文解出来的原始密码
                      <br />· 同样不含用例通过状态、执行明细、AI 配置和 PIN
                    </div>
                  </div>
                }
              >
                <Button size="small" icon={<DownloadOutlined />}>
                  导出含密码
                </Button>
              </Tooltip>
            </Popconfirm>

            <Tooltip
              title={
                <div style={{ lineHeight: 1.7 }}>
                  <div>从备份文件恢复数据</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    · <b>JSON</b> → 合并（保留原 id，已有的更新）
                    <br />· <b>.db</b> → 整库覆盖（破坏性，会先弹确认）
                  </div>
                </div>
              }
            >
              <Button size="small" icon={<UploadOutlined />} onClick={doImport}>
                导入
              </Button>
            </Tooltip>
          </Space>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: '10px 0 4px',
            marginTop: 4,
            borderTop: '1px solid var(--line-soft)'
          }}
        >
          <div style={{ width: 120 }} className="muted">
            清除数据
          </div>
          <Select
            value={clearTarget}
            placeholder="选择要清除的内容"
            style={{ width: 340 }}
            onChange={(v) => setClearTarget(v)}
            options={[
              { value: 'backups', label: '本地备份文件' },
              { value: 'local', label: '本地数据文件（删除保存的所有本地测试数据）' }
            ]}
          />
          <Button danger icon={<DeleteOutlined />} disabled={!clearTarget} onClick={() => setClearOpen(true)}>
            清除
          </Button>
        </div>
        <div className="muted" style={{ fontSize: 12, paddingLeft: 134 }}>
          清除不可撤销，操作前请先导出需要保留的数据
        </div>
      </div>

      <div id="sec-about" className="tool-card">
        <div className="tool-card-title">关于</div>
        <div style={{ display: 'flex', gap: 24, fontSize: 13, color: 'var(--text-body)', flexWrap: 'wrap' }}>
          <span>
            版本 <b>{boot.version}</b>
          </span>
          <span>
            存储 <b>SQLite (WASM)</b>
          </span>
          <span>
            数据结构 <b>v{info && info.schemaVersion ? info.schemaVersion : 1}</b>
          </span>
          <span>
            密码字段 <b>{info && info.encryptionAvailable ? 'Windows DPAPI 加密' : '不可用'}</b>
          </span>
          <span className="muted">热键 Ctrl+Alt+T</span>
        </div>

        <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--line-soft)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <Button
              size="small"
              icon={<CloudDownloadOutlined />}
              onClick={() => doCheckUpdate(false)}
              loading={updating}
              disabled={updateState === 'downloading'}
            >
              检查更新
            </Button>
            <Tooltip title="忽略 10 分钟缓存，强制重新检查">
              {/* 只有图标的按钮：Tooltip 的 title 不进无障碍树，读屏只会念「按钮」，
                  所以必须另给 aria-label（内容跟 Tooltip 一致） */}
              <Button
                size="small"
                type="text"
                icon={<ReloadOutlined />}
                aria-label="重新检查更新（忽略缓存）"
                onClick={() => doCheckUpdate(true)}
                disabled={updating || updateState === 'downloading'}
              />
            </Tooltip>
            <Button size="small" icon={<FolderOpenOutlined />} onClick={doOpenUpdateDir}>
              打开下载目录
            </Button>
            <Button size="small" icon={<DeleteOutlined />} loading={cleaningCache} disabled={updateState === 'downloading'} onClick={doCleanUpdateCache}>
              清理更新缓存
            </Button>
            {updateState === 'latest' ? (
              <span className="muted" style={{ fontSize: 12 }}>
                已是最新版本
              </span>
            ) : null}
            {updateState === 'found' && updateInfo ? (
              <span style={{ fontSize: 12, color: 'var(--primary)' }}>
                发现新版本 <b>v{updateInfo.latest}</b>
              </span>
            ) : null}
            {updateState === 'downloading' ? (
              <span className="muted" style={{ fontSize: 12 }}>
                正在下载… {updatePct}%
                {updateSpeed > 0 ? ` · ${fmtSpeed(updateSpeed)}` : ''}
                {updateEta > 0 ? ` · 剩余 ${fmtEta(updateEta)}` : ''}
              </span>
            ) : null}
            {updateState === 'ready' ? (
              <span style={{ fontSize: 12, color: 'var(--success-text)' }}>
                下载完成，可以安装了
              </span>
            ) : null}
            {updateState === 'failed' ? (
              <span style={{ fontSize: 12, color: 'var(--danger)' }}>
                下载失败{updateError ? '：' + updateError : ''}
              </span>
            ) : null}
          </div>

          {updateState === 'downloading' ? (
            <div style={{ marginTop: 10, maxWidth: 460 }}>
              <Progress percent={updatePct} size="small" status="active" />
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {fmtBytes(updateReceived)} / {fmtBytes(updateTotal)}
                {updateConns > 1 ? ` · ${updateConns} 连接` : ''}
                {updateSpeed > 0 ? ` · ${fmtSpeed(updateSpeed)}` : ''}
                {updateEta > 0 ? ` · 剩余 ${fmtEta(updateEta)}` : ''}
              </div>
              <Button size="small" danger style={{ marginTop: 8 }} onClick={doCancelDownload}>
                取消下载
              </Button>
            </div>
          ) : null}

          {updateState === 'found' && updateInfo ? (
            <div style={{ marginTop: 10 }}>
              {/*
                v0.73.1：校验文件拿不到时，在按钮**之前**就说清楚。
                否则用户点下去才失败，且失败原因是二手的（「没有 sha512」）。
              */}
              {updateInfo.integrity && !updateInfo.integrity.ok ? (
                /*
                  --warn-bg / --warn-line 原来在 :root 里没定义，这里靠 fallback 兜白色，
                  跟别处（styles.css / CodegenPage）落到的黄色不是同一个值。
                  :root 补了别名之后就不再需要 fallback。
                */
                <div
                  style={{
                    marginBottom: 8,
                    padding: '8px 10px',
                    background: 'var(--warn-bg)',
                    border: '1px solid var(--warn-line)',
                    borderRadius: 6,
                    fontSize: 12,
                    lineHeight: 1.7,
                    color: 'var(--text-2)'
                  }}
                >
                  <div style={{ marginBottom: 2 }}>
                    ⚠ 取不到官方校验文件，无法校验安装包完整性，不能自动下载：{updateInfo.integrity.message || '未知原因'}
                  </div>
                  <div className="mono" style={{ marginTop: 2, fontSize: 11.5, wordBreak: 'break-all' }}>
                    https://github.com/CestBonLemonTea/test-tool/releases/latest
                  </div>
                </div>
              ) : null}
              {updateInfo.notes ? <div className="update-notes">{updateInfo.notes.slice(0, 600)}</div> : null}
              <Button type="primary" size="small" style={{ marginTop: 8 }} onClick={doDownloadUpdate}>
                下载 v{updateInfo.latest}
              </Button>
            </div>
          ) : null}

          {updateState === 'failed' ? (
            <div style={{ marginTop: 10 }}>
              <Button type="primary" size="small" onClick={doDownloadUpdate}>
                重试下载
              </Button>
            </div>
          ) : null}

          {updateState === 'ready' ? (
            <Button type="primary" size="small" style={{ marginTop: 10 }} onClick={doInstallUpdate}>
              立即安装并重启
            </Button>
          ) : null}

          <div className="update-cache muted" style={{ marginTop: 8, fontSize: 12, lineHeight: 1.7 }}>
            <span className="mono" style={{ wordBreak: 'break-all' }}>
              下载目录：{updateCache && updateCache.dir ? updateCache.dir : '读取中…'}
            </span>
            {updateCache ? (
              <span style={{ marginLeft: 10 }}>
                {updateCache.fileCount > 0
                  ? `现有 ${updateCache.fileCount} 个文件 · ${fmtBytes(updateCache.totalBytes || 0)}${updateCache.installerCount ? ` · 其中 ${updateCache.installerCount} 个安装包` : ''}`
                  : '暂无缓存文件'}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <Modal
        open={pinOpen}
        title={settings.hasPin ? '修改密码' : '设置密码'}
        onCancel={() => {
          setPinOpen(false);
          setOldPin('');
          setNewPin('');
        }}
        onOk={doSetPin}
        okText="确定"
        cancelText="取消"
        confirmLoading={pinBusy}
        width={420}
      >
        {/* 已设密码才要原密码；没设密码时这行根本不显示（原来是条件渲染，语义保留） */}
        {settings.hasPin ? (
          <div style={{ marginBottom: 12 }}>
            <div className="kv-label">原密码</div>
            <Input.Password
              value={oldPin}
              onChange={(e) => setOldPin(e.target.value)}
              autoFocus
              placeholder="请输入当前密码"
            />
          </div>
        ) : null}
        <div>
          <div className="kv-label">新密码（至少 4 位）</div>
          <Input.Password
            value={newPin}
            onChange={(e) => setNewPin(e.target.value)}
            autoFocus={!settings.hasPin}
            onPressEnter={doSetPin}
            placeholder="用于解锁工具，不是 Windows 密码"
          />
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
          忘记密码只能删除数据目录重建，密码只存在本机，不会被上传。
        </div>
      </Modal>

      {/* 移除密码：必须在这里输入当前密码，后端再验一次（不再借用「修改密码」的输入框） */}
      <Modal
        open={clearPinOpen}
        title={<span style={{ color: 'var(--danger)' }}>移除密码</span>}
        onCancel={() => {
          setClearPinOpen(false);
          setClearPinValue('');
        }}
        onOk={doClearPin}
        okText="移除"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={clearPinBusy}
        width={420}
      >
        <Alert
          type="warning"
          showIcon
          message="移除密码后，任何人都能打开这个工具"
          style={{ marginBottom: 12 }}
        />
        <div className="kv-label">当前密码</div>
        <Input.Password
          value={clearPinValue}
          onChange={(e) => setClearPinValue(e.target.value)}
          autoFocus
          placeholder="请输入当前密码"
          onPressEnter={doClearPin}
        />
      </Modal>

      <Modal
        open={clearOpen}
        title={<span style={{ color: 'var(--danger)' }}>确认清除</span>}
        onCancel={() => setClearOpen(false)}
        onOk={doClearData}
        okText={clearCountdown > 0 ? `确认清除（${clearCountdown}s）` : '确认清除'}
        okButtonProps={{ danger: true, disabled: clearCountdown > 0 }}
        cancelText="取消"
        confirmLoading={clearBusy}
        maskClosable={false}
        width={DIALOG_W.sm}
      >
        {clearTarget === 'local' ? (
          <Alert
            type="error"
            showIcon
            message="将删除本地数据文件 data.db"
            description={
              <div style={{ fontSize: 12.5, lineHeight: 1.75 }}>
                里面有：全部记录（网站、测试账号、SQL 片段、接口记录、测试笔记、执行记录）、用例与接口的关联关系、
                以及<b>设置和锁屏密码</b>。删除后会重建一个空库，等于回到首次启动状态，<b>无法通过备份恢复</b>。
              </div>
            }
          />
        ) : (
          <Alert
            type="warning"
            showIcon
            message={`将删除 ${backups.length} 个本地备份文件${
              backupBytes ? `（约 ${(backupBytes / 1024).toFixed(1)} KB）` : ''
            }`}
            description="备份是用来在数据损坏时恢复的。清空后这些历史备份就没了，data.db 本身不受影响。"
          />
        )}
        <div className="muted" style={{ fontSize: 12, marginTop: 12 }}>
          为防手滑，确认按钮 3 秒后才可点击。
        </div>
      </Modal>

      <Modal
        open={!!dbConfirm}
        title={<span style={{ color: 'var(--danger)' }}>整库覆盖确认</span>}
        onCancel={() => setDbConfirm(null)}
        onOk={() => dbConfirm && doRestore(dbConfirm.file)}
        okText="覆盖并恢复"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={!!restoring}
        maskClosable={false}
        width={DIALOG_W.sm}
      >
        <Alert
          type="error"
          showIcon
          message="将用这个文件覆盖当前全部数据"
          description={
            <div style={{ fontSize: 12.5, lineHeight: 1.75 }}>
              {dbConfirm ? (
                <>
                  <div className="mono" style={{ wordBreak: 'break-all', marginBottom: 6 }}>
                    {dbConfirm.file}
                  </div>
                  包含 <b>{dbConfirm.recordCount}</b> 条记录（结构 v{dbConfirm.fromVersion}）。
                  当前数据库会被整库替换，恢复前系统会自动给当前库留一份安全备份。
                </>
              ) : null}
            </div>
          }
        />
        <div className="muted" style={{ fontSize: 12, marginTop: 12 }}>
          想合并数据（而不是覆盖）请用 JSON 导入。
        </div>
      </Modal>
    </div>
  );
}
