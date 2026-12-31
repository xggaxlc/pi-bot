import type { UiLocale } from 'pi-bot/client';
import type { DoctorCategory, InstallJobPhase } from '../shared/types';

export interface CcRemoteCopy {
  tabLabel: string;
  title: string;
  subtitle: string;
  refresh: string;
  loading: string;
  loadError: string;
  copied: string;
  copy: string;
  // Top version status banner
  bannerStatusLabel: string;
  bannerNotInstalledTitle: string;
  bannerNotInstalledDesc: string;
  bannerUnconfiguredTitle: string;
  bannerUnconfiguredDesc: string;
  bannerGoToHostBtn: string;
  bannerUpToDateTitle: string;
  bannerUpToDateDesc: string;
  bannerNeedsSwitchTitle: string;
  bannerNeedsSwitchUnknownTitle: string;
  bannerNeedsSwitchSameOrOlderTitle: string;
  bannerNeedsSwitchDesc: string;
  bannerNeedsSwitchHostMissing: string;
  bannerSwitchBtn: string;
  bannerSwitchingBtn: string;
  bannerSwitchingStatus: string;
  bannerSwitchFailWithActive: string;
  bannerSwitchFailNoActive: string;
  bannerUpdateWithActiveTitle: string;
  bannerUpdateNoAgentTitle: string;
  bannerPinnedMissingTitle: string;
  bannerPinnedMissingNoAgentTitle: string;
  bannerUpdateDesc: string;
  bannerUpdateDescNoAgent: string;
  bannerUpdateInstalling: string;
  bannerCustomTitle: string;
  bannerCustomDesc: string;
  bannerBrokenWithActiveTitle: string;
  bannerBrokenTitle: string;
  bannerBrokenDesc: string;
  bannerUnsupportedDesc: string;
  // Quick switch confirmation
  switchConfirmTitle: string;
  switchConfirmTitleUnknown: string;
  switchConfirmDesc: string;
  switchConfirmDescUnknown: string;
  switchConfirmSshKept: string;
  switchConfirmSshDefault: string;
  switchConfirmDirtyWarn: string;
  switchConfirmBtn: string;
  switchSuccess: string;
  switchSuccessKeptDraft: string;
  // Section 1: Program status & install
  programTitle: string;
  programDesc: string;
  platformLabel: string;
  rosettaNote: string;
  unsupportedPlatform: string;
  pinnedVersionLabel: string;
  installedLabel: string;
  notInstalled: string;
  sizeLabel: string;
  shaLabel: string;
  pathLabel: string;
  archLabel: string;
  statusReady: string;
  statusInstalledNotSwitched: string;
  statusInUse: string;
  statusMissing: string;
  statusNotExec: string;
  statusMismatch: string;
  installBtn: string;
  reinstallBtn: string;
  installingBtn: string;
  cancelInstallBtn: string;
  deleteBinaryBtn: string;
  deleteBinaryInUse: string;
  deleteBinaryConfirmTitle: string;
  deleteBinaryConfirmDesc: string;
  deleteBinaryConfirmBtn: string;
  deleteBinaryFailed: string;
  installPhases: Record<InstallJobPhase, string>;
  // Section 2: Connection config
  configTitle: string;
  configDesc: string;
  sourceLabel: string;
  sourceManaged: string;
  sourceCustom: string;
  customPathLabel: string;
  customPathPlaceholder: string;
  customPathHint: string;
  hostLabel: string;
  hostPlaceholder: string;
  hostHint: string;
  hostErrorEmpty: string;
  hostErrorDash: string;
  hostErrorWhitespace: string;
  sshCmdLabel: string;
  sshCmdPlaceholderNew: string;
  sshCmdPlaceholderKeep: string;
  sshCmdSetBadge: string;
  sshCmdHintNew: string;
  sshCmdHintExisting: string;
  sshCmdClearLabel: string;
  sshCmdClearDesc: string;
  preserveNote: string;
  doctorBtn: string;
  doctorRunning: string;
  saveBtn: string;
  saveConfigBtn: string;
  savingBtn: string;
  saveConfirmTitle: string;
  saveConfirmDesc: string;
  saveConfigConfirmTitle: string;
  saveConfigConfirmDesc: string;
  saveConfirmBtn: string;
  cancelBtn: string;
  saveSuccess: string;
  saveConfigSuccess: string;
  saveSuccessKeptDraft: string;
  refreshKeptDraft: string;
  saveFailed: string;
  doctorFailed: string;
  managedNotReady: string;
  // Section 3: Doctor result
  doctorTitle: string;
  doctorDesc: string;
  doctorEmpty: string;
  doctorTargetLabel: string;
  doctorTargetSshSet: string;
  doctorTargetSshClear: string;
  doctorStaleWarning: string;
  doctorOk: string;
  doctorFail: string;
  doctorCategories: Record<DoctorCategory, string>;
  authStatusLoggedIn: string;
  authStatusLoggedOut: string;
  authStatusUnknown: string;
  authStatusUnknownCmdNote: string;
  // Section 4: Engine status
  engineTitle: string;
  engineDesc: string;
  engineAbsent: string;
  engineEnabled: string;
  engineDisabled: string;
  engineConnected: string;
  engineDisconnected: string;
  engineIdLabel: string;
  engineCommandLabel: string;
  engineArgsLabel: string;
  engineEnvKeysLabel: string;
  engineEnvEmpty: string;
  enginePermLabel: string;
  engineTimeoutLabel: string;
  engineModelLabel: string;
  engineCwdLabel: string;
  engineRemoveBtn: string;
  engineRemoveConfirmTitle: string;
  engineRemoveConfirmDesc: string;
  engineRemoveConfirmBtn: string;
  engineRemoveFailed: string;
  engineRemoved: string;
  boundBotsTitle: string;
}

