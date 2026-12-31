import React, { useCallback, useEffect, useState } from 'react';
import { Button, ExternalMcpSection, Select, Switch, api, useI18n } from 'pi-bot/client';
import type {
  AllowedRootEntry,
  AllowedRootMode,
  ExternalMcpToolCatalogItem,
  ExternalMcpToolGroupId,
  ExternalMcpToolsSettings,
  ExternalMcpToolsSettingsResponse,
} from '../shared/types';
import { getCopy } from './i18n';

const API_BASE = '/api/p/external-mcp-tools/settings';

export const ExternalMcpToolsTab: React.FC = () => {
  const { locale } = useI18n();
  const copy = getCopy(locale);

  const [data, setData] = useState<ExternalMcpToolsSettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [newPath, setNewPath] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newMode, setNewMode] = useState<AllowedRootMode>('ro');
  const [timeoutInput, setTimeoutInput] = useState('30');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api<ExternalMcpToolsSettingsResponse>(API_BASE, { cache: 'no-store' });
      setData(res);
      setTimeoutInput(String(res.settings.bashTimeoutSec));
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.loadError);
    } finally {
      setLoading(false);
    }
  }, [copy.loadError]);

  useEffect(() => {
    void load();
  }, [load]);

  const savePatch = useCallback(
    async (patch: Partial<ExternalMcpToolsSettings>) => {
      if (saving) return false;
      setSaving(true);
      setError('');
      try {
        const res = await api<{ ok: boolean; settings: ExternalMcpToolsSettings; stats: ExternalMcpToolsSettingsResponse['stats'] }>(
          API_BASE,
          { method: 'PUT', body: patch },
        );
        setData((prev) => (prev ? { ...prev, settings: res.settings, stats: res.stats } : prev));
        setTimeoutInput(String(res.settings.bashTimeoutSec));
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : copy.saveError);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [copy.saveError, saving],
  );

  const handleAddRoot = async () => {
    if (!data || !newPath.trim()) return;
    const entry: AllowedRootEntry = {
      id: `root-${Date.now().toString(36)}`,
      path: newPath.trim(),
      mode: newMode,
      ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
    };
    const ok = await savePatch({ allowedRoots: [...data.settings.allowedRoots, entry] });
    if (ok) {
      setNewPath('');
      setNewLabel('');
      setNewMode('ro');
    }
  };

  const handleRemoveRoot = (id: string) => {
    if (!data) return;
    void savePatch({ allowedRoots: data.settings.allowedRoots.filter((r) => r.id !== id) });
  };

  const handleToggleRootMode = (id: string, mode: AllowedRootMode) => {
    if (!data) return;
    void savePatch({
      allowedRoots: data.settings.allowedRoots.map((r) => (r.id === id ? { ...r, mode } : r)),
    });
  };

  const handleToggleTool = (toolName: string, checked: boolean) => {
    if (!data) return;
    const next = { ...data.settings.enabledTools };
    if (checked) next[toolName] = true;
    else delete next[toolName];
    void savePatch({ enabledTools: next });
  };

  const handleToggleGroup = (groupId: ExternalMcpToolGroupId, enabled: boolean) => {
    if (!data) return;
    const next = { ...data.settings.enabledTools };
    for (const tool of data.tools) {
      if (tool.group !== groupId) continue;
      if (enabled) next[tool.name] = true;
      else delete next[tool.name];
    }
    void savePatch({ enabledTools: next });
  };

  const handleSaveTimeout = () => {
    const parsed = Number(timeoutInput);
    if (!Number.isFinite(parsed)) return;
    void savePatch({ bashTimeoutSec: parsed });
  };

  const isEn = locale === 'en';
  const settings = data?.settings;
  const stats = data?.stats;

  const toolsByGroup = (groupId: ExternalMcpToolGroupId): ExternalMcpToolCatalogItem[] =>
    (data?.tools ?? []).filter((tool) => tool.group === groupId);

  return (
    <div className="pibot-ext-mcp-tools" data-testid="external-mcp-tools-tab">
      <div className="pibot-ext-mcp-tools-header">
        <p className="pibot-ext-mcp-tools-subtitle pibot-ext-mcp-tools-text">{copy.subtitle}</p>
        <Button
          size="sm"
          variant="secondary"
          className="pibot-ext-mcp-tools-nowrap"
          onClick={() => void load()}
          disabled={loading || saving}
        >
          {saving ? copy.saving : copy.refresh}
        </Button>
      </div>

      <ExternalMcpSection collapsibleExamples />

      {error && (
        <div role="alert" className="pibot-ext-mcp-tools-error">
          {error}
        </div>
      )}

      {!settings || !stats ? (
        <p className="pibot-ext-mcp-tools-muted">{loading ? '…' : copy.loadError}</p>
      ) : (
        <>
          <section className="pibot-ext-mcp-tools-card">
            <div className="pibot-ext-mcp-tools-row">
              <div className="pibot-ext-mcp-tools-text">
                <div className="pibot-ext-mcp-tools-row-wrap">
                  <strong>{copy.masterTitle}</strong>
                  <span
                    className={`pibot-ext-mcp-tools-badge ${stats.active ? 'pibot-ext-mcp-tools-badge-active' : ''}`}
                  >
                    {stats.active ? `${copy.statusActive} (${stats.enabledToolCount}/${stats.totalToolCount})` : copy.statusOff}
                  </span>
                </div>
                <p className="pibot-ext-mcp-tools-muted">{copy.masterDesc}</p>
              </div>
              <Switch
                className="pibot-ext-mcp-tools-switch"
                checked={settings.masterEnabled}
                disabled={saving}
                onCheckedChange={(checked) => void savePatch({ masterEnabled: checked })}
                aria-label={copy.masterTitle}
              />
            </div>
            <p className="pibot-ext-mcp-tools-muted">{copy.syncNote}</p>
            <div className="pibot-ext-mcp-tools-warn">{copy.noApprovalNotice}</div>
          </section>

          <section className="pibot-ext-mcp-tools-card">
            <div>
              <strong>{copy.rootsTitle}</strong>
              <p className="pibot-ext-mcp-tools-muted">{copy.rootsDesc}</p>
            </div>

            {settings.allowedRoots.length === 0 ? (
              <p className="pibot-ext-mcp-tools-muted">{copy.rootsEmpty}</p>
            ) : (
              <div className="pibot-ext-mcp-tools-group-list">
                {settings.allowedRoots.map((root) => (
                  <div key={root.id} className="pibot-ext-mcp-tools-root-item">
                    <div className="pibot-ext-mcp-tools-text">
                      <div className="pibot-ext-mcp-tools-root-path">{root.path}</div>
                      {root.label && <p className="pibot-ext-mcp-tools-muted">{root.label}</p>}
                    </div>
                    <div className="pibot-ext-mcp-tools-row-wrap pibot-ext-mcp-tools-nowrap">
                      <Select
                        size="sm"
                        wrapperClassName="pibot-ext-mcp-tools-select-wrap"
                        value={root.mode}
                        disabled={saving}
                        aria-label={root.path}
                        onChange={(e) => handleToggleRootMode(root.id, e.target.value === 'rw' ? 'rw' : 'ro')}
                      >
                        <option value="ro">{copy.modeRo}</option>
                        <option value="rw">{copy.modeRw}</option>
                      </Select>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => handleRemoveRoot(root.id)}
                      >
                        {copy.removeRoot}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="pibot-ext-mcp-tools-row-wrap">
              <input
                type="text"
                className="pibot-ext-mcp-tools-input pibot-ext-mcp-tools-input-path"
                placeholder={copy.rootPathPlaceholder}
                value={newPath}
                onChange={(e) => setNewPath(e.target.value)}
              />
              <input
                type="text"
                className="pibot-ext-mcp-tools-input pibot-ext-mcp-tools-input-label"
                placeholder={copy.rootLabelPlaceholder}
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
              />
              <Select
                size="sm"
                wrapperClassName="pibot-ext-mcp-tools-select-wrap"
                value={newMode}
                onChange={(e) => setNewMode(e.target.value === 'rw' ? 'rw' : 'ro')}
              >
                <option value="ro">{copy.modeRo}</option>
                <option value="rw">{copy.modeRw}</option>
              </Select>
              <Button size="sm" variant="primary" disabled={saving || !newPath.trim()} onClick={() => void handleAddRoot()}>
                {copy.addRoot}
              </Button>
            </div>
            <p className="pibot-ext-mcp-tools-muted">{copy.secretsNotice}</p>
          </section>

          <section className="pibot-ext-mcp-tools-card">
            <div className="pibot-ext-mcp-tools-row pibot-ext-mcp-tools-timeout-row">
              <div className="pibot-ext-mcp-tools-text">
                <strong>{copy.timeoutTitle}</strong>
                <p className="pibot-ext-mcp-tools-muted">{copy.timeoutDesc}</p>
              </div>
              <div className="pibot-ext-mcp-tools-row-wrap pibot-ext-mcp-tools-nowrap">
                <input
                  type="number"
                  min={5}
                  max={120}
                  className="pibot-ext-mcp-tools-input pibot-ext-mcp-tools-input-num"
                  value={timeoutInput}
                  onChange={(e) => setTimeoutInput(e.target.value)}
                />
                <span className="pibot-ext-mcp-tools-muted">{copy.timeoutUnit}</span>
                <Button size="xs" variant="secondary" disabled={saving} onClick={handleSaveTimeout}>
                  {copy.saveTimeout}
                </Button>
              </div>
            </div>
          </section>

          <div className="pibot-ext-mcp-tools-group-list">
            <strong>{copy.toolsTitle}</strong>
            {(data?.groups ?? []).map((group) => {
              const items = toolsByGroup(group.id);
              const allEnabled = items.length > 0 && items.every((tool) => settings.enabledTools[tool.name] === true);
              const allDisabled = items.length > 0 && items.every((tool) => settings.enabledTools[tool.name] !== true);
              return (
                <section key={group.id} className="pibot-ext-mcp-tools-card" data-testid={`external-mcp-group-${group.id}`}>
                  <div className="pibot-ext-mcp-tools-row pibot-ext-mcp-tools-group-header">
                    <div className="pibot-ext-mcp-tools-text">
                      <strong>{isEn ? group.labelEn : group.labelZh}</strong>
                      <p className="pibot-ext-mcp-tools-muted">{isEn ? group.descEn : group.descZh}</p>
                    </div>
                    <div className="pibot-ext-mcp-tools-group-actions">
                      <Button
                        size="xs"
                        variant="secondary"
                        className="pibot-ext-mcp-tools-group-btn"
                        disabled={saving || allEnabled}
                        data-testid={`external-mcp-group-${group.id}-enable-all`}
                        onClick={() => handleToggleGroup(group.id, true)}
                      >
                        {copy.enableGroup}
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        className="pibot-ext-mcp-tools-group-btn"
                        disabled={saving || allDisabled}
                        data-testid={`external-mcp-group-${group.id}-disable-all`}
                        onClick={() => handleToggleGroup(group.id, false)}
                      >
                        {copy.disableGroup}
                      </Button>
                    </div>
                  </div>

                  <div className="pibot-ext-mcp-tools-group-list">
                    {items.map((tool) => {
                      const checked = settings.enabledTools[tool.name] === true;
                      return (
                        <div key={tool.name} className="pibot-ext-mcp-tools-tool-item">
                          <div className="pibot-ext-mcp-tools-text">
                            <div className="pibot-ext-mcp-tools-row-wrap">
                              <span className="pibot-ext-mcp-tools-tool-name">{tool.name}</span>
                              <span
                                className={`pibot-ext-mcp-tools-badge ${tool.risk === 'write' ? 'pibot-ext-mcp-tools-badge-write' : ''}`}
                              >
                                {tool.risk === 'write' ? copy.riskWrite : copy.riskRead}
                              </span>
                              {tool.requiresRoot && (
                                <span className="pibot-ext-mcp-tools-badge">
                                  {tool.requiresRoot === 'rw' ? copy.requiresRw : copy.requiresRo}
                                </span>
                              )}
                            </div>
                            <p className="pibot-ext-mcp-tools-muted">{isEn ? tool.descEn : tool.descZh}</p>
                          </div>
                          <Switch
                            className="pibot-ext-mcp-tools-switch"
                            checked={checked}
                            disabled={saving}
                            onCheckedChange={(next) => handleToggleTool(tool.name, next)}
                            aria-label={tool.name}
                          />
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
