import React, { useCallback, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Fingerprint,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { acceptEnvironment, scanEnvironment } from '../../lib/api';
import type { EnvironmentScanResult, RemoteEnvironment } from '../../types';

interface ScanFingerprintModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment: RemoteEnvironment | null;
  onAccepted?: () => void | Promise<void>;
}

export const ScanFingerprintModal: React.FC<ScanFingerprintModalProps> = ({
  open,
  onOpenChange,
  environment,
  onAccepted,
}) => {
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<EnvironmentScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [copiedFingerprint, setCopiedFingerprint] = useState<string | null>(null);

  const doScan = useCallback(async (envId: string) => {
    setScanning(true);
    setScanResult(null);
    setScanError(null);
    setAcceptError(null);

    try {
      const res = await scanEnvironment(envId);
      setScanResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setScanError(msg || '扫描主机公钥指纹失败');
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    if (open && environment) {
      void doScan(environment.id);
    } else {
      setScanResult(null);
      setScanError(null);
      setAcceptError(null);
      setScanning(false);
      setAccepting(false);
      setCopiedFingerprint(null);
    }
  }, [open, environment, doScan]);

  const handleCopy = (fp: string) => {
    navigator.clipboard.writeText(fp).then(() => {
      setCopiedFingerprint(fp);
      setTimeout(() => setCopiedFingerprint(null), 2000);
    });
  };

  const handleAccept = async () => {
    if (!environment || !scanResult || scanResult.lines.length === 0) return;

    setAccepting(true);
    setAcceptError(null);

    try {
      await acceptEnvironment(environment.id, scanResult.lines);
      if (onAccepted) {
        await onAccepted();
      }
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAcceptError(msg || '信任指纹失败');
    } finally {
      setAccepting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] sm:w-[500px] max-h-[85vh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col border border-zinc-200/90 outline-none animate-in zoom-in-95 duration-150 overscroll-contain p-4 sm:p-5">
          {/* Header */}
          <div className="flex items-start justify-between pb-3 border-b border-zinc-100 shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700 shrink-0">
                <Fingerprint className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  主机公钥指纹 (Host Fingerprints)
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-400 mt-1">
                  机器：{environment?.name} ({environment?.host}:{environment?.port})
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Content */}
          <div className="flex-1 overflow-y-auto min-h-0 space-y-3.5 py-3 pr-1 text-xs">
            {/* 描述说明 */}
            <p className="text-[11.5px] text-zinc-500 leading-relaxed">
              为防止中间人攻击 (MITM)，在通过 SSH 连接远程主机前需核对公钥指纹。信任后将自动写入当前机器专属的已知主机名单中。
            </p>

            {/* 加载中 */}
            {scanning && (
              <div className="py-10 flex flex-col items-center justify-center text-zinc-400 gap-2">
                <Loader2 className="w-6 h-6 animate-spin text-zinc-600" />
                <span className="text-xs">正在扫描主机 SSH 密钥与指纹...</span>
              </div>
            )}

            {/* 错误提示 */}
            {(scanError || acceptError) && (
              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <div className="flex-1 leading-snug">{scanError || acceptError}</div>
              </div>
            )}

            {/* 扫描结果 */}
            {!scanning && scanResult && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-zinc-700">
                    扫描到 {scanResult.fingerprints.length} 个密钥指纹：
                  </span>
                  <span className="text-[10px] text-zinc-400 font-mono">
                    {scanResult.lines.length} known_hosts 记录
                  </span>
                </div>

                <div className="space-y-2">
                  {scanResult.fingerprints.map((fp, index) => {
                    const isCopied = copiedFingerprint === fp;
                    return (
                      <div
                        key={index}
                        className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-2.5 flex items-center justify-between gap-2 group hover:border-zinc-300 transition-colors"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="font-mono text-[11px] text-zinc-800 break-all select-all">
                            {fp}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopy(fp)}
                          className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 hover:bg-zinc-200/60 transition-colors shrink-0"
                          title="复制指纹"
                        >
                          {isCopied ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="pt-3 border-t border-zinc-100 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              onClick={() => environment && void doScan(environment.id)}
              disabled={scanning || accepting}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              <span>重新扫描</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-600 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                取消
              </button>

              <button
                type="button"
                onClick={handleAccept}
                disabled={accepting || scanning || !scanResult || scanResult.lines.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                {accepting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>写入信任中...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>信任并接受 (Trust & Accept)</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