const ZH: CcRemoteCopy = {
  tabLabel: 'cc-remote',
  title: 'cc-remote 远端智能体',
  subtitle: '在 SSH 远端运行 Claude Code，文件读写与命令仍在当前机器执行。插件只负责安装、配置与自检，会话仍走现有 ACP 链路。',
  refresh: '刷新',
  loading: '正在读取状态…',
  loadError: '无法读取 cc-remote 状态',
  copied: '已复制',
  copy: '复制',
  bannerStatusLabel: '当前版本',
  bannerNotInstalledTitle: '尚未安装 cc-remote',
  bannerNotInstalledDesc: '还没安装平台引用的 {pinned}。先点「安装」，装好后再到第 2 节填 SSH 主机。',
  bannerUnconfiguredTitle: '已安装 {pinned}，还没配置引擎',
  bannerUnconfiguredDesc: '请到下方「2. 连接配置」填写 SSH 主机，自检通过并保存后就能使用。',
  bannerGoToHostBtn: '去填写 SSH 主机',
  bannerUpToDateTitle: '正在使用 {version}（最新）',
  bannerUpToDateDesc: '已经指向平台引用的最新版本，不需要再切换。',
  bannerNeedsSwitchTitle: '正在使用 {active}，新版 {pinned} 已安装，还没切换',
  bannerNeedsSwitchUnknownTitle: '当前引擎还没切换到新版 {pinned}（已安装）',
  bannerNeedsSwitchSameOrOlderTitle: '正在使用 {active}，已安装 {pinned}，还没切换',
  bannerNeedsSwitchDesc: '点「切换到 {pinned}」会沿用已保存的主机 {host}，先自检通过再切换，不用重新填写。',
  bannerNeedsSwitchHostMissing: '已保存的 SSH 主机为空或无效，请先到下方「2. 连接配置」修正并保存。',
  bannerSwitchBtn: '切换到 {pinned}',
  bannerSwitchingBtn: '正在切换…',
  bannerSwitchingStatus: '正在自检并切换到 {pinned}…（自检最多约 55 秒，通过后才会切换）',
  bannerSwitchFailWithActive: '切换失败：{reason}。仍在使用 {active}。',
  bannerSwitchFailNoActive: '切换失败：{reason}。未切换，仍在使用原配置。',
  bannerUpdateWithActiveTitle: '正在使用 {active}，有新版 {pinned} 可安装',
  bannerUpdateNoAgentTitle: '有新版 {pinned} 可安装',
  bannerPinnedMissingTitle: '正在使用 {active}，平台引用 {pinned}（尚未安装）',
  bannerPinnedMissingNoAgentTitle: '平台引用 {pinned}（尚未安装）',
  bannerUpdateDesc: '安装不会自动切换，也不会中断当前会话；装完后再手动点切换。',
  bannerUpdateDescNoAgent: '已安装旧版 {old}，还没配置引擎。装完新版后再到第 2 节填 SSH 主机。',
  bannerUpdateInstalling: '正在安装 {pinned}（{phase}）… 装完不会自动切换。',
  bannerCustomTitle: '正在使用自定义路径：{path}',
  bannerCustomDesc: '手动指定的程序不跟随插件固定版本（{pinned}），不需要切换。',
  bannerBrokenWithActiveTitle: '正在使用 {active}，但 {pinned} 程序文件异常',
  bannerBrokenTitle: '已安装的 {pinned} 程序文件异常',
  bannerBrokenDesc: '请看下方告警，重新安装后再使用或切换。',
  bannerUnsupportedDesc: '暂不支持当前系统或 CPU 架构，可在下方第 2 节改用自定义路径。',
  switchConfirmTitle: '从 {active} 切换到 {pinned}？',
  switchConfirmTitleUnknown: '切换到 {pinned}？',
  switchConfirmDesc: '将从 {active} 切换到 {pinned}，沿用已保存的主机 {host}（{sshNote}）。切换前会先运行自检（最多 45 秒）再查登录状态（最多 10 秒，合计约 55 秒）；自检失败不会改动现有配置。切换成功后，会关闭该引擎正在运行的会话。',
  switchConfirmDescUnknown: '将切换到 {pinned}，沿用已保存的主机 {host}（{sshNote}）。切换前会先运行自检（最多 45 秒）再查登录状态（最多 10 秒，合计约 55 秒）；自检失败不会改动现有配置。切换成功后，会关闭该引擎正在运行的会话。',
  switchConfirmSshKept: '保留现有 CC_REMOTE_SSH',
  switchConfirmSshDefault: '使用默认 ssh',
  switchConfirmDirtyWarn: '检测到第 2 节有未保存的编辑：这次切换只用已保存的配置（主机 {host}），不会保存这些编辑，也不会清空它们。如果想用新填的内容，请先取消，再到第 2 节保存。',
  switchConfirmBtn: '确认自检并切换',
  switchSuccess: '自检通过，已切换到 {pinned}。',
  switchSuccessKeptDraft: '已切换到 {pinned}（沿用已保存的主机 {host}）；第 2 节未保存的编辑已保留，尚未保存。',
  programTitle: '1. 程序状态与安装',
  programDesc: '仅在你点击「安装」时才会从固定版本 release 下载，并校验写死的 SHA-256 哈希。停用或卸载插件不会删除引擎配置。',
  platformLabel: '当前平台',
  rosettaNote: '检测到 Rosetta 转译，将按 arm64 安装原生版本。',
  unsupportedPlatform: '暂不支持当前操作系统或 CPU 架构，可改用下方「自定义路径」。',
  pinnedVersionLabel: '固定版本',
  installedLabel: '已安装程序',
  notInstalled: '尚未安装',
  sizeLabel: '大小',
  shaLabel: 'SHA-256',
  pathLabel: '路径',
  archLabel: '目标架构',
  statusReady: '就绪',
  statusInstalledNotSwitched: '已安装（未切换）',
  statusInUse: '使用中',
  statusMissing: '文件缺失',
  statusNotExec: '不可执行',
  statusMismatch: '架构不符',
  installBtn: '安装',
  reinstallBtn: '重新安装',
  installingBtn: '安装中…',
  cancelInstallBtn: '取消下载',
  deleteBinaryBtn: '删除已装程序',
  deleteBinaryInUse: '当前 acp.json 引擎仍指向此程序，请先切换为自定义路径或移除引擎后再删除。',
  deleteBinaryConfirmTitle: '删除已安装的 cc-remote 程序？',
  deleteBinaryConfirmDesc: '将移除插件数据目录下该版本的程序文件；之后可随时重新安装。',
  deleteBinaryConfirmBtn: '确认删除',
  deleteBinaryFailed: '删除程序失败',
  installPhases: {
    idle: '等待操作',
    downloading: '正在下载…',
    verifying: '正在校验 SHA-256…',
    installing: '正在原子换入…',
    installed: '安装完成',
    cancelled: '已取消安装',
    error: '安装失败',
  },
  configTitle: '2. 连接配置',
  configDesc: '支持配置单个 SSH 远端主机，对应固定引擎 ID：cc-remote。',
  sourceLabel: '程序来源',
  sourceManaged: '插件安装的',
  sourceCustom: '自定义路径',
  customPathLabel: '可执行文件绝对路径',
  customPathPlaceholder: '/usr/local/bin/cc-remote',
  customPathHint: '须为当前机器上的绝对路径。',
  hostLabel: 'SSH 主机（必填）',
  hostPlaceholder: 'devbox 或 user@host',
  hostHint: '端口、密钥、跳板机推荐写在 ~/.ssh/config 中。不能以 "-" 开头，不能含空白或换行。',
  hostErrorEmpty: '请填写 SSH 主机',
  hostErrorDash: 'SSH 主机不能以 "-" 开头',
  hostErrorWhitespace: 'SSH 主机不能包含空白字符或换行',
  sshCmdLabel: 'SSH 命令（可选，CC_REMOTE_SSH）',
  sshCmdPlaceholderNew: 'ssh -p 2222 -i ~/.ssh/id_ed25519',
  sshCmdPlaceholderKeep: '留空保留现有值，输入新值则覆盖',
  sshCmdSetBadge: '已设置 CC_REMOTE_SSH（内核不回显值）',
  sshCmdHintNew: '留空则使用默认 ssh。',
  sshCmdHintExisting: '出于安全策略，现有 CC_REMOTE_SSH 值不会回显；编辑主机时留空可完整保留。',
  sshCmdClearLabel: '保存时清空 CC_REMOTE_SSH',
  sshCmdClearDesc: '勾选后保存将真正删除该环境变量。',
  preserveNote: '检测到已有 cc-remote 引擎条目：保存时仅更新命令路径、--host 参数与 CC_REMOTE_SSH；名称、描述、权限模式、超时、启停状态、默认模型、其他参数和其他环境变量均会原样保留。',
  doctorBtn: '运行自检',
  doctorRunning: '自检中…',
  saveBtn: '保存并切换',
  saveConfigBtn: '保存配置',
  savingBtn: '检查并保存…',
  saveConfirmTitle: '确认检查并切换 cc-remote 配置？',
  saveConfirmDesc: '保存前服务端会先运行 cc-remote doctor（超时 45 秒），通过后再检查登录状态（超时 10 秒，合计不超过 55 秒）；自检失败不会改动现有配置。登录状态仅作提示，不阻止保存。保存成功后会关闭该引擎当前正在运行的会话（现有 ACP 更新行为）。',
  saveConfigConfirmTitle: '确认检查并保存 cc-remote 连接配置？',
  saveConfigConfirmDesc: '这次只更新连接配置，不会更换当前程序版本。保存前服务端会先运行 cc-remote doctor（超时 45 秒），通过后再检查登录状态（超时 10 秒，合计不超过 55 秒）；自检失败不会改动现有配置。登录状态仅作提示，不阻止保存。保存成功后会关闭该引擎当前正在运行的会话。',
  saveConfirmBtn: '开始检查并保存',
  cancelBtn: '取消',
  saveSuccess: '自检通过，已更新 cc-remote 引擎配置。',
  saveConfigSuccess: '自检通过，已保存连接配置（未更换程序版本）。',
  saveSuccessKeptDraft: '已保存提交时的配置（{host}）；保存期间的新编辑已保留，尚未保存。',
  refreshKeptDraft: '已刷新最新状态并同步未修改字段；检测到未保存的本地编辑，已保留未覆盖。',
  saveFailed: '保存失败',
  doctorFailed: '自检请求失败',
  managedNotReady: '请先安装并确认托管版程序状态正常，或切换为自定义路径。',
  doctorTitle: '3. 自检结果',
  doctorDesc: '使用待保存的配置执行 cc-remote --host <host> doctor（超时 45 秒，输出已脱敏），通过后再执行 --cli auth status（超时 10 秒，仅返回登录状态，不回传原始输出）。',
  doctorEmpty: '尚未运行自检。点击上方「运行自检」或保存按钮查看结果。',
  doctorTargetLabel: '自检目标：{target}',
  doctorTargetSshSet: '含未保存 SSH 命令',
  doctorTargetSshClear: '清空 SSH 命令',
  doctorStaleWarning: '当前表单与该自检结果不一致（结果对应「{target}」），请重新运行自检。',
  doctorOk: '通过',
  doctorFail: '失败',
  doctorCategories: {
    ok: 'SSH 与远端 Claude 版本检查通过',
    binary_missing: '程序缺失或不可执行',
    ssh_failed: 'SSH 连接失败',
    claude_missing: '远端未找到 claude 命令',
    claude_outdated: '远端 claude 版本过低，请先在远端执行 claude update',
    timeout: '自检超时（45 秒）',
    unknown: '自检失败，请查看下方输出',
  },
  authStatusLoggedIn: '远端 Claude 已登录',
  authStatusLoggedOut: '远端 Claude 尚未登录。若使用 API key 或第三方服务认证可忽略；否则请在本机终端执行以下命令登录后重试：',
  authStatusUnknown: '未能确认远端 Claude 登录状态（可能为旧版 cc-remote、检查超时或输出无法解析）。这不影响自检通过或保存。',
  authStatusUnknownCmdNote: '若运行时提示未登录，再在本机终端执行：',
  engineTitle: '4. 引擎状态',
  engineDesc: '来自 acp.json 的当前 cc-remote 引擎配置（环境变量仅展示键名，不回显值）。',
  engineAbsent: '尚未在 acp.json 中创建 cc-remote 引擎条目。',
  engineEnabled: '已启用',
  engineDisabled: '已停用',
  engineConnected: '上次探测已连接',
  engineDisconnected: '未探测 / 未连接',
  engineIdLabel: '引擎 ID',
  engineCommandLabel: '命令',
  engineArgsLabel: '参数',
  engineEnvKeysLabel: '环境变量键',
  engineEnvEmpty: '无',
  enginePermLabel: '权限模式',
  engineTimeoutLabel: '超时（秒）',
  engineModelLabel: '默认模型',
  engineCwdLabel: '工作目录',
  engineRemoveBtn: '移除引擎',
  engineRemoveConfirmTitle: '从 acp.json 移除 cc-remote 引擎？',
  engineRemoveConfirmDesc: '如果仍有 Bot 直连绑定此引擎，移除会被拒绝并列出对应 Bot。已安装的程序文件不会被删除。',
  engineRemoveConfirmBtn: '确认移除',
  engineRemoveFailed: '移除引擎失败',
  engineRemoved: '已移除 cc-remote 引擎条目。',
  boundBotsTitle: '仍绑定此引擎的 Bot：',
};

