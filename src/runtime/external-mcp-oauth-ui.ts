export interface OAuthConsentPageParams {
  clientName: string;
  clientId: string;
  clientType: 'dcr' | 'cimd';
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  resource: string;
  scope: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderOAuthConsentPage(params: OAuthConsentPageParams): string {
  const safeClientName = escapeHtml(params.clientName);
  const safeClientId = escapeHtml(params.clientId);
  const safeRedirectUri = escapeHtml(params.redirectUri);
  const safeResource = escapeHtml(params.resource);
  const safeScope = escapeHtml(params.scope);
  const isDcr = params.clientType === 'dcr';
  const clientTypeLabel = isDcr ? '动态注册客户端（未验证客户端）' : 'CIMD URL';
  const unverifiedNotice = isDcr
    ? '<p class="unverified-banner">未验证客户端：动态注册的名称由外部程序自行填写，请务必核对下方回调地址（redirect_uri）后再允许。</p>'
    : '';
  // JSON.stringify inside <script> escapes `<` to prevent `</script>` breakout.
  const payloadJson = JSON.stringify({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    code_challenge: params.codeChallenge,
    code_challenge_method: params.codeChallengeMethod,
    state: params.state,
    resource: params.resource,
    scope: params.scope,
    responseMode: 'json',
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权外部接入 - pi-bot</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f5f5f7;
      color: #111827;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #111318; color: #f3f4f6; }
      .card { background: #1b1f27 !important; border-color: #2d3340 !important; }
      .meta { background: #14171d !important; border-color: #2d3340 !important; color: #9ca3af !important; }
      .btn-deny { background: #232833 !important; color: #e5e7eb !important; border-color: #374151 !important; }
      .hint { color: #9ca3af !important; }
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 14px;
      padding: 24px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 600;
      line-height: 1.4;
    }
    .prompt {
      margin: 0 0 16px;
      font-size: 14px;
      line-height: 1.6;
    }
    .meta {
      background: #f9fafb;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      padding: 12px;
      font-size: 12px;
      line-height: 1.6;
      color: #4b5563;
      word-break: break-all;
      margin-bottom: 16px;
    }
    .meta div + div { margin-top: 4px; }
    .meta strong { color: inherit; font-weight: 600; }
    .redirect-highlight {
      padding: 8px 10px;
      border-radius: 7px;
      background: rgba(37, 99, 235, 0.08);
      border: 1px solid rgba(37, 99, 235, 0.28);
      margin-top: 6px;
      font-weight: 500;
    }
    .unverified-banner {
      margin: 0 0 12px;
      padding: 9px 11px;
      border-radius: 8px;
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.35);
      color: #b45309;
      font-size: 12px;
      line-height: 1.5;
    }
    @media (prefers-color-scheme: dark) {
      .unverified-banner { color: #fbbf24; }
    }
    .actions {
      display: flex;
      gap: 10px;
    }
    button {
      flex: 1;
      border-radius: 9px;
      padding: 10px 14px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn-allow {
      border: 1px solid transparent;
      background: #2563eb;
      color: #ffffff;
    }
    .btn-allow:hover { filter: brightness(1.06); }
    .btn-deny {
      border: 1px solid #d1d5db;
      background: #ffffff;
      color: #111827;
    }
    .btn-deny:hover { filter: brightness(0.97); }
    button:disabled { opacity: 0.6; cursor: default; }
    .error {
      display: none;
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.3);
      color: #dc2626;
      font-size: 12px;
    }
    .hint {
      margin-top: 14px;
      font-size: 12px;
      color: #6b7280;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>MCP 授权确认</h1>
    <p class="prompt">外部客户端「${safeClientName}」申请接入 pi-bot 的 MCP（列 Bot / 传话 / 派任务）</p>
    ${unverifiedNotice}
    <div class="meta">
      <div><strong>客户端 ID：</strong>${safeClientId}（${clientTypeLabel}）</div>
      <div class="redirect-highlight"><strong>回调地址（redirect_uri）：</strong>${safeRedirectUri}</div>
      <div><strong>资源地址：</strong>${safeResource}</div>
      <div><strong>授权范围：</strong>${safeScope}</div>
    </div>
    <div class="actions">
      <button type="button" id="btn-deny" class="btn-deny">拒绝</button>
      <button type="button" id="btn-allow" class="btn-allow">允许</button>
    </div>
    <div id="consent-error" class="error" role="alert"></div>
    <p class="hint">允许后该客户端将获得外部接入权限，来源统一显示为「外部接入」，你可随时在「设置 → MCP 服务」中撤销。</p>
  </main>
  <script>
    (function () {
      var basePayload = ${payloadJson};
      var allowBtn = document.getElementById('btn-allow');
      var denyBtn = document.getElementById('btn-deny');
      var errorBox = document.getElementById('consent-error');
      var pending = false;

      function submitDecision(decision) {
        if (pending) return;
        pending = true;
        allowBtn.disabled = true;
        denyBtn.disabled = true;
        errorBox.style.display = 'none';
        var body = Object.assign({}, basePayload, { decision: decision });
        fetch('/oauth/authorize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          credentials: 'same-origin',
          body: JSON.stringify(body)
        })
          .then(function (res) {
            return res.json().then(function (data) {
              return { ok: res.ok, status: res.status, data: data };
            });
          })
          .then(function (result) {
            if (result.data && typeof result.data.redirectTo === 'string' && result.data.redirectTo) {
              window.location.assign(result.data.redirectTo);
              return;
            }
            throw new Error((result.data && (result.data.error_description || result.data.error)) || ('HTTP ' + result.status));
          })
          .catch(function (err) {
            pending = false;
            allowBtn.disabled = false;
            denyBtn.disabled = false;
            errorBox.textContent = err && err.message ? err.message : '授权请求失败，请刷新页面重试';
            errorBox.style.display = 'block';
          });
      }

      allowBtn.addEventListener('click', function () { submitDecision('allow'); });
      denyBtn.addEventListener('click', function () { submitDecision('deny'); });
    })();
  </script>
</body>
</html>`;
}

export function renderOAuthErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} - pi-bot</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f5f5f7;
      color: #111827;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #111318; color: #f3f4f6; }
      .card { background: #1b1f27 !important; border-color: #2d3340 !important; }
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 14px;
      padding: 24px;
    }
    h1 { margin: 0 0 10px; font-size: 18px; }
    p { margin: 0; font-size: 14px; line-height: 1.6; opacity: 0.85; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}
