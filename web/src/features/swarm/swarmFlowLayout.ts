import type {
  SwarmDetailView,
  SwarmMemberActivity,
  SwarmMemberView,
  SwarmMessageKind,
  SwarmMessageView,
} from '../../types';
import {
  buildMemberTree,
  extractCloseSummary,
  isSwarmTerminal,
  parseAutoFallbackBody,
  resolvePauseReasonKey,
  type MemberTreeNode,
} from './swarmDisplay';

export type SwarmHeadlineKind =
  | 'paused'
  | 'failed'
  | 'closing'
  | 'active'
  | 'completed'
  | 'cancelled';

export interface SwarmHeadlineModel {
  kind: SwarmHeadlineKind;
  terminal: boolean;
  needsAttention: boolean;
  pauseReasonKey: ReturnType<typeof resolvePauseReasonKey>;
  pauseReasonRaw: string;
  coordinatorFailed: boolean;
  coordinatorLastError: string;
  coordinatorStatus: 'idle' | 'working' | 'failed' | undefined;
  failedMembers: SwarmMemberView[];
  stoppedNoErrorCount: number;
  closeSummary: string;
}

/**
 * 推导总览页签顶部「一句话状态」（纯函数，严格按优先级）：
 * 已暂停 > 有成员或协调者失败 > 正在收尾 > 正常进行 > 已结束。
 * 前端现有数据无法判断的原因不猜测（例如无 error 的 stopped 不标记为失败）。
 */
export function deriveSwarmHeadline(
  swarm: Pick<
    SwarmDetailView,
    | 'status'
    | 'pauseReason'
    | 'overview'
    | 'goal'
    | 'members'
    | 'memberCounts'
    | 'coordinatorStatus'
    | 'coordinatorLastError'
    | 'coordinatorWorkConversationId'
  >,
  messages: readonly SwarmMessageView[],
): SwarmHeadlineModel {
  const terminal = isSwarmTerminal(swarm.status);
  const rawCoordStatus = swarm.coordinatorStatus;
  const coordinatorStatus =
    swarm.status !== 'active' && rawCoordStatus === 'failed' ? 'idle' : rawCoordStatus;
  const coordinatorFailed = swarm.status === 'active' && coordinatorStatus === 'failed';
  const coordinatorLastError = coordinatorFailed ? (swarm.coordinatorLastError?.trim() ?? '') : '';
  const failedMembers = swarm.members.filter(
    (m) => m.state === 'stopped' && Boolean(m.error?.trim()),
  );
  const stoppedNoErrorCount = swarm.members.filter(
    (m) => m.state === 'stopped' && !m.error?.trim(),
  ).length;
  const pauseReasonKey = swarm.status === 'paused' ? resolvePauseReasonKey(swarm.pauseReason) : null;
  const pauseReasonRaw = swarm.status === 'paused' ? (swarm.pauseReason?.trim() ?? '') : '';
  const closeSummary = terminal ? extractCloseSummary(swarm, messages) : '';

  const base = {
    terminal,
    pauseReasonKey,
    pauseReasonRaw,
    coordinatorFailed,
    coordinatorLastError,
    coordinatorStatus,
    failedMembers,
    stoppedNoErrorCount,
    closeSummary,
  };

  if (terminal) {
    return {
      ...base,
      kind: swarm.status === 'cancelled' ? 'cancelled' : 'completed',
      needsAttention: false,
    };
  }
  if (swarm.status === 'paused') {
    return { ...base, kind: 'paused', needsAttention: true };
  }
  if (coordinatorFailed || failedMembers.length > 0) {
    return { ...base, kind: 'failed', needsAttention: true };
  }
  if (swarm.status === 'closing') {
    return { ...base, kind: 'closing', needsAttention: false };
  }
  return { ...base, kind: 'active', needsAttention: false };
}

export interface FlowMemberItem {
  member: SwarmMemberView;
  /** 树状缩进层级（0 = 列顶层；1+ = 缩进在父成员下，不另开一列）。 */
  indentDepth: number;
  orphanParent?: string;
  /** Legacy fallback: number of kind='verdict' messages authored by verifier in loaded messages. */
  verdictCount: number;
  /** Server-computed structured verdict counts for verifier nodes. */
  passCount: number;
  failCount: number;
}

