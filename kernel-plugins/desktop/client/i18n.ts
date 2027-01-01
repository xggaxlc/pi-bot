import { createPluginI18n } from 'pi-bot/client';

export type DesktopLocale = 'zh-Hans' | 'zh-Hant' | 'en';

export interface DesktopCopy {
  title: string;
  openLabel: string;
  closeLabel: string;
  description: string;
  errorTitle: string;
  canvasAria: string;
  connecting: string;
  connError: string;
  disconnected: string;
  reconnect: string;
  dismiss: string;
  pausedTitle: string;
  pausedDesc: string;
  resumeConn: string;
  checkingEnv: string;
  statusError: string;
  retry: string;
  unsupported: string;
  serviceStopped: string;
  sharingOff: string;
  startServiceHint: string;
  startBtn: string;
  recheckBtn: string;
  setupTitle: string;
  setupDesc: string;
  depsTitle: string;
  depInstalled: string;
  depMissing: string;
  installAutoBtn: string;
  installAutoHint: string;
  sudoHint: string;
  cmdRecommended: string;
  copyInstallAria: string;
  cmdApt: string;
  copyAptAria: string;
  copy: string;
  copied: string;
  copyFailed: string;
  copyFailedHint: string;
  installLog: string;
  installing: string;
  installSuccess: string;
  installFailed: string;
  waitingLog: string;
  qualHd: string;
  qualSaver: string;
  quickTextPh: string;
  quickTextAria: string;
  sendTextAria: string;
  sendBtn: string;
  qualityAria: string;
  refreshHint: string;
  refreshAria: string;
  exitFsHint: string;
  enterFsHint: string;
  exitFsBtn: string;
  enterFsBtn: string;
  restartHint: string;
  restartBtn: string;
  stopHint: string;
  stopBtn: string;
  collapseHint: string;
  collapseBtn: string;
  badgePaused: string;
  badgeConnected: string;
  badgeConnecting: string;
  badgeError: string;
  badgeChecking: string;
  badgeUnsupported: string;
  badgeNotInstalled: string;
  badgeRunning: string;
  badgeStopped: string;
  errStatus: string;
  errConn: string;
  errStart: string;
  errRestart: string;
  errStop: string;
  errSetup: string;
}

