import React, { useCallback, useEffect, useState } from 'react';
import {
  Button,
  ConfirmDialog,
  Surface,
  Switch,
  copyText,
  useI18n,
} from 'pi-bot/client';
import {
  GITHUB_COMMON_EVENTS,
  type WebhookEndpointView,
  type WebhookEventStatus,
  type WebhookEventView,
} from '../shared/types.js';
import type { WebhooksApiClient } from './api';
import { getWebhooksCopy } from './i18n';

export interface WebhooksTabProps {
  botId: string | null;
  active: boolean;
  modalOpen: boolean;
  api: WebhooksApiClient;
}

function fullUrl(relativePath: string): string {
  if (typeof window === 'undefined') return relativePath;
  return `${window.location.origin}${relativePath}`;
}

function formatTs(ts: number | null): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

export const WebhooksTab: React.FC<WebhooksTabProps> = ({
  botId,
  active,
  modalOpen,
  api,
}) => {
  const { locale } = useI18n();
  const copy = getWebhooksCopy(locale);

  const [endpoints, setEndpoints] = useState<WebhookEndpointView[]>([]);
  const [events, setEvents] = useState<WebhookEventView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [newSource, setNewSource] = useState<'github' | 'generic'>('github');
  const [newEvents, setNewEvents] = useState<string[]>(['pull_request', 'issues', 'issue_comment']);
  const [newSecret, setNewSecret] = useState('');
  const [creating, setCreating] = useState(false);

  const [revealed, setRevealed] = useState<{ url: string; secret: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editSource, setEditSource] = useState('github');
  const [editEvents, setEditEvents] = useState<string[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpointView | null>(null);

  const loadData = useCallback(async () => {
    if (!botId) return;
    setLoading(true);
    setError(null);
    try {
      const [epList, evList] = await Promise.all([
        api.listEndpoints(botId),
        api.listEvents(botId, 20),
      ]);
      setEndpoints(epList);
      setEvents(evList);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, botId]);

  useEffect(() => {
    if (!modalOpen || !active || !botId) return;
    void loadData();
  }, [modalOpen, active, botId, loadData]);

  useEffect(() => {
    if (!modalOpen) {
      setRevealed(null);
      setEditingId(null);
      setDeleteTarget(null);
      setError(null);
    }
  }, [modalOpen]);

  useEffect(() => {
    setRevealed(null);
    setEditingId(null);
    setDeleteTarget(null);
    setError(null);
  }, [botId]);

  const handleCopy = async (key: string, value: string) => {
    try {
      await copyText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const toggleEventIn = (list: string[], ev: string): string[] =>
    list.includes(ev) ? list.filter((item) => item !== ev) : [...list, ev];

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!botId || creating) return;
    setCreating(true);
    setError(null);
    try {
      const created = await api.createEndpoint(botId, {
        name: newName.trim() || (newSource === 'github' ? 'GitHub' : 'Webhook'),
        source: newSource,
        events: newSource === 'github' ? newEvents : [],
        ...(newSecret.trim() ? { secret: newSecret.trim() } : {}),
      });
      setRevealed({ url: fullUrl(created.endpoint.url), secret: created.secret });
      setNewName('');
      setNewSecret('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (ep: WebhookEndpointView, next: boolean) => {
    if (!botId) return;
    setError(null);
    try {
      const updated = await api.updateEndpoint(botId, ep.id, { enabled: next });
      setEndpoints((prev) => prev.map((item) => (item.id === ep.id ? updated : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startEdit = (ep: WebhookEndpointView) => {
    setEditingId(ep.id);
    setEditName(ep.name);
    setEditSource(ep.source);
    setEditEvents([...ep.events]);
  };

  const handleSaveEdit = async () => {
    if (!botId || !editingId || savingEdit) return;
    setSavingEdit(true);
    setError(null);
    try {
      const updated = await api.updateEndpoint(botId, editingId, {
        name: editName.trim() || 'Webhook',
        source: editSource,
        events: editSource === 'github' ? editEvents : [],
      });
      setEndpoints((prev) => prev.map((item) => (item.id === editingId ? updated : item)));
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRotate = async (ep: WebhookEndpointView) => {
    if (!botId) return;
    setError(null);
    try {
      const rotated = await api.rotateSecret(botId, ep.id);
      setEndpoints((prev) => prev.map((item) => (item.id === ep.id ? rotated.endpoint : item)));
      setRevealed({ url: fullUrl(rotated.endpoint.url), secret: rotated.secret });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmDelete = async () => {
    if (!botId || !deleteTarget) return;
    setError(null);
    try {
      await api.deleteEndpoint(botId, deleteTarget.id);
      setEndpoints((prev) => prev.filter((item) => item.id !== deleteTarget.id));
      setDeleteTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const statusLabel = (status: WebhookEventStatus): string => {
    if (status === 'pending') return copy.statusPending;
    if (status === 'processing') return copy.statusProcessing;
    if (status === 'processed') return copy.statusProcessed;
    return copy.statusFailed;
  };

  if (!botId) return null;

  return (
    <div className="pibot-webhooks">
      <div className="pibot-webhooks-header">
        <h3 className="pibot-webhooks-title">{copy.title}</h3>
        <p className="pibot-webhooks-muted">{copy.subtitle}</p>
      </div>

      {error && <div className="pibot-webhooks-error" role="alert">{error}</div>}

      {revealed && (
        <div className="pibot-webhooks-banner">
          <div className="pibot-webhooks-row">
            <strong>{copy.oneTimeTitle}</strong>
            <Button size="xs" variant="ghost" onClick={() => setRevealed(null)}>
              {copy.dismissBtn}
            </Button>
          </div>
          <p className="pibot-webhooks-muted">{copy.oneTimeHint}</p>
          <div className="pibot-webhooks-field">
            <span className="pibot-webhooks-label">{copy.urlLabel}</span>
            <div className="pibot-webhooks-row">
              <code className="pibot-webhooks-mono">{revealed.url}</code>
              <Button size="xs" variant="secondary" onClick={() => void handleCopy('rev-url', revealed.url)}>
                {copiedKey === 'rev-url' ? copy.copiedBtn : copy.copyBtn}
              </Button>
            </div>
          </div>
          <div className="pibot-webhooks-field">
            <span className="pibot-webhooks-label">{copy.secretValueLabel}</span>
            <div className="pibot-webhooks-row">
              <code className="pibot-webhooks-mono">{revealed.secret}</code>
              <Button size="xs" variant="secondary" onClick={() => void handleCopy('rev-sec', revealed.secret)}>
                {copiedKey === 'rev-sec' ? copy.copiedBtn : copy.copyBtn}
              </Button>
            </div>
          </div>
        </div>
      )}

      <Surface className="pibot-webhooks-card">
        <strong>{copy.createTitle}</strong>
        <form className="pibot-webhooks" onSubmit={(e) => void handleCreate(e)}>
          <div className="pibot-webhooks-grid">
            <label className="pibot-webhooks-field">
              <span className="pibot-webhooks-label">{copy.nameLabel}</span>
              <input
                className="pibot-webhooks-input"
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={copy.namePlaceholder}
              />
            </label>
            <label className="pibot-webhooks-field">
              <span className="pibot-webhooks-label">{copy.sourceLabel}</span>
              <select
                className="pibot-webhooks-select"
                value={newSource}
                onChange={(e) => setNewSource(e.target.value === 'generic' ? 'generic' : 'github')}
              >
                <option value="github">{copy.sourceGithub}</option>
                <option value="generic">{copy.sourceGeneric}</option>
              </select>
            </label>
          </div>

          {newSource === 'github' && (
            <div className="pibot-webhooks-field">
              <span className="pibot-webhooks-label">{copy.eventsLabel}</span>
              <div className="pibot-webhooks-chips">
                {GITHUB_COMMON_EVENTS.map((ev) => (
                  <button
                    key={ev}
                    type="button"
                    className="pibot-webhooks-chip"
                    data-selected={newEvents.includes(ev) ? 'true' : 'false'}
                    onClick={() => setNewEvents((prev) => toggleEventIn(prev, ev))}
                  >
                    {ev}
                  </button>
                ))}
              </div>
              <span className="pibot-webhooks-muted">{copy.eventsHint}</span>
            </div>
          )}

          <label className="pibot-webhooks-field">
            <span className="pibot-webhooks-label">{copy.secretLabel}</span>
            <input
              className="pibot-webhooks-input"
              type="text"
              value={newSecret}
              onChange={(e) => setNewSecret(e.target.value)}
              placeholder={copy.secretPlaceholder}
            />
          </label>

          <div>
            <Button type="submit" size="sm" variant="primary" disabled={creating}>
              {creating ? copy.creatingBtn : copy.createBtn}
            </Button>
          </div>
        </form>
      </Surface>

      <Surface className="pibot-webhooks-card">
        <strong>{copy.endpointsTitle}</strong>
        {endpoints.length === 0 ? (
          <p className="pibot-webhooks-muted">{copy.emptyEndpoints}</p>
        ) : (
          endpoints.map((ep) => {
            const epUrl = fullUrl(ep.url);
            const isEditing = editingId === ep.id;
            return (
              <div key={ep.id} className="pibot-webhooks-endpoint">
                {isEditing ? (
                  <>
                    <div className="pibot-webhooks-grid">
                      <input
                        className="pibot-webhooks-input"
                        type="text"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                      />
                      <select
                        className="pibot-webhooks-select"
                        value={editSource}
                        onChange={(e) => setEditSource(e.target.value)}
                      >
                        <option value="github">{copy.sourceGithub}</option>
                        <option value="generic">{copy.sourceGeneric}</option>
                      </select>
                    </div>
                    {editSource === 'github' && (
                      <div className="pibot-webhooks-chips">
                        {GITHUB_COMMON_EVENTS.map((ev) => (
                          <button
                            key={ev}
                            type="button"
                            className="pibot-webhooks-chip"
                            data-selected={editEvents.includes(ev) ? 'true' : 'false'}
                            onClick={() => setEditEvents((prev) => toggleEventIn(prev, ev))}
                          >
                            {ev}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="pibot-webhooks-row-wrap">
                      <Button size="xs" variant="primary" disabled={savingEdit} onClick={() => void handleSaveEdit()}>
                        {copy.saveBtn}
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => setEditingId(null)}>
                        {copy.cancelBtn}
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="pibot-webhooks-row">
                      <div className="pibot-webhooks-row-wrap">
                        <strong>{ep.name}</strong>
                        <span className="pibot-webhooks-badge">{ep.source}</span>
                        <span className="pibot-webhooks-muted">
                          {ep.events.length > 0 ? ep.events.join(', ') : copy.allEvents}
                        </span>
                      </div>
                      <Switch
                        checked={ep.enabled}
                        onCheckedChange={(checked: boolean) => void handleToggle(ep, checked)}
                        aria-label={ep.name}
                      />
                    </div>
                    <div className="pibot-webhooks-row">
                      <code className="pibot-webhooks-mono">{epUrl}</code>
                      <Button size="xs" variant="secondary" onClick={() => void handleCopy(`url-${ep.id}`, epUrl)}>
                        {copiedKey === `url-${ep.id}` ? copy.copiedBtn : copy.copyBtn}
                      </Button>
                    </div>
                    <div className="pibot-webhooks-row">
                      <span className="pibot-webhooks-muted">
                        {copy.prefixLabel}: {ep.secretPrefix}… · {copy.lastEventLabel}:{' '}
                        {ep.lastEventAt ? formatTs(ep.lastEventAt) : copy.neverReceived}
                      </span>
                      <div className="pibot-webhooks-row-wrap">
                        <Button size="xs" variant="ghost" onClick={() => startEdit(ep)}>
                          {copy.editBtn}
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => void handleRotate(ep)}>
                          {copy.rotateBtn}
                        </Button>
                        <Button size="xs" variant="danger" onClick={() => setDeleteTarget(ep)}>
                          {copy.deleteBtn}
                        </Button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </Surface>

      <Surface className="pibot-webhooks-card">
        <div className="pibot-webhooks-row">
          <strong>{copy.eventsTitle}</strong>
          <Button size="xs" variant="ghost" disabled={loading} onClick={() => void loadData()}>
            {copy.refreshBtn}
          </Button>
        </div>
        {events.length === 0 ? (
          <p className="pibot-webhooks-muted">{copy.emptyEvents}</p>
        ) : (
          events.map((ev) => (
            <div key={ev.id} className="pibot-webhooks-event">
              <div className="pibot-webhooks-row">
                <span className="pibot-webhooks-row-wrap">
                  <span className={`pibot-webhooks-badge pibot-webhooks-badge--${ev.status}`}>
                    {statusLabel(ev.status)}
                  </span>
                  <span>{ev.summary || `${ev.source}${ev.eventType ? ` · ${ev.eventType}` : ''}`}</span>
                </span>
                <span className="pibot-webhooks-muted">{formatTs(ev.createdAt)}</span>
              </div>
              {ev.error && <span className="pibot-webhooks-muted">{ev.error}</span>}
            </div>
          ))
        )}
      </Surface>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open: boolean) => {
          if (!open) setDeleteTarget(null);
        }}
        title={copy.deleteConfirmTitle}
        description={copy.deleteConfirmDesc}
        confirmText={copy.deleteBtn}
        cancelText={copy.cancelBtn}
        variant="danger"
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};