const ZH_HANT: CcRemoteCopy = {
  tabLabel: 'cc-remote',
  title: 'cc-remote 遠端智慧體',
  subtitle: '在 SSH 遠端執行 Claude Code，檔案讀寫與命令仍在目前機器執行。外掛只負責安裝、設定與自檢，工作階段仍走現有 ACP 鏈路。',
  refresh: '重新整理',
  loading: '正在讀取狀態…',
  loadError: '無法讀取 cc-remote 狀態',
  copied: '已複製',
  copy: '複製',
  bannerStatusLabel: '目前版本',
  bannerNotInstalledTitle: '尚未安裝 cc-remote',
  bannerNotInstalledDesc: '還沒安裝平台引用的 {pinned}。先點「安裝」，裝好後再到第 2 節填 SSH 主機。',
  bannerUnconfiguredTitle: '已安裝 {pinned}，還沒設定引擎',
  bannerUnconfiguredDesc: '請到下方「2. 連線設定」填寫 SSH 主機，自檢通過並儲存後就能使用。',
  bannerGoToHostBtn: '去填寫 SSH 主機',
  bannerUpToDateTitle: '正在使用 {version}（最新）',
  bannerUpToDateDesc: '已經指向平台引用的最新版本，不需要再切換。',
  bannerNeedsSwitchTitle: '正在使用 {active}，新版 {pinned} 已安裝，還沒切換',
  bannerNeedsSwitchUnknownTitle: '目前引擎還沒切換到新版 {pinned}（已安裝）',
  bannerNeedsSwitchSameOrOlderTitle: '正在使用 {active}，已安裝 {pinned}，還沒切換',
  bannerNeedsSwitchDesc: '點「切換到 {pinned}」會沿用已儲存的主機 {host}，先自檢通過再切換，不用重新填寫。',
  bannerNeedsSwitchHostMissing: '已儲存的 SSH 主機為空或無效，請先到下方「2. 連線設定」修正並儲存。',
  bannerSwitchBtn: '切換到 {pinned}',
  bannerSwitchingBtn: '正在切換…',
  bannerSwitchingStatus: '正在自檢並切換到 {pinned}…（自檢最多約 55 秒，通過後才會切換）',
  bannerSwitchFailWithActive: '切換失敗：{reason}。仍在使用 {active}。',
  bannerSwitchFailNoActive: '切換失敗：{reason}。未切換，仍在使用原設定。',
  bannerUpdateWithActiveTitle: '正在使用 {active}，有新版 {pinned} 可安裝',
  bannerUpdateNoAgentTitle: '有新版 {pinned} 可安裝',
  bannerPinnedMissingTitle: '正在使用 {active}，平台引用 {pinned}（尚未安裝）',
  bannerPinnedMissingNoAgentTitle: '平台引用 {pinned}（尚未安裝）',
  bannerUpdateDesc: '安裝不會自動切換，也不會中斷目前工作階段；裝完後再手動點切換。',
  bannerUpdateDescNoAgent: '已安裝舊版 {old}，還沒設定引擎。裝完新版後再到第 2 節填 SSH 主機。',
  bannerUpdateInstalling: '正在安裝 {pinned}（{phase}）… 裝完不會自動切換。',
  bannerCustomTitle: '正在使用自訂路徑：{path}',
  bannerCustomDesc: '手動指定的程式不跟隨外掛固定版本（{pinned}），不需要切換。',
  bannerBrokenWithActiveTitle: '正在使用 {active}，但 {pinned} 程式檔案異常',
  bannerBrokenTitle: '已安裝的 {pinned} 程式檔案異常',
  bannerBrokenDesc: '請看下方告警，重新安裝後再使用或切換。',
  bannerUnsupportedDesc: '暫不支援目前系統或 CPU 架構，可在下方第 2 節改用自訂路徑。',
  switchConfirmTitle: '從 {active} 切換到 {pinned}？',
  switchConfirmTitleUnknown: '切換到 {pinned}？',
  switchConfirmDesc: '將從 {active} 切換到 {pinned}，沿用已儲存的主機 {host}（{sshNote}）。切換前會先執行自檢（最多 45 秒）再查登入狀態（最多 10 秒，合計約 55 秒）；自檢失敗不會改動現有設定。切換成功後，會關閉該引擎正在執行的工作階段。',
  switchConfirmDescUnknown: '將切換到 {pinned}，沿用已儲存的主機 {host}（{sshNote}）。切換前會先執行自檢（最多 45 秒）再查登入狀態（最多 10 秒，合計約 55 秒）；自檢失敗不會改動現有設定。切換成功後，會關閉該引擎正在執行的工作階段。',
  switchConfirmSshKept: '保留現有 CC_REMOTE_SSH',
  switchConfirmSshDefault: '使用預設 ssh',
  switchConfirmDirtyWarn: '偵測到第 2 節有未儲存的編輯：這次切換只用已儲存的設定（主機 {host}），不會儲存這些編輯，也不會清空它們。如果想用新填的內容，請先取消，再到第 2 節儲存。',
  switchConfirmBtn: '確認自檢並切換',
  switchSuccess: '自檢通過，已切換到 {pinned}。',
  switchSuccessKeptDraft: '已切換到 {pinned}（沿用已儲存的主機 {host}）；第 2 節未儲存的編輯已保留，尚未儲存。',
  programTitle: '1. 程式狀態與安裝',
  programDesc: '僅在你點擊「安裝」時才會從固定版本 release 下載，並校驗寫死的 SHA-256 雜湊。停用或解除安裝外掛不會刪除引擎設定。',
  platformLabel: '目前平台',
  rosettaNote: '偵測到 Rosetta 轉譯，將按 arm64 安裝原生版本。',
  unsupportedPlatform: '暫不支援目前作業系統或 CPU 架構，可改用下方「自訂路徑」。',
  pinnedVersionLabel: '固定版本',
  installedLabel: '已安裝程式',
  notInstalled: '尚未安裝',
  sizeLabel: '大小',
  shaLabel: 'SHA-256',
  pathLabel: '路徑',
  archLabel: '目標架構',
  statusReady: '就緒',
  statusInstalledNotSwitched: '已安裝（未切換）',
  statusInUse: '使用中',
  statusMissing: '檔案缺失',
  statusNotExec: '不可執行',
  statusMismatch: '架構不符',
  installBtn: '安裝',
  reinstallBtn: '重新安裝',
  installingBtn: '安裝中…',
  cancelInstallBtn: '取消下載',
  deleteBinaryBtn: '刪除已裝程式',
  deleteBinaryInUse: '目前 acp.json 引擎仍指向此程式，請先切換為自訂路徑或移除引擎後再刪除。',
  deleteBinaryConfirmTitle: '刪除已安裝的 cc-remote 程式？',
  deleteBinaryConfirmDesc: '將移除外掛資料目錄下該版本的程式檔案；之後可隨時重新安裝。',
  deleteBinaryConfirmBtn: '確認刪除',
  deleteBinaryFailed: '刪除程式失敗',
  installPhases: {
    idle: '等待操作',
    downloading: '正在下載…',
    verifying: '正在校驗 SHA-256…',
    installing: '正在原子換入…',
    installed: '安裝完成',
    cancelled: '已取消安裝',
    error: '安裝失敗',
  },
  configTitle: '2. 連線設定',
  configDesc: '支援設定單一 SSH 遠端主機，對應固定引擎 ID：cc-remote。',
  sourceLabel: '程式來源',
  sourceManaged: '外掛安裝的',
  sourceCustom: '自訂路徑',
  customPathLabel: '可執行檔絕對路徑',
  customPathPlaceholder: '/usr/local/bin/cc-remote',
  customPathHint: '須為目前機器上的絕對路徑。',
  hostLabel: 'SSH 主機（必填）',
  hostPlaceholder: 'devbox 或 user@host',
  hostHint: '連接埠、金鑰、跳板機建議寫在 ~/.ssh/config 中。不能以 "-" 開頭，不能含空白或換行。',
  hostErrorEmpty: '請填寫 SSH 主機',
  hostErrorDash: 'SSH 主機不能以 "-" 開頭',
  hostErrorWhitespace: 'SSH 主機不能包含空白字元或換行',
  sshCmdLabel: 'SSH 命令（可選，CC_REMOTE_SSH）',
  sshCmdPlaceholderNew: 'ssh -p 2222 -i ~/.ssh/id_ed25519',
  sshCmdPlaceholderKeep: '留空保留現有值，輸入新值則覆蓋',
  sshCmdSetBadge: '已設定 CC_REMOTE_SSH（核心不回顯值）',
  sshCmdHintNew: '留空則使用預設 ssh。',
  sshCmdHintExisting: '出於安全策略，現有 CC_REMOTE_SSH 值不會回顯；編輯主機時留空可完整保留。',
  sshCmdClearLabel: '儲存時清空 CC_REMOTE_SSH',
  sshCmdClearDesc: '勾選後儲存將真正刪除該環境變數。',
  preserveNote: '偵測到已有 cc-remote 引擎條目：儲存時僅更新命令路徑、--host 參數與 CC_REMOTE_SSH；名稱、描述、權限模式、逾時、啟停狀態、預設模型、其他參數和其他環境變數均會原樣保留。',
  doctorBtn: '執行自檢',
  doctorRunning: '自檢中…',
  saveBtn: '儲存並切換',
  saveConfigBtn: '儲存設定',
  savingBtn: '檢查並儲存…',
  saveConfirmTitle: '確認檢查並切換 cc-remote 設定？',
  saveConfirmDesc: '儲存前服務端會先執行 cc-remote doctor（逾時 45 秒），通過後再檢查登入狀態（逾時 10 秒，合計不超過 55 秒）；自檢失敗不會改動現有設定。登入狀態僅作提示，不阻止儲存。儲存成功後會關閉該引擎目前正在執行的工作階段（現有 ACP 更新行為）。',
  saveConfigConfirmTitle: '確認檢查並儲存 cc-remote 連線設定？',
  saveConfigConfirmDesc: '這次只更新連線設定，不會更換目前程式版本。儲存前服務端會先執行 cc-remote doctor（逾時 45 秒），通過後再檢查登入狀態（逾時 10 秒，合計不超過 55 秒）；自檢失敗不會改動現有設定。登入狀態僅作提示，不阻止儲存。儲存成功後會關閉該引擎正在執行的工作階段。',
  saveConfirmBtn: '開始檢查並儲存',
  cancelBtn: '取消',
  saveSuccess: '自檢通過，已更新 cc-remote 引擎設定。',
  saveConfigSuccess: '自檢通過，已儲存連線設定（未更換程式版本）。',
  saveSuccessKeptDraft: '已儲存提交時的設定（{host}）；儲存期間的新編輯已保留，尚未儲存。',
  refreshKeptDraft: '已重新整理最新狀態並同步未修改欄位；偵測到未儲存的本地編輯，已保留未覆蓋。',
  saveFailed: '儲存失敗',
  doctorFailed: '自檢請求失敗',
  managedNotReady: '請先安裝並確認託管版程式狀態正常，或切換為自訂路徑。',
  doctorTitle: '3. 自檢結果',
  doctorDesc: '使用待儲存的設定執行 cc-remote --host <host> doctor（逾時 45 秒，輸出已脫敏），通過後再執行 --cli auth status（逾時 10 秒，僅回傳登入狀態，不回傳原始輸出）。',
  doctorEmpty: '尚未執行自檢。點擊上方「執行自檢」或儲存按鈕查看結果。',
  doctorTargetLabel: '自檢目標：{target}',
  doctorTargetSshSet: '含未儲存 SSH 命令',
  doctorTargetSshClear: '清空 SSH 命令',
  doctorStaleWarning: '目前表單與該自檢結果不一致（結果對應「{target}」），請重新執行自檢。',
  doctorOk: '通過',
  doctorFail: '失敗',
  doctorCategories: {
    ok: 'SSH 與遠端 Claude 版本檢查通過',
    binary_missing: '程式缺失或不可執行',
    ssh_failed: 'SSH 連線失敗',
    claude_missing: '遠端未找到 claude 命令',
    claude_outdated: '遠端 claude 版本過低，請先在遠端執行 claude update',
    timeout: '自檢逾時（45 秒）',
    unknown: '自檢失敗，請查看下方輸出',
  },
  authStatusLoggedIn: '遠端 Claude 已登入',
  authStatusLoggedOut: '遠端 Claude 尚未登入。若使用 API key 或第三方服務認證可忽略；否則請在本機終端機執行以下命令登入後重試：',
  authStatusUnknown: '未能確認遠端 Claude 登入狀態（可能為舊版 cc-remote、檢查逾時或輸出無法解析）。這不影響自檢通過或儲存。',
  authStatusUnknownCmdNote: '若執行時提示未登入，再在本機終端機執行：',
  engineTitle: '4. 引擎狀態',
  engineDesc: '來自 acp.json 的目前 cc-remote 引擎設定（環境變數僅顯示鍵名，不回顯值）。',
  engineAbsent: '尚未在 acp.json 中建立 cc-remote 引擎條目。',
  engineEnabled: '已啟用',
  engineDisabled: '已停用',
  engineConnected: '上次探測已連線',
  engineDisconnected: '未探測 / 未連線',
  engineIdLabel: '引擎 ID',
  engineCommandLabel: '命令',
  engineArgsLabel: '參數',
  engineEnvKeysLabel: '環境變數鍵',
  engineEnvEmpty: '無',
  enginePermLabel: '權限模式',
  engineTimeoutLabel: '逾時（秒）',
  engineModelLabel: '預設模型',
  engineCwdLabel: '工作目錄',
  engineRemoveBtn: '移除引擎',
  engineRemoveConfirmTitle: '從 acp.json 移除 cc-remote 引擎？',
  engineRemoveConfirmDesc: '如果仍有 Bot 直連綁定此引擎，移除會被拒絕並列出對應 Bot。已安裝的程式檔案不會被刪除。',
  engineRemoveConfirmBtn: '確認移除',
  engineRemoveFailed: '移除引擎失敗',
  engineRemoved: '已移除 cc-remote 引擎條目。',
  boundBotsTitle: '仍綁定此引擎的 Bot：',
};

