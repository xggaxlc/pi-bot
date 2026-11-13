import type { SandboxFix, SandboxFixStep } from '../contracts/settings.js';
import type { SandboxDetection } from './sandbox-detect.js';

/**
 * 沙箱起不来时给人看的修复办法（D233 补充）：网页安全页、`pi-bot doctor`、启动日志共用。
 *
 * 命令里的路径是**这台机器上**探测到的 bwrap 路径（运行时现算，不是仓库里写死的部署信息）。
 *
 * AppArmor 那一段参考 Ubuntu 官方的「restricted unprivileged user namespaces」说明和 Codex 的处理：
 * - 系统 `/usr/bin/bwrap`：启用 Ubuntu 自带的 `bwrap-userns-restrict` profile（`apparmor-profiles` 包里）；
 *   同一路径已有别的 bwrap profile 时不要再装（两份 profile 挂同一路径会都不生效）。
 * - 自带的 bwrap 在别的路径上：给这个路径单独写一份只加 `userns,` 的 profile。
 * - 最后手段才是整机关掉限制（`kernel.apparmor_restrict_unprivileged_userns=0`）。
 */
const UBUNTU_USERNS_DOC = 'https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces';
const UBUNTU_APPARMOR_DOC = 'https://documentation.ubuntu.com/server/how-to/security/apparmor/';

