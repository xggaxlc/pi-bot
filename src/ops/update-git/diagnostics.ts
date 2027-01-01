// ----------------------------------------------------------------
// 更新目标的诊断文本：三种病因分开说，别把「分支没了」写成「网络不通」
// ----------------------------------------------------------------

/** 这些报错说明远端根本没有要 fetch 的分支（分支被删 / 改名 / 打错），与网络无关。 */
const MISSING_REMOTE_REF_PATTERNS = [/couldn't find remote ref/i, /remote ref does not exist/i];

/** 进程里根本没有 git：这不是网络问题，也不是分支问题，要单独说人话。 */
const GIT_MISSING_PATTERNS = [/spawn(?:Sync)? git ENOENT/i, /^git: (?:command )?not found$/im];

/** 这些报错才是真的连不上：域名/端口/鉴权/仓库路径不对。 */
const UNREACHABLE_PATTERNS = [
  /unable to access/i,
  /could not resolve host/i,
  /could not read from remote repository/i,
  /does not appear to be a git repository/i,
  /repository ['"].*['"] does not exist/i,
  /permission denied/i,
  /authentication failed/i,
  /host key verification failed/i,
  /connection (?:refused|reset|timed out)/i,
  /network is unreachable/i,
  /operation timed out/i,
  /ssh: connect to host/i,
  /returned error: 40[13]/i,
];

/** 取 git 的第一条有效错误行：fetch 失败后面常跟一大段 hint，只有第一行是病因。 */
function firstGitErrorLine(raw: string): string {
  const lines = raw.split('\n').map((line) => line.trim());
  return lines.find((line) => line && !line.startsWith('hint:')) ?? '';
}

export interface FetchFailure {
  /** missing-ref：远端没有这个分支；unreachable：网络/鉴权/地址不通；git-missing：进程里没有 git；other：其它，只报原文。 */
  reason: 'missing-ref' | 'unreachable' | 'git-missing' | 'other';
  /** 面向人的中文结论；`unreachable` 与 `other` 都带上 git 的原始错误行。 */
  message: string;
  /** git 打印的第一条有效错误行（已并入 message）。 */
  detail: string;
}

/**
 * 给 `git fetch` 的失败分类，别一律说「无法连接远程更新源」——
 * 部署 upstream 指向的分支在远端被删掉时也会 fetch 失败，那句提示会把人引去查网络。
 */
export function describeFetchFailure(stderr: string, remote: string, branch: string): FetchFailure {
  const raw = (stderr || '').trim();
  const detail = firstGitErrorLine(raw);
  const suffix = detail ? `（${detail}）` : '';
  if (MISSING_REMOTE_REF_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'missing-ref',
      detail,
      message:
        `部署 upstream 指向的分支在远端不存在：${remote}/${branch}${suffix}。` +
        `请检查分支名 ${branch} 是否已被删除或改名，或改用 --branch 指定正确的分支。`,
    };
  }
  if (GIT_MISSING_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'git-missing',
      detail,
      message:
        '这台机器上的 pi-bot 进程找不到 git 命令（检查更新和升级都要用它）。' +
        '请安装 Git for Windows，或把 git.exe 所在目录加进系统/用户 PATH 后重启 pi-bot；' +
        '也可以在启动 pi-bot 的环境里设置 PI_BOT_GIT，直接指向 git.exe。',
    };
  }
  if (UNREACHABLE_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'unreachable',
      detail,
      message: `无法连接远程更新源 ${remote}${suffix || '（网络超时或连接失败）'}`,
    };
  }
  return {
    reason: 'other',
    detail,
    message: detail || `git fetch ${remote} ${branch} 失败，且 git 未输出错误信息`,
  };
}

/** 脏工作树提示里最多列几条：目的是让人知道该去看什么，不是让他读整份 `git status`。 */
const DIRTY_TREE_PREVIEW_LINES = 5;

/** 把 `git status --porcelain` 的结果压成一句中文：前 5 条 + 「等 N 个文件」。 */
export function describeDirtyTree(result: { code: number; stdout: string; stderr: string }): string {
  if (result.code !== 0) {
    const detail = firstGitErrorLine(result.stderr) || '未知错误';
    return `无法确认工作树干净（git status --porcelain 执行失败：${detail}）`;
  }
  // `-z` 模式（升级流水线为了拿到未被折叠的完整路径用的就是它）用 NUL 分隔、且不换行，
  // 只按 `\n` 拆会把整份 status 当成一条，于是「只列前 5 条」失效、把上百个文件全打出来。
  const entries = result.stdout
    .split(/\0|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (entries.length === 0) return '无法确认工作树干净';
  const preview = entries.slice(0, DIRTY_TREE_PREVIEW_LINES).join('、');
  const more = entries.length > DIRTY_TREE_PREVIEW_LINES ? ` 等 ${entries.length} 个文件` : '';
  return `无法确认工作树干净，检测到未提交改动：${preview}${more}`;
}
