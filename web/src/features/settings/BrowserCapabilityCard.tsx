import React from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { Switch } from '../../ui/Switch';
import type { SettingsPayload } from '../../types';
import { browserCapabilityPatch, browserCapabilityRows } from './browserCapability';

/**
 * 设置 → 浏览器：能力开关（第 21 轮）。
 *
 * 两组开关都默认关闭：「显示完整敏感信息」管抓包里要不要打码标准敏感头（真正的发请求门禁在这里——
 * Bot 拿到明文后可以在自己机器上用 curl / node / python 直接重发请求）；「允许在页面内执行脚本」管
 * browser_eval 工具要不要注册（关时不在注册表里，执行层还会拒残留调用）。
 *
 * 读完写口径：`GET /api/settings` 拿值，`PUT /api/settings` 只发被点的那一个键；改完立刻生效（工具在每次
 * 调用时现读设置），所以这一页没有「保存」按钮。
 */
export const BrowserCapabilityCard: React.FC = () => {
  const { t } = useI18n();
  const [payload, setPayload] = React.useState<SettingsPayload | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState('');
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const data = await api<SettingsPayload>('/api/settings');
        if (alive) setPayload(data);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const rows = browserCapabilityRows(payload);

  const toggle = React.useCallback(async (setting: string, next: boolean) => {
    setSaving(setting);
    setError('');
    try {
      const data = await api<SettingsPayload>('/api/settings', {
        method: 'PUT',
        body: browserCapabilityPatch(setting, next),
      });
      setPayload(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving('');
    }
  }, []);

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.browser.capabilityTitle')}</h3>
        <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.browser.capabilityDesc')}
        </p>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-[var(--radius-md)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('settings.browser.capabilityError', { error })}</span>
        </div>
      )}

      {loading && !payload ? (
        <p className="text-[11.5px] text-[var(--text-muted)]">{t('settings.browser.capabilityLoading')}</p>
      ) : (
        rows.map((row) => (
          <div
            key={row.id}
            className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 shadow-[var(--shadow-xs)] space-y-1.5"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <ShieldAlert
                    className={`w-3.5 h-3.5 flex-shrink-0 ${row.enabled ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--text-muted)]'}`}
                    aria-hidden="true"
                  />
                  <span className="text-xs font-medium text-[var(--text-primary)]">{row.label}</span>
                  <span
                    className={`text-[10.5px] font-medium px-1.5 py-0.5 rounded-full border ${
                      row.enabled
                        ? 'bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/25'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {row.enabled ? t('settings.browser.capabilityOn') : t('settings.browser.capabilityOff')}
                  </span>
                </div>
              </div>
              <Switch
                id={`browser-capability-${row.id}`}
                checked={row.enabled}
                pending={saving === row.setting}
                disabled={saving === row.setting}
                aria-label={row.label}
                onClick={() => void toggle(row.setting, !row.enabled)}
                className="mt-0.5"
              />
            </div>
            <ul className="space-y-1 pl-5 list-disc text-[11px] text-[var(--text-muted)] leading-relaxed">
              {row.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ))
      )}
    </div>
  );
};