const COPY: Record<DesktopLocale, DesktopCopy> = {
  'zh-Hans': {
    title: '电脑桌面',
    openLabel: '打开电脑桌面',
    closeLabel: '收起电脑桌面',
    description: '显示或收起内置远程电脑桌面面板',
    errorTitle: '电脑桌面面板加载异常',
    canvasAria: '远程电脑桌面画面',
    connecting: '正在连接桌面画面…',
    connError: '桌面连接异常',
    disconnected: '桌面连接已断开',
    reconnect: '重新连接',
    dismiss: '关闭',
    pausedTitle: '后台省流已暂停画面传输',
    pausedDesc: '当前页面长时间处于后台，已自动断开桌面流以避免产生流量消耗。',
    resumeConn: '恢复连接',
    checkingEnv: '正在检测桌面环境…',
    statusError: '无法获取桌面状态',
    retry: '重试',
    unsupported: '当前系统暂不支持内置桌面',
    serviceStopped: '远程桌面服务已停止',
    sharingOff: '远程屏幕共享未开启',
    startServiceHint: '请先启动桌面服务后再连接。',
    startBtn: '启动桌面',
    recheckBtn: '重新检测',
    setupTitle: '尚未安装虚拟桌面组件',
    setupDesc: '安装轻量级 Xvnc 与桌面环境后，即可直接在网页中查看与操作远程桌面。',
    depsTitle: '系统依赖检查',
    depInstalled: '已安装',
    depMissing: '缺失',
    installAutoBtn: '一键自动安装桌面组件',
    installAutoHint: '安装完成后将自动进入桌面',
    sudoHint: '当前账号未配置免密 sudo，请在服务器终端运行下方命令安装桌面组件：',
    cmdRecommended: '推荐命令',
    copyInstallAria: '复制安装命令',
    cmdApt: '等效 apt 命令参考',
    copyAptAria: '复制 apt 命令',
    copy: '复制',
    copied: '已复制',
    copyFailed: '复制失败',
    copyFailedHint: '浏览器没让写剪贴板，请手动选中上面的内容复制',
    installLog: '安装日志',
    installing: '正在安装…',
    installSuccess: '安装完成',
    installFailed: '安装失败',
    waitingLog: '等待安装输出…',
    qualHd: '高清',
    qualSaver: '省流',
    quickTextPh: '发送文字到电脑…',
    quickTextAria: '发送文字到电脑',
    sendTextAria: '发送文字',
    sendBtn: '发送',
    qualityAria: '桌面画质切换',
    refreshHint: '强制刷新整屏画面',
    refreshAria: '刷新画面',
    exitFsHint: '退出全屏',
    enterFsHint: '全屏显示',
    exitFsBtn: '退出全屏',
    enterFsBtn: '全屏',
    restartHint: '重启远程桌面服务',
    restartBtn: '重启桌面',
    stopHint: '停止远程桌面进程',
    stopBtn: '停止桌面',
    collapseHint: '收起并省流断开',
    collapseBtn: '收起',
    badgePaused: '已省流暂停',
    badgeConnected: '已连接',
    badgeConnecting: '连接中…',
    badgeError: '连接异常',
    badgeChecking: '检测中…',
    badgeUnsupported: '不支持',
    badgeNotInstalled: '未安装',
    badgeRunning: '运行中',
    badgeStopped: '未启动',
    errStatus: '获取桌面状态失败',
    errConn: '桌面画面连接失败',
    errStart: '启动桌面失败',
    errRestart: '重启桌面失败',
    errStop: '停止桌面失败',
    errSetup: '自动安装桌面组件失败',
  },
  'zh-Hant': {
    title: '電腦桌面',
    openLabel: '開啟電腦桌面',
    closeLabel: '收合電腦桌面',
    description: '顯示或收起內建遠端電腦桌面面板',
    errorTitle: '電腦桌面面板載入異常',
    canvasAria: '遠端電腦桌面畫面',
    connecting: '正在連線桌面畫面…',
    connError: '桌面連線異常',
    disconnected: '桌面連線已中斷',
    reconnect: '重新連線',
    dismiss: '關閉',
    pausedTitle: '背景省流已暫停畫面傳輸',
    pausedDesc: '目前頁面長時間處於背景，已自動中斷桌面串流以避免消耗流量。',
    resumeConn: '恢復連線',
    checkingEnv: '正在偵測桌面環境…',
    statusError: '無法取得桌面狀態',
    retry: '重試',
    unsupported: '目前系統暫不支援內建桌面',
    serviceStopped: '遠端桌面服務已停止',
    sharingOff: '遠端螢幕共享未開啟',
    startServiceHint: '請先啟動桌面服務後再連線。',
    startBtn: '啟動桌面',
    recheckBtn: '重新偵測',
    setupTitle: '尚未安裝虛擬桌面元件',
    setupDesc: '安裝輕量級 Xvnc 與桌面環境後，即可直接在網頁中檢視與操作遠端桌面。',
    depsTitle: '系統相依性檢查',
    depInstalled: '已安裝',
    depMissing: '缺少',
    installAutoBtn: '一鍵自動安裝桌面元件',
    installAutoHint: '安裝完成後將自動進入桌面',
    sudoHint: '目前帳號未設定免密 sudo，請在伺服器終端執行下方指令安裝桌面元件：',
    cmdRecommended: '推薦指令',
    copyInstallAria: '複製安裝指令',
    cmdApt: '等效 apt 指令參考',
    copyAptAria: '複製 apt 指令',
    copy: '複製',
    copied: '已複製',
    copyFailed: '複製失敗',
    copyFailedHint: '瀏覽器未允許寫入剪貼簿，請手動選取上面的內容複製',
    installLog: '安裝日誌',
    installing: '正在安裝…',
    installSuccess: '安裝完成',
    installFailed: '安裝失敗',
    waitingLog: '等待安裝輸出…',
    qualHd: '高畫質',
    qualSaver: '省流',
    quickTextPh: '發送文字至電腦…',
    quickTextAria: '發送文字至電腦',
    sendTextAria: '發送文字',
    sendBtn: '發送',
    qualityAria: '桌面畫質切換',
    refreshHint: '強制重新整理整屏畫面',
    refreshAria: '重新整理畫面',
    exitFsHint: '退出全螢幕',
    enterFsHint: '全螢幕顯示',
    exitFsBtn: '退出全螢幕',
    enterFsBtn: '全螢幕',
    restartHint: '重啟遠端桌面服務',
    restartBtn: '重啟桌面',
    stopHint: '停止遠端桌面程序',
    stopBtn: '停止桌面',
    collapseHint: '收起並省流中斷',
    collapseBtn: '收起',
    badgePaused: '已省流暫停',
    badgeConnected: '已連線',
    badgeConnecting: '連線中…',
    badgeError: '連線異常',
    badgeChecking: '偵測中…',
    badgeUnsupported: '不支援',
    badgeNotInstalled: '未安裝',
    badgeRunning: '執行中',
    badgeStopped: '未啟動',
    errStatus: '取得桌面狀態失敗',
    errConn: '桌面畫面連線失敗',
    errStart: '啟動桌面失敗',
    errRestart: '重啟桌面失敗',
    errStop: '停止桌面失敗',
    errSetup: '自動安裝桌面元件失敗',
  },
  en: {
    title: 'Desktop',
    openLabel: 'Open Desktop',
    closeLabel: 'Hide Desktop',
    description: 'Show or hide the built-in remote desktop panel',
    errorTitle: 'Failed to load Remote Desktop panel',
    canvasAria: 'Remote desktop screen',
    connecting: 'Connecting desktop…',
    connError: 'Desktop connection error',
    disconnected: 'Desktop disconnected',
    reconnect: 'Reconnect',
    dismiss: 'Close',
    pausedTitle: 'Stream paused in background to save data',
    pausedDesc: 'Page stayed in background too long, so desktop stream paused automatically.',
    resumeConn: 'Resume connection',
    checkingEnv: 'Checking desktop environment…',
    statusError: 'Failed to get desktop status',
    retry: 'Retry',
    unsupported: 'Built-in desktop not supported on this OS',
    serviceStopped: 'Remote desktop service stopped',
    sharingOff: 'Remote screen sharing disabled',
    startServiceHint: 'Start desktop service before connecting.',
    startBtn: 'Start desktop',
    recheckBtn: 'Recheck',
    setupTitle: 'Virtual desktop components not installed',
    setupDesc: 'Install lightweight Xvnc and desktop components to view and control the remote desktop here.',
    depsTitle: 'Dependency check',
    depInstalled: 'Installed',
    depMissing: 'Missing',
    installAutoBtn: 'One-click install',
    installAutoHint: 'Enters desktop automatically after install',
    sudoHint: 'Passwordless sudo unavailable; run this command on the server:',
    cmdRecommended: 'Recommended command',
    copyInstallAria: 'Copy install command',
    cmdApt: 'Equivalent apt command',
    copyAptAria: 'Copy apt command',
    copy: 'Copy',
    copied: 'Copied',
    copyFailed: 'Copy failed',
    copyFailedHint: 'Your browser blocked clipboard access — select the text above and copy it manually',
    installLog: 'Install log',
    installing: 'Installing…',
    installSuccess: 'Installed',
    installFailed: 'Failed',
    waitingLog: 'Waiting for install output…',
    qualHd: 'HD',
    qualSaver: 'Saver',
    quickTextPh: 'Type text to send…',
    quickTextAria: 'Send text to desktop',
    sendTextAria: 'Send text',
    sendBtn: 'Send',
    qualityAria: 'Switch desktop quality',
    refreshHint: 'Force refresh screen',
    refreshAria: 'Refresh screen',
    exitFsHint: 'Exit fullscreen',
    enterFsHint: 'Fullscreen',
    exitFsBtn: 'Exit FS',
    enterFsBtn: 'Fullscreen',
    restartHint: 'Restart remote desktop',
    restartBtn: 'Restart',
    stopHint: 'Stop remote desktop',
    stopBtn: 'Stop',
    collapseHint: 'Collapse & disconnect to save data',
    collapseBtn: 'Collapse',
    badgePaused: 'Paused',
    badgeConnected: 'Connected',
    badgeConnecting: 'Connecting…',
    badgeError: 'Error',
    badgeChecking: 'Checking…',
    badgeUnsupported: 'Unsupported',
    badgeNotInstalled: 'Not installed',
    badgeRunning: 'Running',
    badgeStopped: 'Stopped',
    errStatus: 'Failed to fetch desktop status',
    errConn: 'Desktop stream connection failed',
    errStart: 'Failed to start desktop',
    errRestart: 'Failed to restart desktop',
    errStop: 'Failed to stop desktop',
    errSetup: 'Failed to install desktop components',
  },
};