export type FlowEdgeState = 'handed_off' | 'pending' | 'unknown';

export type FlowEdgeLane = 'worker-verifier' | 'verifier-coordinator' | 'worker-coordinator';

export interface FlowEdge {
  id: string;
  fromKey: string;
  toKey: string;
  fromLabel: string;
  toLabel: string;
  lane: FlowEdgeLane;
  state: FlowEdgeState;
  activeFlow: boolean;
  latestSeq?: number;
  latestKind?: SwarmMessageKind;
  /** 有 verifier 时 worker 直接 @coordinator 的绕行连线。 */
  isBypass?: boolean;
  /** Number of fail verdicts from this verifier targeting this worker (worker-verifier lane). */
  rejectCount?: number;
  /** True when the worker is currently in rejected state waiting for fix from this verifier. */
  activeReject?: boolean;
  /** Latest fail verdict seq for this worker-verifier edge (for click-to-jump). */
  latestRejectSeq?: number;
}

export interface FlowReviewCounts {
  passed: number;
  rejected: number;
  pendingReview: number;
  waitingReview: number;
  notHandedOff: number;
}

export interface FlowProgress {
  handedOff: number;
  total: number;
  target: 'verifier' | 'coordinator';
  /** Present only when at least one active worker has a structured review state. */
  reviewCounts?: FlowReviewCounts;
}

export interface SwarmFlowModel {
  workers: FlowMemberItem[];
  verifiers: FlowMemberItem[];
  hasVerifiers: boolean;
  coordinatorStatus: 'idle' | 'working' | 'failed' | undefined;
  edges: FlowEdge[];
  hasUnknownEdges: boolean;
  verdictCountByVerifier: Map<string, number>;
  latestVerdictSeqByVerifier: Map<string, number>;
  progress: FlowProgress | null;
}

export const COORDINATOR_NODE_KEY = 'coordinator';

export function memberNodeKey(name: string): string {
  return `member:${name.trim().toLowerCase()}`;
}

function flattenRoleTree(
  nodes: readonly MemberTreeNode[],
  verdictCountByVerifier: ReadonlyMap<string, number>,
  parentIndent = 0,
): FlowMemberItem[] {
  const out: FlowMemberItem[] = [];
  for (const node of nodes) {
    const indentDepth = Math.min(parentIndent, 2);
    const review = node.member.review;
    out.push({
      member: node.member,
      indentDepth,
      ...(node.orphanParent ? { orphanParent: node.orphanParent } : {}),
      verdictCount: verdictCountByVerifier.get(node.member.name.trim().toLowerCase()) ?? 0,
      passCount: review?.passCount ?? 0,
      failCount: review?.failCount ?? 0,
    });
    if (node.children.length > 0) {
      out.push(...flattenRoleTree(node.children, verdictCountByVerifier, parentIndent + 1));
    }
  }
  return out;
}

interface PairMessageStats {
  handoffSeq?: number;
  handoffKind?: SwarmMessageKind;
  otherSeq?: number;
  otherKind?: SwarmMessageKind;
}

function inspectPairMessages(
  messages: readonly SwarmMessageView[],
  sourceNameLower: string,
  targetNameLower: string,
  handoffKinds: ReadonlySet<SwarmMessageKind>,
): PairMessageStats {
  let handoffSeq: number | undefined;
  let handoffKind: SwarmMessageKind | undefined;
  let otherSeq: number | undefined;
  let otherKind: SwarmMessageKind | undefined;
  for (const msg of messages) {
    // 平台零发帖自动代发一律不算交接或连线消息。
    if (parseAutoFallbackBody(msg.body).isAutoFallback) continue;
    if (msg.author.trim().toLowerCase() !== sourceNameLower) continue;
    const mentioned = msg.mentions.some((m) => m.trim().toLowerCase() === targetNameLower);
    if (!mentioned) continue;
    if (handoffKinds.has(msg.kind)) {
      if (handoffSeq === undefined || msg.seq > handoffSeq) {
        handoffSeq = msg.seq;
        handoffKind = msg.kind;
      }
    } else if (otherSeq === undefined || msg.seq > otherSeq) {
      otherSeq = msg.seq;
      otherKind = msg.kind;
    }
  }
  return { handoffSeq, handoffKind, otherSeq, otherKind };
}

