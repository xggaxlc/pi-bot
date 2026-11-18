# Direct ChatGPT restoration candidate

This candidate restores a **browser-based direct Sign in with ChatGPT** connection, not a Codex device-code substitute. It is a review candidate, not a production migration or claim that every account/model has been validated.

## Implemented

- Independent native `openai` ModelRuntime for direct OAuth; existing API-key runtime/configuration is unchanged. SDK owns browser PKCE/state, callback verification, token exchange, locked refresh and credential storage. No OAuth copy, broker, dependency patch or private SDK import.
- Stable application identity `chatgpt-subscription` is decoded before native SDK model lookup. Native provider remains `openai`; inference preserves the exact account model ID. The Models facade dispatches list/type/auth/stream/complete/deferred/image/classifier operations without a mutable global connection selector, and preserves ModelRuntime methods required by the application.
- Direct account catalog uses the existing direct resource contract (`https://api.openai.com/v1/models`, `models[].slug`) with only SDK-resolved direct credentials. Uses existing DNS-pinned guard, zero redirects, bounded response and timeout. Failure retains the same connection's last catalog with stale status; login/logout clear account lists. Key-style `data[]` is not treated as this account contract.
- Only IDs with exact Responses metadata in the native catalog are currently runnable. Other discovered IDs are shown as **unknown / not selectable**, not given guessed reasoning, window, output limits or cost. No approximate ID matching.
- Single ChatGPT subscription card with status, account-model chips, reconnect/change account/real refresh/disconnect. API keys stay in existing provider cards and retain their provider-refresh action. Owner-only auth routes and existing logout/cancellation protections remain in force.
- Direct disconnection blocks request dispatch even for an already-held model reference. It never falls back to an API key. Existing legacy credentials are not automatically revoked, read for migration or rewritten.

## Scope and remaining limitations

1. Added HTTP -> two real Bot Harness concurrent direct/key tests, plus native browser authorization with mock callbacks, cancellation, port-conflict retry, refresh, 401 isolation and logout. Real Chrome UI at 390px exercised login/cancel/invalid-callback failure/success/refresh/disconnect and both themes. Tests are not a claim of real account acceptance.
2. New unknown models (including any particular user-reported new model) are not claimed runnable. They remain visible with exact IDs and explicitly unknown capabilities. Existing SDK model configuration is retained; no additional generic capability editor was added, per the request to keep restoration simple. No default 32k/4096/free metadata is presented as vendor truth.
3. Catalog remains in memory, but authenticated startup/reload now asynchronously refreshes it and updates the picker after synchronization. Failure is marked stale/unavailable, not a successful cached refresh. Account email is not extracted from tokens: SDK CredentialInfo has only provider/type, no trusted account email. The card truthfully says connected account, rather than decoding an unverified token to invent identity.
4. SDK direct browser auth requires server callback port 1455 before issuing a link. Pasting a full callback is the SDK's existing race, not a no-listener option. A safe error-code projection now surfaces the occupied-port reason and retry guidance; HTTP integration covers port conflict followed by cancellation and successful retry.
5. OpenAI website authorized-app naming/usage controls and real account compatibility have not been verified. `agentName: pi-bot` is an SDK-supported display hint, not authority to reuse an old application's private registration.
6. The direct directory shape is from the previous direct application's contract and matching SDK resource/scope; a new real-account request has deliberately not been made. Maintainer acceptance of the application directory adapter is still requested in #415.
7. Auth cancellation during the directory network stage remains bounded by the existing guard timeout, not an independently abortable fetch. SDK direct scope uses chat Responses; other native operations preserve explicit SDK unsupported-operation behavior. Provider-object chat streams now use the same guarded Models route; iterator failures emit a sanitized terminal error. A full arbitrary extension/virtual-provider compatibility matrix is not claimed.

## Validation

Node 26.13.0, allowlist isolation runner, independent HOME/data/agent/tmp, test/offline mode. All newly added account traffic is mocked; no production data, credentials, broker or real subscription requests.

- `npm run check`: **2200 pass / 0 fail / 0 skip**; types, temporary web build/precompression, deploy-facts, rg, lint pass.
- `npm run test:empty-home`: **2200 pass / 0 fail / 0 skip**. An initial run lacked rg in PATH; repeated with the declared toolchain PATH and passed.
- `npm run prompt:snapshot`: **5/5**, unchanged and within budget.
- Actual negative control: removing the no-fallback dispatch guard makes the new logout test fail (`Missing expected exception`); guard restored before final gates.
- No deployment, restart, automatic logout, migration or production changes.
