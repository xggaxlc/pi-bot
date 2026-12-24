# External Channels

External Channels let a trusted, installed Node extension connect a chat protocol to an existing native Bot. They do not add a public platform endpoint, a vendor SDK, or a new administrator credential. The adapter handles the upstream protocol; the platform handles routing, authorization, native turns, durable input, and a text-only outbox.

## Register and bind an adapter

1. Install a reviewed extension with `runtime: "node"`, `daemon: true` and `channelAdapter: true` using the normal Feature Extensions installation and enablement flow. Channel adapters cannot declare ordinary extension tools, UI or commands. Use the standard authenticated `/health` handshake and echo `PI_BOT_EXT_NONCE`.
2. As the instance operator, set the extension scope to the intended Bots and save `channelBindings` in its normal extension config (PUT `/api/extensions/:extId/state` through a trusted admin client). A binding is not a credential.
3. Independently configure the adapter's upstream account and authentication. Use a transport-authenticated sender identity, not a display name or unchecked JSON. Keep upstream credentials in the adapter's own protected configuration, not in the extension config returned by the settings API. Never forward the loopback Host token or a platform session cookie to an upstream client.

Example settings patch (replace `guide` and `helper` with native Bot IDs):

```json
{
  "scope": { "scope": "selected", "bots": ["guide"] },
  "config": {
    "channelBindings": {
      "support": {
        "botId": "guide",
        "appId": "demo-app",
        "tenantId": "demo-tenant",
        "directSenders": ["alice"],
        "groupSenders": { "support-room": ["alice", "bob"] },
        "skills": ["public-faq"],
        "collaborators": ["helper"],
        "allowProactive": false,
        "useBotSoul": false
      }
    }
  }
}
```

The last four fields are optional and default to no access. `useBotSoul` lets the model use the Bot's **current** SOUL for channel turns, including for the explicitly approved collaborator. Enable it only after reviewing both personas for external use; never put secrets or private directions in them. By default the channel uses the Bot's identity and model, not the private SOUL file. Skills likewise must be reviewed for external use, and the source Bot must have its skills plugin enabled. Only the allowed skill's body is read, not its files, paths, or scripts. Delegation requires the source Bot's collaboration plugin and an effective `bot.message: allow`; `ask` and `deny` both fail closed. The collaborator gets a separate text-only conversation with no tools or private history.

Scope and allowlists are checked both on inbound and before delivery. Change or remove an allowlist to revoke access; anything already delivered outside the platform cannot be recalled. Use a new binding or upstream identity when changing the intended audience rather than recycling identifiers. In a group, the adapter decides which messages count as addressed to the Bot (for example, mentions); replies still go into that group and may be visible to its other members.

## Adapter SDK: loopback Host API v1

Make requests from the extension daemon to `PI_BOT_HOST_URL` with `Authorization: Bearer <PI_BOT_HOST_TOKEN>`. This per-process token authorizes only the channel endpoints for a channel adapter, never ordinary Host state, cards, replies, or secrets. A regular extension token cannot use channel endpoints. These endpoints are not exposed on the web UI/API port.

- **POST `/host/channels/inbound`**: authenticate the upstream message first, then submit the normalized object below. IDs are case-sensitive ASCII (1–160 characters; letters/digits first, followed by letters, digits, `_.:@+-`). Text is UTF-8, at most 16,000 bytes. `eventId` and `messageId` must each be stable and unique for that app + tenant within the binding. Return success upstream only after Host responds `202 accepted` or `200 duplicate`; retry transient failures with the same IDs. An unbound or disallowed source returns 403. A successful response means durable admission, not a delivered reply. Messages in each source session execute in order; use the upstream room/peer as `chatId` and the verified participant as `senderId`.
- **GET `/host/channels/outbox`**: returns `{ "deliveries": [...] }`, in order, up to 40 current deliveries for this adapter. Each item contains `bindingId`, `appId`, `tenantId`, `chatType`, `chatId`, `senderId`, `replyTo` (original message ID), `deliveryId`, `kind` (`reply`, `collaboration`, or `proactive`), and `text`. Only send to this route; never fall back to another chat. For `reply` only the settled assistant's text is sent—not reasoning, tool calls, progress or internal events. An unanswered turn gets a generic notice.
- **POST `/host/channels/ack`** with `{ "deliveryId": "…" }`: after the upstream delivery succeeds. Without an ack, the same item and ID are available again, including after restart. Use the ID as the upstream idempotency key when supported; platform-to-adapter delivery is at least once.
- **POST `/host/channels/send`** with `{ "bindingId": "support", "messageId": "msg-1", "sendId": "notice-1", "text": "…" }`: proactively queue text **only** to a formerly admitted, still-approved source in that binding, and only when `allowProactive` is set. The operation cannot specify a different chat or insert messages into the Bot's conversation. Keep `sendId` stable on retry, unique within the binding/app/tenant.

```json
{
  "bindingId": "support",
  "appId": "demo-app",
  "tenantId": "demo-tenant",
  "chatType": "direct",
  "chatId": "dm-alice",
  "senderId": "alice",
  "eventId": "event-1",
  "messageId": "msg-1",
  "text": "Hello"
}
```

## Local example and boundaries

Copy [the file-based example adapter](../examples/external-channel-file/) into the instance's extensions directory and configure the example binding. While the extension runs, atomically place the JSON above as `demo/in-1.json` inside its directory. The adapter uses a private local directory as its trust boundary: no web listener except the extension's loopback health check. It writes `demo/out-<deliveryId>.json`; submitting another event with the same source and distinct IDs continues the conversation. This fixture is not intended as an Internet-facing adapter.

A channel session is isolated by adapter, binding, Bot, app, tenant, chat type, chat, and sender. The separate durable runtime does not mount ordinary plugins, recall, owner profile, workspace rules, file access, credentials, other threads, admin approvals, or the task board. The optional collaboration uses the native model runtime, not an internal Bot DM or a board-task receipt. In-flight model generations may be resumed after restart; no new submission is admitted for an already committed request. Ordinary Pi-bot backup/export, history UI, metrics, and retention do not manage channel state in this first version. Stop the instance before copying or removing both `channels.db` and `channels-runtime.db` together; treat both as private conversation data. Attachments, streaming and automatic proactive schedules are not part of v1.

The process-token restriction is an API boundary, not an operating-system sandbox. Like ordinary Node extensions, channel adapters run as the instance account. Only install trusted adapter code, and review the SOUL, skills and collaboration targets before allowing them to receive external data.