function shellQuote(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** AppArmor profile 里的路径：有空格等字符时加双引号。 */
function profilePath(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`;
}

export function apparmorProfileFor(bin: string, name = 'pi-bot-bwrap'): string {
  return [
    'abi <abi/4.0>,',
    'include <tunables/global>',
    '',
    `profile ${name} ${profilePath(bin)} flags=(unconfined) {`,
    '  userns,',
    '',
    `  include if exists <local/${name}>`,
    '}',
  ].join('\n');
}

function verifyStep(bin: string): SandboxFixStep {
  return {
    title: '用跑 pi-bot 的那个用户验证，然后在本页点「重新检测」（或重启 pi-bot）',
    commands: `${shellQuote(bin)} --cap-drop ALL --bind / / --die-with-parent --perms 0111 --tmpfs /tmp true && echo 沙箱可用`,
  };
}

export function sandboxFix(detection: SandboxDetection): SandboxFix | undefined {
  if (detection.available) return undefined;
  const bin = detection.bin ?? 'bwrap';
  switch (detection.problem) {
    case 'missing':
      if (detection.kind === 'seatbelt') {
        return { summary: 'macOS 上的 /usr/bin/sandbox-exec 是系统自带的，缺了通常说明系统被改过。', steps: [{ title: '确认文件', commands: 'ls -l /usr/bin/sandbox-exec' }] };
      }
      return {
        summary: '这台机器上没有 bwrap，本机架构也没有自带版（自带版只有 linux-x64 / linux-arm64）。装一个系统版即可。',
        steps: [
          { title: 'Debian / Ubuntu', commands: 'sudo apt install bubblewrap' },
          { title: 'Fedora / RHEL', commands: 'sudo dnf install bubblewrap' },
          { title: 'Arch', commands: 'sudo pacman -S bubblewrap' },
          { title: 'Alpine', commands: 'sudo apk add bubblewrap' },
          verifyStep('bwrap'),
        ],
      };
    case 'bundled-invalid':
      return {
        summary: '自带的 bwrap（vendor/bwrap）和代码里钉死的 SHA256 对不上，可能被改过或拉取不完整，已拒绝使用。',
        steps: [
          { title: '在 pi-bot 安装目录里恢复入库的二进制', commands: 'git checkout -- vendor/bwrap && git status --short vendor/bwrap' },
          { title: '或者装系统版（系统版优先使用）', commands: 'sudo apt install bubblewrap   # 其他发行版用对应的包管理器' },
          verifyStep(bin),
        ],
      };
    case 'apparmor': {
      const steps: SandboxFixStep[] = [];
      if (detection.source === 'system' && bin === '/usr/bin/bwrap') {
        steps.push({
          title: '推荐：启用 Ubuntu 自带的 bwrap profile（只放行 /usr/bin/bwrap）',
          commands: [
            'ls /etc/apparmor.d | grep -i bwrap   # 先看有没有别的 bwrap profile；有就别再装，见下方说明',
            'sudo apt install apparmor-profiles',
            'sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict',
            'sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict',
          ].join('\n'),
          note: '同一个 /usr/bin/bwrap 上挂两份 profile 会都不生效、bwrap 全坏。已经有别的软件装过 bwrap profile 时，跳过这一步，用下面的「自带 bwrap」方案。',
        });
      }
      const target = detection.source === 'bundled' ? bin : detection.bundled;
      if (target) {
        steps.push({
          title: `${steps.length ? '或者' : '推荐'}：给 pi-bot 自带的 bwrap 单独写一份 AppArmor profile（只加 userns 权限，只管这一个路径）`,
          commands: [
            "sudo tee /etc/apparmor.d/pi-bot-bwrap >/dev/null <<'EOF'",
            apparmorProfileFor(target),
            'EOF',
            'sudo apparmor_parser -r /etc/apparmor.d/pi-bot-bwrap',
          ].join('\n'),
          note: 'profile 按路径生效：pi-bot 换了安装目录要重写这一份。删掉：sudo apparmor_parser -R /etc/apparmor.d/pi-bot-bwrap && sudo rm /etc/apparmor.d/pi-bot-bwrap',
        });
        if (detection.source === 'system') {
          steps.push({ title: '用自带版时，系统版要让开（系统 PATH 里的 bwrap 优先）：卸载系统 bubblewrap，或改用上面的 Ubuntu profile' });
        }
      } else if (detection.source !== 'system' || bin !== '/usr/bin/bwrap') {
        steps.push({
          title: `给 ${bin} 写一份 AppArmor profile（只加 userns 权限）`,
          commands: ["sudo tee /etc/apparmor.d/pi-bot-bwrap >/dev/null <<'EOF'", apparmorProfileFor(bin), 'EOF', 'sudo apparmor_parser -r /etc/apparmor.d/pi-bot-bwrap'].join('\n'),
        });
      }
      steps.push({
        title: '不推荐：整机关掉这项限制（所有程序都能建 user namespace，削弱系统防护）',
        commands: 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\necho kernel.apparmor_restrict_unprivileged_userns=0 | sudo tee /etc/sysctl.d/60-userns.conf',
      });
      steps.push(verifyStep(bin));
      return {
        summary: 'Ubuntu 23.10 起默认用 AppArmor 限制非特权 user namespace，只有带 `userns,` 规则的程序能建；bwrap 没有对应 profile 就起不来。',
        steps,
        links: [UBUNTU_USERNS_DOC, UBUNTU_APPARMOR_DOC],
      };
    }
    case 'container':
      return {
        summary: 'pi-bot 跑在容器里。容器默认的 seccomp / AppArmor 配置不允许再建 user namespace，bwrap 起不来。容器本身已经是一层隔离；要在容器里再套 bwrap，得放宽容器的安全配置。',
        steps: [
          {
            title: 'Docker / Podman：启动容器时放开 seccomp 与 AppArmor（会降低容器对宿主的隔离，自行权衡）',
            commands: 'docker run --security-opt seccomp=unconfined --security-opt apparmor=unconfined ...',
            note: '宿主是 Ubuntu 23.10+ 时，宿主自己的 user namespace 限制也会挡住容器里的 bwrap，还要在宿主上按 AppArmor 的办法处理。',
          },
          {
            title: '或者接受现状：保持「自动」（只靠命令文本拦截 + 环境变量清洗），或在下面把沙箱设为「关闭」不再告警',
          },
          verifyStep(bin),
        ],
      };
    case 'userns-disabled':
      return {
        summary: '内核参数关闭了非特权 user namespace（kernel.unprivileged_userns_clone=0 或 user.max_user_namespaces=0），bwrap 没法建隔离环境。',
        steps: [
          {
            title: '打开（并写进 sysctl.d 持久化）',
            commands: [
              'sudo sysctl -w kernel.unprivileged_userns_clone=1 2>/dev/null; sudo sysctl -w user.max_user_namespaces=15000',
              "printf 'kernel.unprivileged_userns_clone=1\\nuser.max_user_namespaces=15000\\n' | sudo tee /etc/sysctl.d/60-userns.conf",
            ].join('\n'),
          },
          verifyStep(bin),
        ],
      };
    case 'unsupported':
      return { summary: '命令沙箱只支持 Linux（bubblewrap）和 macOS（Seatbelt）。', steps: [] };
    case 'other':
    default:
      return {
        summary: 'bwrap 起不来，原因不在已知的几类里（可能是 SELinux、seccomp、bwrap 版本过旧等）。下面的命令能复现报错。',
        steps: [
          { title: '复现报错', commands: `${shellQuote(bin)} --cap-drop ALL --bind / / --die-with-parent --perms 0111 --tmpfs /tmp true` },
          { title: '查看内核相关参数', commands: 'sysctl kernel.unprivileged_userns_clone user.max_user_namespaces kernel.apparmor_restrict_unprivileged_userns 2>&1' },
        ],
        links: [UBUNTU_USERNS_DOC],
      };
  }
}