const WORKER_TO_VERIFIER_HANDOFF_KINDS: ReadonlySet<SwarmMessageKind> = new Set<SwarmMessageKind>([
  'handoff',
  'update',
]);

// 有 verifier 时 worker -> coordinator 绕行线只认 handoff，不认 update。
const WORKER_TO_COORDINATOR_BYPASS_KINDS: ReadonlySet<SwarmMessageKind> = new Set<SwarmMessageKind>([
  'handoff',
]);

// verifier -> coordinator 只认 handoff 和 verdict，不认 update。
const VERIFIER_TO_COORDINATOR_HANDOFF_KINDS: ReadonlySet<SwarmMessageKind> = new Set<SwarmMessageKind>([
  'handoff',
  'verdict',
]);

// 没有 verifier 时 worker -> coordinator 认 handoff 和非代发的 update。
const WORKER_TO_COORDINATOR_DIRECT_KINDS: ReadonlySet<SwarmMessageKind> = new Set<SwarmMessageKind>([
  'handoff',
  'update',
]);

function makeEdge(params: {
  fromName: string;
  toName: string;
  lane: FlowEdgeLane;
  stats: PairMessageStats;
  hasOlder: boolean;
  terminal: boolean;
  targetWorking: boolean;
  latestTargetVerdictSeq?: number;
  isBypass?: boolean;
}): FlowEdge {
  const {
    fromName,
    toName,
    lane,
    stats,
    hasOlder,
    terminal,
    targetWorking,
    latestTargetVerdictSeq,
    isBypass,
  } = params;
  const handedOff = stats.handoffSeq !== undefined;
  const state: FlowEdgeState = handedOff ? 'handed_off' : hasOlder ? 'unknown' : 'pending';
  const latestSeq = stats.handoffSeq ?? stats.otherSeq;
  const latestKind = stats.handoffKind ?? stats.otherKind;
  // 流动只给还在等检查的交接：verifier 正在工作，且这次交接比该 verifier 最近一条 verdict 新。
  const waitingForVerdict =
    stats.handoffSeq !== undefined &&
    (latestTargetVerdictSeq === undefined || stats.handoffSeq > latestTargetVerdictSeq);
  const activeFlow =
    lane === 'worker-verifier' && !terminal && handedOff && targetWorking && waitingForVerdict;
  return {
    id: `${lane}:${fromName.toLowerCase()}->${toName.toLowerCase()}`,
    fromKey: memberNodeKey(fromName),
    toKey: toName === COORDINATOR_NODE_KEY ? COORDINATOR_NODE_KEY : memberNodeKey(toName),
    fromLabel: fromName,
    toLabel: toName,
    lane,
    state,
    activeFlow,
    ...(latestSeq !== undefined ? { latestSeq } : {}),
    ...(latestKind !== undefined ? { latestKind } : {}),
    ...(isBypass ? { isBypass: true } : {}),
  };
}

/**
 * 构建协作流程图模型（纯函数）：
 * - 列固定为 worker -> verifier -> coordinator；无 verifier 时 worker 直连 coordinator；
 * - 二级及更深成员缩进放在父成员下方，不另开一列；
 * - 连线仅基于消息板上真实的 @ 关系；只加载部分消息时，未在窗口内见到交接的边标记为 `unknown`；
 * - 第一步不从正文猜测通过/退回，只统计 verifier 发出的 `verdict` 消息数。
 */
