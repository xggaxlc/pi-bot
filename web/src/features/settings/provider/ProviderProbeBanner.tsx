import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, Radio } from 'lucide-react';
import type { ProviderProbeResult } from '../../../types';
import { isPresetProvider } from '../presetProviders';

interface ProbeStatusBannerProps {
  probeResult: ProviderProbeResult;
  mode: 'preset' | 'custom';
  providerId: string;
  fetchingModels: boolean;
  onFetchModels: () => void;
}

export const ProbeStatusBanner: React.FC<ProbeStatusBannerProps> = ({
  probeResult,
  mode,
  providerId,
  fetchingModels,
  onFetchModels,
}) => (
  <div
    className={`flex items-center justify-between px-2.5 py-2 rounded-lg text-xs font-medium animate-in fade-in ${
      probeResult.ok
        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
        : 'bg-red-50 text-red-800 border border-red-200'
    }`}
  >
    <div className="flex items-center gap-1.5 truncate">
      {probeResult.ok ? (
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
      ) : (
        <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0" />
      )}
      <span className="truncate">
        {probeResult.ok
          ? `握手成功 (HTTP ${probeResult.status})`
          : `连接受阻: ${probeResult.error || `HTTP ${probeResult.status}`}`}
      </span>
    </div>
    {probeResult.ok && (
      <div className="flex items-center gap-2 shrink-0 flex-wrap">
        <span className="text-[11px] text-emerald-700 whitespace-nowrap">探测通过</span>
        {(mode === 'custom' || !isPresetProvider(providerId)) && (
          <button
            type="button"
            onClick={onFetchModels}
            disabled={fetchingModels}
            className="underline text-[11px] text-emerald-800 hover:text-emerald-950 font-medium cursor-pointer whitespace-nowrap shrink-0"
          >
            一键拉取模型列表
          </button>
        )}
      </div>
    )}
  </div>
);

interface ProviderModalFooterProps {
  isCreate: boolean;
  canProbe: boolean;
  probing: boolean;
  saving: boolean;
  onProbe: () => void;
  onCancel: () => void;
}

export const ProviderModalFooter: React.FC<ProviderModalFooterProps> = ({
  isCreate,
  canProbe,
  probing,
  saving,
  onProbe,
  onCancel,
}) => (
  <div className="pt-2.5 border-t border-zinc-100 flex items-center justify-between gap-2 shrink-0">
    <button
      type="button"
      onClick={onProbe}
      disabled={probing || saving || !canProbe}
      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      title="测试与该厂商端点的连通性"
    >
      {probing ? (
        <>
          <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500 shrink-0" />
          <span>握手测试中...</span>
        </>
      ) : (
        <>
          <Radio className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          <span>测试连接</span>
        </>
      )}
    </button>

    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onCancel}
        className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-600 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        取消
      </button>
      <button
        type="submit"
        disabled={saving || probing}
        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
      >
        {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
        <span>{isCreate ? '添加厂商' : '保存设置'}</span>
      </button>
    </div>
  </div>
);