export function resolveDesktopLocale(locale?: string): DesktopLocale {
  const raw =
    locale ??
    (typeof document !== 'undefined' ? document.documentElement?.lang : undefined) ??
    'zh-Hans';
  const norm = raw.trim().toLowerCase();
  if (norm === 'en' || norm.startsWith('en-')) return 'en';
  if (norm === 'zh-hant' || norm === 'zh-tw' || norm === 'zh-hk' || norm === 'zh-mo') {
    return 'zh-Hant';
  }
  return 'zh-Hans';
}

const desktopI18n = createPluginI18n<keyof DesktopCopy>(COPY);
const DESKTOP_COPY_KEYS = Object.keys(COPY['zh-Hans']) as Array<keyof DesktopCopy>;
function buildDesktopCopy(locale: DesktopLocale): DesktopCopy {
  const out = {} as DesktopCopy;
  for (const key of DESKTOP_COPY_KEYS) {
    out[key] = desktopI18n.t(key, undefined, locale);
  }
  return out;
}
const DESKTOP_COPY_CACHE: Record<DesktopLocale, DesktopCopy> = {
  'zh-Hans': buildDesktopCopy('zh-Hans'),
  'zh-Hant': buildDesktopCopy('zh-Hant'),
  en: buildDesktopCopy('en'),
};

export function getDesktopCopy(locale?: string): DesktopCopy {
  return DESKTOP_COPY_CACHE[resolveDesktopLocale(locale)];
}