export function buildSwarmFlowModel(
  swarm: Pick<SwarmDetailView, 'status' | 'members' | 'coordinatorStatus'>,
  messages: readonly SwarmMessageView[],
  options: { hasOlder?: boolean } = {},
): SwarmFlowModel {
  const hasOlder = options.hasOlder === true;
  const terminal = isSwarmTerminal(swarm.status);
  const coordinatorStatus =
    swarm.status !== 'active' && swarm.coordinatorStatus === 'failed' ? 'idle' : swarm.coordinatorStatus;
  const coordWorking = !terminal && swarm.status === 'active' && coordinatorStatus === 'working';

  const verdictCountByVerifier = new Map<string, number>();
  const latestVerdictSeqByVerifier = new Map<string, number>();
  const verifierNames = new Set(
    swarm.members.filter((m) => m.role === 'verifier').map((m) => m.name.trim().toLowerCase()),
  );
  for (const msg of messages) {
    if (msg.kind !== 'verdict') continue;
    if (parseAutoFallbackBody(msg.body).isAutoFallback) continue;
    const authorKey = msg.author.trim().toLowerCase();
    if (!verifierNames.has(authorKey)) continue;
    verdictCountByVerifier.set(authorKey, (verdictCountByVerifier.get(authorKey) ?? 0) + 1);
    const prevMax = latestVerdictSeqByVerifier.get(authorKey);
    if (prevMax === undefined || msg.seq > prevMax) {
      latestVerdictSeqByVerifier.set(authorKey, msg.seq);
    }
  }

  const failByWorkerVerifier = new Map<string, { count: number; latestSeq: number }>();
  for (const msg of messages) {
    if (msg.kind !== 'verdict' || msg.verdict !== 'fail') continue;
    if (parseAutoFallbackBody(msg.body).isAutoFallback) continue;
    const vKey = msg.author.trim().toLowerCase();
    const targets = new Set((msg.reviewed ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean));
    for (const wKey of targets) {
      const pairKey = `${wKey}->${vKey}`;
      const prev = failByWorkerVerifier.get(pairKey);
      failByWorkerVerifier.set(pairKey, {
        count: (prev?.count ?? 0) + 1,
        latestSeq: prev ? Math.max(prev.latestSeq, msg.seq) : msg.seq,
      });
    }
  }

  const workerMembers = swarm.members.filter((m) => m.role !== 'verifier');
  const verifierMembers = swarm.members.filter((m) => m.role === 'verifier');

  const workers = flattenRoleTree(buildMemberTree(workerMembers, swarm.status), verdictCountByVerifier);
  const verifiers = flattenRoleTree(buildMemberTree(verifierMembers, swarm.status), verdictCountByVerifier);
  const hasVerifiers = verifiers.length > 0;
  const rootWorkerCount = workers.filter((x) => x.indentDepth === 0).length;
  const edges: FlowEdge[] = [];

  if (hasVerifiers) {
    for (const w of workers) {
      const wLower = w.member.name.trim().toLowerCase();
      const matchedEdges: FlowEdge[] = [];
      for (const v of verifiers) {
        const vLower = v.member.name.trim().toLowerCase();
        const stats = inspectPairMessages(messages, wLower, vLower, WORKER_TO_VERIFIER_HANDOFF_KINDS);
        const hasAnyMsg = stats.handoffSeq !== undefined || stats.otherSeq !== undefined;
        const connectDefault =
          w.indentDepth === 0 &&
          (verifiers.length === 1 || (verifiers.length <= 2 && rootWorkerCount <= 6));
        if (hasAnyMsg || connectDefault) {
          const edge = makeEdge({
            fromName: w.member.name,
            toName: v.member.name,
            lane: 'worker-verifier',
            stats,
            hasOlder,
            terminal,
            targetWorking: v.member.state === 'working',
            latestTargetVerdictSeq: latestVerdictSeqByVerifier.get(vLower),
          });
          const pairFail = failByWorkerVerifier.get(`${wLower}->${vLower}`);
          const serverReview = w.member.review;
          const serverMatchesVerifier =
            serverReview &&
            ((serverReview.lastVerdictBy?.trim().toLowerCase() === vLower) ||
              (!serverReview.lastVerdictBy && verifiers.length === 1));
          const rejectCount = Math.max(
            pairFail?.count ?? 0,
            serverMatchesVerifier ? serverReview.rejectCount : 0,
          );
          const activeReject =
            !terminal &&
            serverReview?.state === 'rejected' &&
            Boolean(serverMatchesVerifier);
          if (rejectCount > 0) {
            edge.rejectCount = rejectCount;
            if (activeReject) edge.activeReject = true;
            const seq = pairFail?.latestSeq ?? (serverMatchesVerifier ? serverReview.lastVerdictSeq : undefined);
            if (seq !== undefined) edge.latestRejectSeq = seq;
            if (edge.latestSeq === undefined && seq !== undefined) edge.latestSeq = seq;
          }
          matchedEdges.push(edge);
        }
      }
      const coordStats = inspectPairMessages(
        messages,
        wLower,
        COORDINATOR_NODE_KEY,
        WORKER_TO_COORDINATOR_BYPASS_KINDS,
      );
      const hasCoordHandoff = coordStats.handoffSeq !== undefined;
      if (matchedEdges.length > 0) {
        edges.push(...matchedEdges);
      } else if (w.indentDepth === 0 && !hasCoordHandoff && verifiers[0]) {
        const vLower = verifiers[0].member.name.trim().toLowerCase();
        edges.push(
          makeEdge({
            fromName: w.member.name,
            toName: verifiers[0].member.name,
            lane: 'worker-verifier',
            stats: {},
            hasOlder,
            terminal,
            targetWorking: verifiers[0].member.state === 'working',
            latestTargetVerdictSeq: latestVerdictSeqByVerifier.get(vLower),
          }),
        );
      }
      if (hasCoordHandoff) {
        edges.push(
          makeEdge({
            fromName: w.member.name,
            toName: COORDINATOR_NODE_KEY,
            lane: 'worker-coordinator',
            stats: coordStats,
            hasOlder,
            terminal,
            targetWorking: coordWorking,
            isBypass: true,
          }),
        );
      }
    }

    for (const v of verifiers) {
      const vLower = v.member.name.trim().toLowerCase();
      const stats = inspectPairMessages(
        messages,
        vLower,
        COORDINATOR_NODE_KEY,
        VERIFIER_TO_COORDINATOR_HANDOFF_KINDS,
      );
      const hasAnyMsg = stats.handoffSeq !== undefined || stats.otherSeq !== undefined;
      if (v.indentDepth === 0 || hasAnyMsg) {
        edges.push(
          makeEdge({
            fromName: v.member.name,
            toName: COORDINATOR_NODE_KEY,
            lane: 'verifier-coordinator',
            stats,
            hasOlder,
            terminal,
            targetWorking: coordWorking,
          }),
        );
      }
    }
  } else {
    for (const w of workers) {
      const wLower = w.member.name.trim().toLowerCase();
      const stats = inspectPairMessages(
        messages,
        wLower,
        COORDINATOR_NODE_KEY,
        WORKER_TO_COORDINATOR_DIRECT_KINDS,
      );
      const hasAnyMsg = stats.handoffSeq !== undefined || stats.otherSeq !== undefined;
      if (w.indentDepth === 0 || hasAnyMsg) {
        edges.push(
          makeEdge({
            fromName: w.member.name,
            toName: COORDINATOR_NODE_KEY,
            lane: 'worker-coordinator',
            stats,
            hasOlder,
            terminal,
            targetWorking: coordWorking,
          }),
        );
      }
    }
  }

  let progress: FlowProgress | null = null;
  if (!hasOlder) {
    const activeWorkers = workers.filter((w) => w.member.state !== 'killed');
    if (activeWorkers.length > 0) {
      const targetLane: FlowEdgeLane = hasVerifiers ? 'worker-verifier' : 'worker-coordinator';
      const handedOffWorkerKeys = new Set<string>();
      for (const edge of edges) {
        if (edge.lane === targetLane && edge.state === 'handed_off') {
          handedOffWorkerKeys.add(edge.fromKey);
        }
      }
      const handedOff = activeWorkers.filter((w) =>
        handedOffWorkerKeys.has(memberNodeKey(w.member.name)),
      ).length;
      let reviewCounts: FlowReviewCounts | undefined;
      if (hasVerifiers) {
        let passed = 0;
        let rejected = 0;
        let pendingReview = 0;
        let waitingReview = 0;
        let notHandedOff = 0;
        let hasStructured = false;
        for (const w of activeWorkers) {
          const st = w.member.review?.state;
          if (st === 'passed') {
            passed += 1;
            hasStructured = true;
          } else if (st === 'rejected') {
            rejected += 1;
            hasStructured = true;
          } else if (st === 'pending_review') {
            pendingReview += 1;
            hasStructured = true;
          } else if (handedOffWorkerKeys.has(memberNodeKey(w.member.name))) {
            waitingReview += 1;
          } else {
            notHandedOff += 1;
          }
        }
        if (hasStructured) {
          reviewCounts = { passed, rejected, pendingReview, waitingReview, notHandedOff };
        }
      }
      progress = {
        handedOff,
        total: activeWorkers.length,
        target: hasVerifiers ? 'verifier' : 'coordinator',
        ...(reviewCounts ? { reviewCounts } : {}),
      };
    }
  }

  return {
    workers,
    verifiers,
    hasVerifiers,
    coordinatorStatus,
    edges,
    hasUnknownEdges: edges.some((e) => e.state === 'unknown'),
    verdictCountByVerifier,
    latestVerdictSeqByVerifier,
    progress,
  };
}