const EN: CcRemoteCopy = {
  tabLabel: 'cc-remote',
  title: 'cc-remote Remote Agent',
  subtitle: 'Run Claude Code on an SSH host while file and command tools stay local. This plugin handles install, config, and doctor checks; sessions use the existing ACP pipeline.',
  refresh: 'Refresh',
  loading: 'Loading status…',
  loadError: 'Failed to load cc-remote status',
  copied: 'Copied',
  copy: 'Copy',
  bannerStatusLabel: 'Current version',
  bannerNotInstalledTitle: 'cc-remote is not installed',
  bannerNotInstalledDesc: 'Pinned version {pinned} is not installed yet. Click "Install" first, then fill in your SSH host in section 2.',
  bannerUnconfiguredTitle: '{pinned} is installed, engine not configured yet',
  bannerUnconfiguredDesc: 'Fill in your SSH host in section 2 below, then check and save to start using it.',
  bannerGoToHostBtn: 'Enter SSH host',
  bannerUpToDateTitle: 'Using {version} (up to date)',
  bannerUpToDateDesc: 'Already pointing at the latest pinned version. No switch needed.',
  bannerNeedsSwitchTitle: 'Using {active}; new version {pinned} is installed and not switched yet',
  bannerNeedsSwitchUnknownTitle: 'Engine is not switched to new version {pinned} yet (installed)',
  bannerNeedsSwitchSameOrOlderTitle: 'Using {active}; {pinned} is installed and not switched yet',
  bannerNeedsSwitchDesc: 'Click "Switch to {pinned}" to reuse saved host {host}. It runs doctor first and only switches if it passes.',
  bannerNeedsSwitchHostMissing: 'The saved SSH host is empty or invalid. Fix and save it in section 2 below.',
  bannerSwitchBtn: 'Switch to {pinned}',
  bannerSwitchingBtn: 'Switching…',
  bannerSwitchingStatus: 'Checking and switching to {pinned}… (up to ~55s; only switches if doctor passes)',
  bannerSwitchFailWithActive: 'Switch failed: {reason}. Still using {active}.',
  bannerSwitchFailNoActive: 'Switch failed: {reason}. Nothing changed; still using the previous config.',
  bannerUpdateWithActiveTitle: 'Using {active}; new version {pinned} is available to install',
  bannerUpdateNoAgentTitle: 'New version {pinned} is available to install',
  bannerPinnedMissingTitle: 'Using {active}; pinned version {pinned} is not installed',
  bannerPinnedMissingNoAgentTitle: 'Pinned version {pinned} is not installed',
  bannerUpdateDesc: 'Installing does not switch automatically or interrupt active sessions. Switch manually after it finishes.',
  bannerUpdateDescNoAgent: 'Older version {old} is installed and no engine is configured yet. Install the new version, then enter your SSH host in section 2.',
  bannerUpdateInstalling: 'Installing {pinned} ({phase})… It will not switch automatically.',
  bannerCustomTitle: 'Using custom path: {path}',
  bannerCustomDesc: 'Custom paths do not follow the plugin pinned version ({pinned}), so no switch is needed.',
  bannerBrokenWithActiveTitle: 'Using {active}, but {pinned} binary is unhealthy',
  bannerBrokenTitle: 'Installed {pinned} binary is unhealthy',
  bannerBrokenDesc: 'Check the warnings below and reinstall before using or switching.',
  bannerUnsupportedDesc: 'This OS/architecture is not supported yet. Use a custom path in section 2 below.',
  switchConfirmTitle: 'Switch from {active} to {pinned}?',
  switchConfirmTitleUnknown: 'Switch to {pinned}?',
  switchConfirmDesc: 'Switch from {active} to {pinned} using saved host {host} ({sshNote}). Doctor runs first (up to 45s), then login status (up to 10s, ~55s total). If doctor fails, your existing config stays untouched. On success, active sessions for this engine will be closed.',
  switchConfirmDescUnknown: 'Switch to {pinned} using saved host {host} ({sshNote}). Doctor runs first (up to 45s), then login status (up to 10s, ~55s total). If doctor fails, your existing config stays untouched. On success, active sessions for this engine will be closed.',
  switchConfirmSshKept: 'keeping existing CC_REMOTE_SSH',
  switchConfirmSshDefault: 'using default ssh',
  switchConfirmDirtyWarn: 'Unsaved edits detected in section 2: this switch uses only the saved config (host {host}). It will not save or discard those edits. Cancel and save in section 2 if you want to apply them.',
  switchConfirmBtn: 'Check & switch',
  switchSuccess: 'Doctor passed. Switched to {pinned}.',
  switchSuccessKeptDraft: 'Switched to {pinned} using saved host {host}. Unsaved edits in section 2 were kept and not saved.',
  programTitle: '1. Program Status & Install',
  programDesc: 'Downloads only when you click Install, from the pinned release URL with a hardcoded SHA-256 check. Disabling or uninstalling this plugin keeps your engine config.',
  platformLabel: 'Platform',
  rosettaNote: 'Rosetta translation detected; installing the native arm64 build.',
  unsupportedPlatform: 'This OS/architecture is not supported yet. Use a custom path below instead.',
  pinnedVersionLabel: 'Pinned version',
  installedLabel: 'Installed binary',
  notInstalled: 'Not installed',
  sizeLabel: 'Size',
  shaLabel: 'SHA-256',
  pathLabel: 'Path',
  archLabel: 'Target arch',
  statusReady: 'Ready',
  statusInstalledNotSwitched: 'Installed (not switched)',
  statusInUse: 'In use',
  statusMissing: 'Missing file',
  statusNotExec: 'Not executable',
  statusMismatch: 'Arch mismatch',
  installBtn: 'Install',
  reinstallBtn: 'Reinstall',
  installingBtn: 'Installing…',
  cancelInstallBtn: 'Cancel',
  deleteBinaryBtn: 'Delete binary',
  deleteBinaryInUse: 'acp.json still points to this binary. Switch to a custom path or remove the engine first.',
  deleteBinaryConfirmTitle: 'Delete installed cc-remote binary?',
  deleteBinaryConfirmDesc: 'Removes this version from the plugin data directory. You can reinstall anytime.',
  deleteBinaryConfirmBtn: 'Delete',
  deleteBinaryFailed: 'Failed to delete binary',
  installPhases: {
    idle: 'Idle',
    downloading: 'Downloading…',
    verifying: 'Verifying SHA-256…',
    installing: 'Installing atomically…',
    installed: 'Installed',
    cancelled: 'Cancelled',
    error: 'Failed',
  },
  configTitle: '2. Connection Config',
  configDesc: 'Configure a single SSH remote host mapped to fixed agent ID: cc-remote.',
  sourceLabel: 'Binary source',
  sourceManaged: 'Plugin-managed',
  sourceCustom: 'Custom path',
  customPathLabel: 'Executable absolute path',
  customPathPlaceholder: '/usr/local/bin/cc-remote',
  customPathHint: 'Must be an absolute path on this machine.',
  hostLabel: 'SSH host (required)',
  hostPlaceholder: 'devbox or user@host',
  hostHint: 'Keep ports, keys, and jump hosts in ~/.ssh/config. Cannot start with "-" or contain whitespace/newlines.',
  hostErrorEmpty: 'SSH host is required',
  hostErrorDash: 'SSH host cannot start with "-"',
  hostErrorWhitespace: 'SSH host cannot contain whitespace or newlines',
  sshCmdLabel: 'SSH command (optional, CC_REMOTE_SSH)',
  sshCmdPlaceholderNew: 'ssh -p 2222 -i ~/.ssh/id_ed25519',
  sshCmdPlaceholderKeep: 'Leave blank to keep existing value, or enter a new one',
  sshCmdSetBadge: 'CC_REMOTE_SSH is set (value hidden)',
  sshCmdHintNew: 'Leave blank to use plain ssh.',
  sshCmdHintExisting: 'For security, existing CC_REMOTE_SSH values are not echoed. Leave blank to preserve it when updating host.',
  sshCmdClearLabel: 'Clear CC_REMOTE_SSH on save',
  sshCmdClearDesc: 'Removes the CC_REMOTE_SSH env var from acp.json.',
  preserveNote: 'Existing cc-remote entry detected: saving only updates command, --host, and CC_REMOTE_SSH. Name, description, permission mode, timeout, enabled state, default model, other args, and other env keys are preserved.',
  doctorBtn: 'Run doctor',
  doctorRunning: 'Checking…',
  saveBtn: 'Save & switch',
  saveConfigBtn: 'Save config',
  savingBtn: 'Checking & saving…',
  saveConfirmTitle: 'Check and switch cc-remote config?',
  saveConfirmDesc: 'The server runs cc-remote doctor first (45s timeout), then checks remote login status if doctor passes (10s timeout; up to 55s total). If doctor fails, your existing config stays untouched. Login status is informational only and never blocks saving. On success, active sessions for cc-remote will be closed (existing ACP upsert behavior).',
  saveConfigConfirmTitle: 'Check and save cc-remote connection config?',
  saveConfigConfirmDesc: 'This updates connection settings only and keeps your current binary version. The server runs cc-remote doctor first (45s timeout), then checks remote login status if doctor passes (10s timeout; up to 55s total). If doctor fails, your existing config stays untouched. Login status is informational only and never blocks saving. On success, active sessions for cc-remote will be closed.',
  saveConfirmBtn: 'Check & save',
  cancelBtn: 'Cancel',
  saveSuccess: 'Doctor passed and cc-remote config was saved.',
  saveConfigSuccess: 'Doctor passed. Connection config saved (program version unchanged).',
  saveSuccessKeptDraft: 'Saved the submitted config ({host}); edits made while saving were kept and are not saved yet.',
  refreshKeptDraft: 'Refreshed status and synced unmodified fields. Unsaved local edits were kept.',
  saveFailed: 'Failed to save config',
  doctorFailed: 'Doctor request failed',
  managedNotReady: 'Install a healthy managed binary first, or switch to a custom path.',
  doctorTitle: '3. Doctor Result',
  doctorDesc: 'Runs cc-remote --host <host> doctor with the draft settings (45s timeout, output redacted), then runs --cli auth status if doctor passes (10s timeout; only the login state is returned).',
  doctorEmpty: 'No check run yet. Click "Run doctor" or save above.',
  doctorTargetLabel: 'Checked target: {target}',
  doctorTargetSshSet: 'unsaved SSH command',
  doctorTargetSshClear: 'clear SSH command',
  doctorStaleWarning: 'Current draft differs from this check (results are for "{target}"). Run doctor again.',
  doctorOk: 'Passed',
  doctorFail: 'Failed',
  doctorCategories: {
    ok: 'SSH and remote Claude version check passed',
    binary_missing: 'Executable missing or not executable',
    ssh_failed: 'SSH connection failed',
    claude_missing: 'Remote claude command not found',
    claude_outdated: 'Remote claude version is too old; run claude update on the host',
    timeout: 'Doctor timed out (45s)',
    unknown: 'Doctor failed; see output below',
  },
  authStatusLoggedIn: 'Remote Claude is logged in',
  authStatusLoggedOut: 'Remote Claude is not logged in. You can ignore this if you use an API key or third-party auth; otherwise run the command below in your local terminal:',
  authStatusUnknown: 'Could not confirm remote Claude login status (older cc-remote, timeout, or unparseable output). This does not affect doctor pass or saving.',
  authStatusUnknownCmdNote: 'Only if sessions report missing auth, run:',
  engineTitle: '4. Engine Status',
  engineDesc: 'Current cc-remote entry in acp.json (env keys only; values are never exposed).',
  engineAbsent: 'No cc-remote entry exists in acp.json yet.',
  engineEnabled: 'Enabled',
  engineDisabled: 'Disabled',
  engineConnected: 'Connected on last probe',
  engineDisconnected: 'Not probed / disconnected',
  engineIdLabel: 'Agent ID',
  engineCommandLabel: 'Command',
  engineArgsLabel: 'Args',
  engineEnvKeysLabel: 'Env keys',
  engineEnvEmpty: 'None',
  enginePermLabel: 'Permission mode',
  engineTimeoutLabel: 'Timeout (s)',
  engineModelLabel: 'Default model',
  engineCwdLabel: 'Working dir',
  engineRemoveBtn: 'Remove engine',
  engineRemoveConfirmTitle: 'Remove cc-remote from acp.json?',
  engineRemoveConfirmDesc: 'Refused if any Bot is directly bound to this agent, listing those Bots. Installed binaries are kept.',
  engineRemoveConfirmBtn: 'Remove',
  engineRemoveFailed: 'Failed to remove engine',
  engineRemoved: 'Removed cc-remote entry from acp.json.',
  boundBotsTitle: 'Bots still bound to this engine:',
};

export function getCopy(locale: UiLocale | string): CcRemoteCopy {
  if (locale === 'en') return EN;
  if (locale === 'zh-Hant') return ZH_HANT;
  return ZH;
}
