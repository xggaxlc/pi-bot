import type { ExtensionActionPayload } from '../types';

export const MAX_IFRAME_HTML_BYTES = 128 * 1024;
export const MIN_IFRAME_HEIGHT = 80;
export const MAX_IFRAME_HEIGHT = 640;
export const DEFAULT_IFRAME_HEIGHT = 220;

export const IFRAME_SANDBOX_ATTR = 'allow-scripts allow-forms';

/**
 * Strict CSP enforced inside every sandboxed `srcdoc` extension widget:
 * - Zero outbound HTTP/fetch/XHR/image/script requests (`default-src 'none'; connect-src 'none'; form-action 'none'`)
 * - Self-contained inline scripts/styles + data/blob images only.
 */
export const IFRAME_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';";

export const SYNCED_THEME_CSS_VARS = [
  '--bg-app',
  '--bg-surface',
  '--bg-surface-2',
  '--bg-elevated',
  '--bg-hover',
  '--bg-active',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--border-subtle',
  '--border-strong',
  '--accent-brand',
  '--accent-brand-fg',
  '--accent-brand-soft',
  '--radius-md',
  '--radius-lg',
  '--font-sans',
  '--font-mono',
] as const;

export interface IframeThemeSnapshot {
  theme: 'light' | 'dark';
  cssVars: Record<string, string>;
}

const FALLBACK_LIGHT_VARS: Record<string, string> = {
  '--bg-app': '#f8fafc',
  '--bg-surface': '#ffffff',
  '--bg-surface-2': '#f1f5f9',
  '--bg-elevated': '#ffffff',
  '--bg-hover': '#f1f5f9',
  '--bg-active': '#e2e8f0',
  '--text-primary': '#0f172a',
  '--text-secondary': '#475569',
  '--text-muted': '#64748b',
  '--border-subtle': '#e2e8f0',
  '--border-strong': '#cbd5e1',
  '--accent-brand': '#2563eb',
  '--accent-brand-fg': '#ffffff',
  '--accent-brand-soft': 'rgba(37, 99, 235, 0.12)',
  '--radius-md': '8px',
  '--radius-lg': '12px',
};

const FALLBACK_DARK_VARS: Record<string, string> = {
  '--bg-app': '#0f172a',
  '--bg-surface': '#1e293b',
  '--bg-surface-2': '#334155',
  '--bg-elevated': '#1e293b',
  '--bg-hover': '#334155',
  '--bg-active': '#475569',
  '--text-primary': '#f8fafc',
  '--text-secondary': '#cbd5e1',
  '--text-muted': '#94a3b8',
  '--border-subtle': '#334155',
  '--border-strong': '#475569',
  '--accent-brand': '#3b82f6',
  '--accent-brand-fg': '#ffffff',
  '--accent-brand-soft': 'rgba(59, 130, 246, 0.18)',
  '--radius-md': '8px',
  '--radius-lg': '12px',
};

export function clampIframeHeight(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_IFRAME_HEIGHT;
  return Math.min(MAX_IFRAME_HEIGHT, Math.max(MIN_IFRAME_HEIGHT, Math.round(raw)));
}

/** Reads current host light/dark mode and CSS custom properties safely (SSR-safe). */
export function readDocumentThemeSnapshot(): IframeThemeSnapshot {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { theme: 'light', cssVars: { ...FALLBACK_LIGHT_VARS } };
  }
  const root = document.documentElement;
  const isDark =
    root.classList.contains('dark') ||
    root.dataset.theme === 'dark' ||
    (root.dataset.theme !== 'light' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme: 'light' | 'dark' = isDark ? 'dark' : 'light';
  const defaults = isDark ? FALLBACK_DARK_VARS : FALLBACK_LIGHT_VARS;
  const computed = window.getComputedStyle(root);
  const cssVars: Record<string, string> = {};
  for (const name of SYNCED_THEME_CSS_VARS) {
    const val = computed.getPropertyValue(name).trim();
    if (val) {
      cssVars[name] = val;
    } else if (defaults[name]) {
      cssVars[name] = defaults[name];
    }
  }
  return { theme, cssVars };
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildCssVarDecls(cssVars: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(cssVars)) {
    if (!/^--[a-zA-Z0-9_-]+$/.test(k)) continue;
    const cleanVal = String(v).replace(/[;<>{}]/g, '').trim();
    if (cleanVal) lines.push(`${k}: ${cleanVal};`);
  }
  return lines.join(' ');
}

