/**
 * 架构守卫的规则与常量定义（扫描范围、扩展名、行数上限、跨层导入规则与基线路径）。
 */
import path from 'node:path';

/** 单文件行数上限：不在基线里的文件到了这个数就该拆了。 */
export const MAX_LINES = 800;

/** 要扫的目录（相对 `<root>`）。缺的目录直接跳过，夹具不需要把三棵树都建出来。 */
export const ROOTS = ['src', 'web/src', 'kernel-plugins'];

/** 行数规则看哪些扩展名。CSS 也算 —— 一个 1500 行的 `index.css` 和一个 1500 行的 `.ts` 一样难读。 */
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.css'];

/** 依赖规则看哪些扩展名（CSS 没有 import 图）。 */
export const IMPORT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

/**
 * 跨层导入规则。
 *
 * `from` matches the barrel file (`src/db.ts`) as well as the directory (`src/db/…`). A pattern that only
 * has the trailing slash misses the file that is easiest to grow a backwards dependency in. `to` 侧同理：
 * 只写 `^src/runtime/` 会漏掉将来可能出现的 `src/runtime.ts` barrel —— 那正是最容易长出反向依赖的地方。
 *
 * `allow` 是**永久的**合法例外（纯工具、装配入口），不是「暂时先这样」的地方 —— 存量违规一律进基线，
 * 这样它们的数量只会减不会增，而 `allow` 里的每一条都要能说清为什么它不破坏分层。
 */
export const IMPORT_RULES = [
  {
    id: 'db-no-runtime',
    title: 'src/db 不得依赖 src/runtime',
    from: [/^src\/db(?:\.ts$|\/)/],
    to: [/^src\/runtime(?:\.ts$|\/)/],
    allow: [],
    why: 'db 是存储层，runtime 是业务层。反过来的依赖会把「表怎么建」和「业务怎么跑」绑在一起，也让 db 无法单独测。',
  },
  {
    id: 'runtime-no-plugin-internals',
    title: 'src/runtime 不得依赖 plugins 的标记/防护实现',
    from: [/^src\/runtime(?:\.ts$|\/)/],
    // 这两份实现搬到了 `src/security/`（T8），那一层就是给 runtime 依赖的，所以只盯 `plugins/`：
    // 谁把它们搬回 plugins 就会被这条规则抓住。`src/security/` 不在匹配里 —— 搬家的意义正是让这些
    // 依赖变合法，如果仍然算违规，那 19 条边只是换了个路径继续待在基线里，等于没搬。
    to: [/(^|\/)plugins\/external-content\.ts$/, /(^|\/)plugins\/net-guard\.ts$/],
    allow: [],
    why: '这两份实现是安全边界（D150），只有装配入口能碰；散在业务层里调用，改一次策略要翻遍全仓。',
  },
  {
    id: 'no-cli-from-server',
    title: 'src/routes / src/runtime / src/server 不得依赖 src/cli',
    from: [/^src\/routes(?:\.ts$|\/)/, /^src\/runtime(?:\.ts$|\/)/, /^src\/server(?:\.ts$|\/)/],
    to: [/^src\/cli(?:\.ts$|\/)/],
    allow: [/^src\/cli\/git-executable\.ts$/],
    why: 'cli 是进程外壳（命令、升级、daemon）。服务端反向依赖它，就没法在不带 CLI 的环境里跑服务。'
      + ' 纯工具（如 git 可执行文件解析）例外。',
  },
  {
    id: 'routes-no-server',
    title: 'src/routes 不得依赖 src/server',
    from: [/^src\/routes(?:\.ts$|\/)/],
    to: [/^src\/server(?:\.ts$|\/)/],
    allow: [],
    why: '路由模块从 registerX(app, platform) 参数拿依赖，回指 server.ts 会形成环并破坏分层。',
  },
  {
    id: 'routes-no-platform',
    title: 'src/routes 不得依赖 src/runtime/platform.ts',
    from: [/^src\/routes(?:\.ts$|\/)/],
    to: [/^src\/runtime\/platform\.ts$/],
    allow: [],
    why: '路由模块只声明窄结构依赖（XxxRouteDeps），不得直接耦合全量 Platform（含 import type），以便单测与分层解耦。',
  },
  {
    id: 'contracts-no-internal',
    title: 'src/contracts 不得依赖契约目录外的仓库模块',
    from: [/^src\/contracts(?:\.ts$|\/)/],
    to: [/^(?!src\/contracts(?:\.ts$|\/)).+/],
    allow: [],
    why: 'src/contracts 是前后端共享的纯 TypeScript 契约，不得引入服务端域/存储/路由/运行时实现。',
  },
  {
    id: 'ops-no-upward',
    title: 'src/ops 不得依赖 src/cli / src/routes / src/runtime / src/server / src/config.ts',
    from: [/^src\/ops(?:\.ts$|\/)/],
    to: [
      /^src\/cli(?:\.ts$|\/)/,
      /^src\/routes(?:\.ts$|\/)/,
      /^src\/runtime(?:\.ts$|\/)/,
      /^src\/server(?:\.ts$|\/)/,
      /^src\/config\.ts$/,
    ],
    allow: [],
    why: 'src/ops 是无 config/runtime/cli 依赖的运维原语层（备份、升级守护、changelog、git/升级流水线），供 CLI 与服务端共用。'
      + ' 引入 config.ts 会在 PI_BOT_TEST=1 下触发模块加载期抛错，反向依赖上层会破坏分层。',
  },
  {
    id: 'kernel-plugins-no-host-internals',
    title: 'kernel-plugins 不得直接依赖宿主内部实现',
    from: [/^kernel-plugins\//],
    to: [/^(?!kernel-plugins\/|src\/contracts(?:\/|\.ts$)|src\/kernel\/public\.ts$).+/],
    allow: [],
    why: 'kernel-plugins 只能通过公开边界（pi-bot/kernel、pi-bot/client、src/contracts）与宿主交互，'
      + '不得直接耦合宿主内部实现。',
  },
];

export const CONTRACTS_FORBIDDEN_EXTERNAL = /^(?:node:|hono(?:\/|$)|@earendil-works\/)/;

export const BASELINE_RELATIVE = path.join('scripts', 'check-arch-baseline.json');
