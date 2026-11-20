/**
 * 检查器分区（`/api/subagents`）的轮询节流规则 —— 纯函数，没有 DOM 也能断言（W-d）。
 *
 * 现状（07-web-perf §1.5 实测）：分区展开时每 4 秒拉一次 `/api/subagents`，空闲 62 秒 **16 次**，而且没有
 * 可见性判断 —— 标签页切到后台、手机锁屏后照样打。这里把规则收敛成三条：
 *
 * 1. **可见性守卫**：页面在后台时不排期（`visibilityState !== 'visible'`）；切回前台立刻补一次。
 * 2. **只在展开时轮询**：折叠的分区不拉数据。这一条在结构上已经成立（`InspectorSection` 收起时不渲染子树、
 *    `RightTaskPanel` 关闭时直接 `return null`），仍然写进规则里，是为了将来分区改成 CSS 隐藏（`display:none`）
 *    时不至于悄悄退化成“后台也在轮询”。
 * 3. **保守间隔**：有东西在动 15 秒，全空闲 60 秒 —— 取值理由见下面两个常量。
 *
 * 这条链上还有一层：已有 `subagent` SSE；轮询仅作展开态兜底（15s/60s），收起态只做首次拉取与断线重连单次刷新。
 */

/**
 * 有东西在动时的间隔：分身 `running` / `queued`，或当前会话正在生成回复（这时候最可能刚派出去一个分身）。
 *
 * 15 秒而不是 4 秒的理由：4 秒是“面板开着就一直打”，空闲时 16 次/分钟全是空响应；而运行中的分身状态变化
 * 以分钟计（一轮 LLM 调用就要几十秒），15 秒已经把“完成/失败”的可见延迟压在一口气能接受的范围里，
 * 同时把这条接口的负载直接砍到 1/4。再拉长到分钟级就会让“分身跑完了”在界面上迟迟不变。
 */
export const BUSY_POLL_MS = 15_000;

/**
 * 全空闲时的间隔（没有运行中的分身、当前会话也不在生成）：这是**兜底**，不是主路径。
 *
 * 它只负责事件覆盖不到的情况 —— 另一个标签页 / 定时任务在这个 Bot 上派出了分身，本窗口的会话没有
 * `entries` / `live` 事件可蹭，只能靠定时器发现。60 秒是“最多晚一分钟看到”和“空闲时每秒都在打接口”
 * 之间的折中：一次空响应约 2 B（07-web-perf §1.6 实测），一分钟一次可以忽略，而 stale 上界明确。
 */
export const IDLE_POLL_MS = 60_000;

export interface PollGate {
  /** `document.visibilityState === 'visible'`。 */
  visible: boolean;
  /** 分区是展开的（收起时传 `false` → 不轮询）。 */
  open: boolean;
  /** 有正在变化的东西：运行中/排队中的分身，或当前会话正在生成回复。 */
  active: boolean;
}

/**
 * 下一次轮询的间隔。`0` 表示**不要排期**（页面在后台，或分区收起），不是“立刻跑一次”。
 */
export function pollIntervalMs(gate: PollGate): number {
  if (!gate.visible || !gate.open) return 0;
  return gate.active ? BUSY_POLL_MS : IDLE_POLL_MS;
}

/**
 * `visibilityState` → 是否算作前台。只认字面量 `'visible'`：`prerender`、`hidden` 和将来新增的状态
 * 一律按“不轮询”处理（保守方向：宁可晚一点，也不要在一个看不见的页面上打接口）。
 *
 * `undefined` = 没有 `document`（测试 / SSR），按前台算，免得纯函数被环境细节绊住。
 */
export function pageVisible(state: string | undefined): boolean {
  return state === undefined || state === 'visible';
}

/**
 * 扩展「运行日志」面板的刷新间隔。
 *
 * 日志是运维现场在盯的东西（熔断、报错之后第一眼就点开它），一次手动刷新的截图下一秒就过期，所以**面板展开期间**
 * 按这个间隔轮询；收起立刻停（`return () => clearInterval(...)`），没有理由为一块看不见的面板打接口。
 * 4 秒而不是 1 秒：扩展日志本身按行追加，一次响应体只有几十行，1 秒纯粹是白打。
 */
export const EXTENSION_LOGS_POLL_MS = 4_000;

/**
 * 日志面板要不要排期、隔多久。`0` = **不排期**（面板收起，或页面在后台 —— 与 {@link pollIntervalMs} 同一套口径）。
 */
export function extensionLogsPollMs(gate: { open: boolean; visible?: boolean }): number {
  if (!gate.open) return 0;
  if (gate.visible === false) return 0;
  return EXTENSION_LOGS_POLL_MS;
}