export interface NodeBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgeCurveGeometry {
  edge: FlowEdge;
  path: string;
  markerX: number;
  markerY: number;
}

function cubicPoint(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const mt = 1 - t;
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
}

/**
 * 计算单条 SVG 贝塞尔连线路径及可点击标记点（纯函数）。
 * 绕行线（有 verifier 时的 worker -> coordinator）从容器顶/底留白区拱过，避免穿过检查列卡片。
 */
export function computeEdgeCurve(
  edge: FlowEdge,
  from: NodeBoxRect,
  to: NodeBoxRect,
  options: {
    containerHeight: number;
    bypassLaneIndex?: number;
    useBottomArch?: boolean;
    obstacleRects?: readonly NodeBoxRect[];
  } = { containerHeight: 200 },
): EdgeCurveGeometry {
  const sx = from.x + from.width;
  const sy = from.y + from.height / 2;
  const tx = to.x;
  const ty = to.y + to.height / 2;

  if (edge.isBypass) {
    const lane = options.bypassLaneIndex ?? 0;
    const clearance = 18 + lane * 12;
    const relevantObstacles = (options.obstacleRects ?? []).filter(
      (rect) => rect.x + rect.width > sx + 2 && rect.x < tx - 2,
    );
    const minObsLeft = relevantObstacles.length > 0
      ? Math.min(...relevantObstacles.map((r) => r.x))
      : sx + (tx - sx) * 0.28;
    const maxObsRight = relevantObstacles.length > 0
      ? Math.max(...relevantObstacles.map((r) => r.x + r.width))
      : tx - (tx - sx) * 0.28;
    const obsTop = relevantObstacles.length > 0
      ? Math.min(...relevantObstacles.map((r) => r.y))
      : Math.min(sy, ty);
    const obsBottom = relevantObstacles.length > 0
      ? Math.max(...relevantObstacles.map((r) => r.y + r.height))
      : Math.max(sy, ty);

    // Smooth flat-topped rounded-shoulder arch clears the entire top/bottom edge of every obstacle card.
    const railY = options.useBottomArch
      ? Math.min(options.containerHeight - 8, Math.max(obsBottom + clearance, sy + 16, ty + 16))
      : Math.max(8, Math.min(obsTop - clearance, sy - 16, ty - 16));
    const railLeft = Math.max(sx + 24, minObsLeft - 14);
    const railRight = Math.min(tx - 24, maxObsRight + 14);
    const safeLeft = Math.min(railLeft, (sx + tx) / 2);
    const safeRight = Math.max(railRight, (sx + tx) / 2);
    const c1x = sx + (safeLeft - sx) * 0.55;
    const c2x = safeLeft - (safeLeft - sx) * 0.15;
    const c3x = safeRight + (tx - safeRight) * 0.15;
    const c4x = tx - (tx - safeRight) * 0.55;
    const path = [
      `M ${sx.toFixed(1)} ${sy.toFixed(1)}`,
      `C ${c1x.toFixed(1)} ${sy.toFixed(1)}, ${c2x.toFixed(1)} ${railY.toFixed(1)}, ${safeLeft.toFixed(1)} ${railY.toFixed(1)}`,
      `L ${safeRight.toFixed(1)} ${railY.toFixed(1)}`,
      `C ${c3x.toFixed(1)} ${railY.toFixed(1)}, ${c4x.toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`,
    ].join(' ');
    return {
      edge,
      path,
      markerX: (safeLeft + safeRight) / 2,
      markerY: railY,
    };
  }

  const dx = Math.max(32, Math.abs(tx - sx) * 0.5);
  const cx1 = sx + dx;
  const cx2 = tx - dx;
  const path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${cx1.toFixed(1)} ${sy.toFixed(1)}, ${cx2.toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
  // fan-in 连线把圆形标记略微偏向源侧，8+ worker 汇聚时垂直间距更开；较宽的退回胶囊居中放以免压到卡片。
  const isRejectMarker = Boolean(edge.activeReject && edge.rejectCount);
  const t = isRejectMarker
    ? 0.5
    : edge.lane === 'worker-verifier' || edge.lane === 'worker-coordinator'
      ? 0.38
      : 0.5;
  return {
    edge,
    path,
    markerX: cubicPoint(sx, cx1, cx2, tx, t),
    markerY: cubicPoint(sy, sy, ty, ty, t),
  };
}

/**
 * 对同一垂直通道内的连线标记做最小间距避让，保证 >=32px 的点击热区互不重叠。
 */
export function deconflictEdgeMarkers(
  items: readonly EdgeCurveGeometry[],
  containerHeight: number,
  minGapY = 36,
): EdgeCurveGeometry[] {
  const result = items.map((item) => ({ ...item }));
  const clickable = result.filter((item) => item.edge.latestSeq !== undefined);
  const buckets = new Map<string, EdgeCurveGeometry[]>();
  for (const item of clickable) {
    const key = item.edge.isBypass
      ? `bypass:${Math.round(item.markerX / 60)}`
      : item.edge.lane;
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  const minY = 18;
  const maxY = Math.max(minY, containerHeight - 18);
  for (const group of buckets.values()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => a.markerY - b.markerY);
    for (let i = 1; i < group.length; i += 1) {
      const prev = group[i - 1]!;
      const curr = group[i]!;
      if (curr.markerY - prev.markerY < minGapY) {
        curr.markerY = prev.markerY + minGapY;
      }
    }
    const overflow = group[group.length - 1]!.markerY - maxY;
    if (overflow > 0) {
      for (const item of group) item.markerY -= overflow;
    }
    const underflow = minY - group[0]!.markerY;
    if (underflow > 0) {
      for (const item of group) item.markerY += underflow;
    }
    for (const item of group) {
      item.markerY = Math.max(minY, Math.min(maxY, item.markerY));
    }
  }
  return result;
}

export type FlowMessageKey =
  | 'swarm.flow.activityJustNow'
  | 'swarm.flow.activityMinutes'
  | 'swarm.flow.activityHours'
  | 'swarm.flow.activityWithAge'
  | 'swarm.flow.activity.thinking'
  | 'swarm.flow.activity.reading'
  | 'swarm.flow.activity.readingFile'
  | 'swarm.flow.activity.editing'
  | 'swarm.flow.activity.editingFile'
  | 'swarm.flow.activity.testing'
  | 'swarm.flow.activity.command'
  | 'swarm.flow.activity.messaging';

export type FlowTranslateFn = (key: FlowMessageKey, params?: Record<string, string | number>) => string;

export function formatActivityAge(at: number, nowMs: number, t: FlowTranslateFn): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const diffMs = Math.max(0, nowMs - at);
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return t('swarm.flow.activityJustNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('swarm.flow.activityMinutes', { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  return t('swarm.flow.activityHours', { count: diffHour });
}

export function formatMemberActivityText(
  activity: SwarmMemberActivity | undefined,
  nowMs: number,
  t: FlowTranslateFn,
): string {
  if (!activity) return '';
  const file = activity.label?.trim() ?? '';
  let action = '';
  switch (activity.kind) {
    case 'thinking':
      action = t('swarm.flow.activity.thinking');
      break;
    case 'reading':
      action = file
        ? t('swarm.flow.activity.readingFile', { file })
        : t('swarm.flow.activity.reading');
      break;
    case 'editing':
      action = file
        ? t('swarm.flow.activity.editingFile', { file })
        : t('swarm.flow.activity.editing');
      break;
    case 'testing':
      action = t('swarm.flow.activity.testing');
      break;
    case 'command':
      action = t('swarm.flow.activity.command');
      break;
    case 'messaging':
      action = t('swarm.flow.activity.messaging');
      break;
    default:
      return '';
  }
  const age = formatActivityAge(activity.at, nowMs, t);
  return age ? t('swarm.flow.activityWithAge', { action, age }) : action;
}