function buildBridgeBootstrap(channel: string, theme: 'light' | 'dark', cssVars: Record<string, string>): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${IFRAME_SANDBOX_CSP}">`;
  const baseStyle = `<style id="pi-bot-sandbox-theme">:root{color-scheme:${theme};${buildCssVarDecls(cssVars)}}html,body{margin:0;padding:0;background:transparent;color:var(--text-primary,#0f172a);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:13px;line-height:1.5;}*{box-sizing:border-box;}</style>`;
  const bridgeScript = `<script>(function(){var ch=${escapeJsonForScript(channel)};var listeners=[];function applyTheme(t,vars){var r=document.documentElement;if(t==='dark'||t==='light'){r.dataset.theme=t;r.style.colorScheme=t;api.theme=t;}if(vars&&typeof vars==='object'){for(var k in vars){if(Object.prototype.hasOwnProperty.call(vars,k)&&/^--[a-zA-Z0-9_-]+$/.test(k)){r.style.setProperty(k,String(vars[k]));}}}}var api={theme:${escapeJsonForScript(theme)},data:null,disabled:false,postAction:function(actionId,payload){if(typeof actionId!=='string'||!actionId.trim())return;var msg={type:'pi-bot:action',channel:ch,actionId:actionId.trim()};if(payload&&typeof payload==='object'){if(payload.values&&typeof payload.values==='object')msg.values=payload.values;if(Array.isArray(payload.selectedIds))msg.selectedIds=payload.selectedIds;if(typeof payload.customText==='string')msg.customText=payload.customText;}window.parent.postMessage(msg,'*');},resize:function(height){if(typeof height==='number'&&isFinite(height)){window.parent.postMessage({type:'pi-bot:resize',channel:ch,height:height},'*');}},onMessage:function(fn){if(typeof fn==='function')listeners.push(fn);return function(){var i=listeners.indexOf(fn);if(i>=0)listeners.splice(i,1);};},ready:function(){window.parent.postMessage({type:'pi-bot:ready',channel:ch},'*');}};window.addEventListener('message',function(ev){var d=ev.data;if(!d||typeof d!=='object'||d.channel!==ch)return;if(d.type==='pi-bot:init'||d.type==='pi-bot:theme'){applyTheme(d.theme,d.cssVars);}if(d.type==='pi-bot:init'||d.type==='pi-bot:update'){if('data' in d)api.data=d.data;if(typeof d.disabled==='boolean')api.disabled=d.disabled;}for(var i=0;i<listeners.length;i++){try{listeners[i](d);}catch(_e){}}});window.piBot=api;if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){api.ready();});}else{api.ready();}})();</script>`;
  return `${cspMeta}${baseStyle}${bridgeScript}`;
}

/**
 * Wraps self-contained extension HTML into a CSP-hardened `srcdoc` document with
 * theme CSS variables and a channel-authenticated `window.piBot` postMessage bridge.
 */
export function buildSandboxedSrcdoc(input: {
  html: string;
  channel: string;
  theme: 'light' | 'dark';
  cssVars: Record<string, string>;
}): string {
  const bootstrap = buildBridgeBootstrap(input.channel, input.theme, input.cssVars);
  const raw = input.html.trim();

  if (/<head[\s>]/i.test(raw)) {
    return raw.replace(/<head([^>]*)>/i, `<head$1>${bootstrap}`);
  }
  if (/<html[\s>]/i.test(raw)) {
    return raw.replace(/<html([^>]*)>/i, `<html$1><head>${bootstrap}</head>`);
  }
  return `<!DOCTYPE html><html data-theme="${input.theme}"><head><meta charset="utf-8">${bootstrap}</head><body>${raw}</body></html>`;
}

export type ParsedIframeMessage =
  | { type: 'pi-bot:ready' }
  | { type: 'pi-bot:resize'; height: number }
  | { type: 'pi-bot:action'; payload: ExtensionActionPayload };

function sanitizePlainRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = v;
  }
  return out;
}

/**
 * Strictly validates an inbound `postMessage` payload from a sandboxed extension iframe.
 * Rejects any message whose channel nonce does not match `expectedChannel`.
 */
export function parseIframeMessage(raw: unknown, expectedChannel: string): ParsedIframeMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.channel !== expectedChannel) return null;

  if (msg.type === 'pi-bot:ready') {
    return { type: 'pi-bot:ready' };
  }
  if (msg.type === 'pi-bot:resize') {
    if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return null;
    return { type: 'pi-bot:resize', height: clampIframeHeight(msg.height) };
  }
  if (msg.type === 'pi-bot:action') {
    const actionId = typeof msg.actionId === 'string' ? msg.actionId.trim() : '';
    if (!actionId || actionId.length > 64) return null;
    const values = sanitizePlainRecord(msg.values);
    const selectedIds = Array.isArray(msg.selectedIds)
      ? msg.selectedIds.filter((x): x is string => typeof x === 'string')
      : undefined;
    const customText = typeof msg.customText === 'string' ? msg.customText.slice(0, 4000) : undefined;
    return {
      type: 'pi-bot:action',
      payload: {
        actionId,
        ...(values ? { values } : {}),
        ...(selectedIds ? { selectedIds } : {}),
        ...(customText !== undefined ? { customText } : {}),
      },
    };
  }
  return null;
}
