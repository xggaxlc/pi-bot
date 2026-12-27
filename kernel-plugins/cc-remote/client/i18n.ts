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
  savingBtn: string;
  saveConfirmTitle: string;
  saveConfirmDesc: string;
  saveConfirmBtn: string;
  cancelBtn: string;
  saveSuccess: string;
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
  configDesc: '第一版支持配置单个 SSH 远端主机，对应固定引擎 ID：cc-remote。',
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
  savingBtn: '检查并保存…',
  saveConfirmTitle: '确认检查并切换 cc-remote 配置？',
  saveConfirmDesc: '保存前服务端会先运行 cc-remote doctor（超时 45 秒），通过后再检查登录状态（超时 10 秒，合计不超过 55 秒）；自检失败不会改动现有配置。登录状态仅作提示，不阻止保存。保存成功后会关闭该引擎当前正在运行的会话（现有 ACP 更新行为）。',
  saveConfirmBtn: '开始检查并保存',
  cancelBtn: '取消',
  saveSuccess: '自检通过，已更新 cc-remote 引擎配置。',
  saveSuccessKeptDraft: '已保存提交时的配置（{host}）；保存期间的新编辑已保留，尚未保存。',
  refreshKeptDraft: '已刷新最新状态并同步未修改字段；检测到未保存的本地编辑，已保留未覆盖。',
  saveFailed: '保存失败',
  doctorFailed: '自检请求失败',
  managedNotReady: '请先安装并确认托管版程序状态正常，或切换为自定义路径。',
  doctorTitle: '3. 自检结果',
  doctorDesc: '使用待保存的配置执行 cc-remote --host <host> doctor（超时 45 秒，输出已脱敏），通过后再执行 --cli auth status（超时 10 秒，仅返回登录状态，不回传原始输出）。',
  doctorEmpty: '尚未运行自检。点击上方「运行自检」或「保存并切换」查看结果。',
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
  boundBotsTitle: '仍绑定此引擎的智能体：',
};

const EN: CcRemoteCopy = {
  tabLabel: 'cc-remote',
  title: 'cc-remote Agent',
  subtitle: 'Run Claude Code on an SSH remote host while files and commands execute locally. This plugin only handles installation, configuration, and doctor checks; sessions use the existing ACP pipeline.',
  refresh: 'Refresh',
  loading: 'Loading status…',
  loadError: 'Failed to load cc-remote status',
  copied: 'Copied',
  copy: 'Copy',
  programTitle: '1. Program Status & Install',
  programDesc: 'Downloads only when you click Install from a pinned release and verifies a hardcoded SHA-256 checksum. Disabling or uninstalling this plugin never removes the ACP agent entry.',
  platformLabel: 'Host platform',
  rosettaNote: 'Rosetta translation detected; installing the native arm64 binary.',
  unsupportedPlatform: 'Current OS/architecture is not supported for managed downloads. Use a custom path below.',
  pinnedVersionLabel: 'Pinned version',
  installedLabel: 'Installed binary',
  notInstalled: 'Not installed',
  sizeLabel: 'Size',
  shaLabel: 'SHA-256',
  pathLabel: 'Path',
  archLabel: 'Target',
  statusReady: 'Ready',
  statusMissing: 'Missing',
  statusNotExec: 'Not executable',
  statusMismatch: 'Arch mismatch',
  installBtn: 'Install',
  reinstallBtn: 'Reinstall',
  installingBtn: 'Installing…',
  cancelInstallBtn: 'Cancel download',
  deleteBinaryBtn: 'Delete installed binary',
  deleteBinaryInUse: 'The ACP agent entry in acp.json still points to this binary. Switch to a custom path or remove the agent first.',
  deleteBinaryConfirmTitle: 'Delete the installed cc-remote binary?',
  deleteBinaryConfirmDesc: 'This removes the binary directory inside plugin data. You can reinstall anytime.',
  deleteBinaryConfirmBtn: 'Delete',
  deleteBinaryFailed: 'Failed to delete binary',
  installPhases: {
    idle: 'Idle',
    downloading: 'Downloading…',
    verifying: 'Verifying SHA-256…',
    installing: 'Installing atomically…',
    installed: 'Installed',
    cancelled: 'Cancelled',
    error: 'Install failed',
  },
  configTitle: '2. Connection Config',
  configDesc: 'Version 1 supports a single SSH destination bound to the fixed ACP agent id: cc-remote.',
  sourceLabel: 'Program source',
  sourceManaged: 'Plugin-installed',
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
  savingBtn: 'Checking & saving…',
  saveConfirmTitle: 'Check and switch cc-remote config?',
  saveConfirmDesc: 'The server runs cc-remote doctor first (45s timeout), then checks remote login status if doctor passes (10s timeout; up to 55s total). If doctor fails, your existing config stays untouched. Login status is informational only and never blocks saving. On success, active sessions for cc-remote will be closed (existing ACP upsert behavior).',
  saveConfirmBtn: 'Check & save',
  cancelBtn: 'Cancel',
  saveSuccess: 'Doctor passed and cc-remote config was saved.',
  saveSuccessKeptDraft: 'Saved the submitted config ({host}); edits made while saving were kept and are not saved yet.',
  refreshKeptDraft: 'Refreshed status and synced unmodified fields. Unsaved local edits were kept.',
  saveFailed: 'Failed to save config',
  doctorFailed: 'Doctor request failed',
  managedNotReady: 'Install a healthy managed binary first, or switch to a custom path.',
  doctorTitle: '3. Doctor Result',
  doctorDesc: 'Runs cc-remote --host <host> doctor with the draft settings (45s timeout, output redacted), then runs --cli auth status if doctor passes (10s timeout; only the login state is returned).',
  doctorEmpty: 'No check run yet. Click "Run doctor" or "Save & switch" above.',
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
  return locale === 'en' ? EN : ZH;
}
