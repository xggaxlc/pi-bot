import type { AcpAgentStatus } from '../contracts/acp.js';

/**
 * `acpModel` 只能指向该 ACP 智能体**探测到的**模型之一。探测缓存为空（还没测过）时放行：那时无从判断，拒绝会把
 * 「先填模型再探测」的正常流程堵死；真填错也会在运行时回落成会话初始模型。
 *
 * 探测状态由调用方注入（`runtime/acp-manager` 的 `listAcpAgentsStatus()`）：`src/domain` 不能反向依赖
 * `src/runtime`，否则运行期初始化会成环；HTTP 路由与 `platform` 工具共用这一份判定，避免两处逻辑漂移。
 */
export function validateAcpModel(
  agentId: string | undefined,
  acpModel: string | undefined,
  statuses: ReadonlyArray<Pick<AcpAgentStatus, 'id' | 'models'>>,
): string | undefined {
  if (!agentId || !acpModel) return undefined;
  const status = statuses.find((item) => item.id === agentId);
  const models = status?.models ?? [];
  if (models.length === 0) return undefined;
  if (models.some((model) => model.id === acpModel)) return undefined;
  return `ACP 模型 "${acpModel}" 不在智能体 "${agentId}" 的可用列表（${models
    .map((model) => model.id)
    .join(', ')}）中`;
}
