# pi-bot 浏览器扩展（MVP）

给 pi-bot 平台的 Bot 一双手：扩展连上平台后，Bot 可以对**当前标签组**里的页面取快照、
点击、填写、读取、滚动、导航、截图。写操作（click/fill/navigate）走平台既有工具审批。

## 安装（开发者模式加载已解压）

1. 打开 `chrome://extensions`，右上角开「开发者模式」。
2. 点「加载已解压的扩展程序」，选这个目录（仓库里是 `tools/browser-extension/`；
   日常使用建议拷一份到仓库外稳定路径，见测试验收记录）。
3. 固定 `key` 在 manifest 里，手动加载的扩展 ID 因此稳定（重装不变）。

## 连接平台

1. 先在平台铸造配对 token：登录后 `POST /api/ext/pairing-token`（body `{"botId":"<id>"}`），
   或在测试机上用 `node scripts/mint-browser-ext-token.mjs --bot-id <id> --out <文件>`。
2. 点扩展图标打开 popup，填：
   - 平台 WebSocket 地址，默认 `ws://127.0.0.1:3214/api/ext/ws`（换成你实例的地址+端口）；
   - 绑定 Bot ID（可选，填了必须与 token 绑定一致）；
   - 配对 token（`pbt_…`）。
3. 点「连接」。状态行显示「已连接（Bot …）」即成功；失败会退避重试。
4. 在要操作的页面点 popup 的「接管当前标签页」，该页加入标签组 `pi-bot`；
   之后 Bot 的操作只作用于这个组。
   不接管也能用：直接对 Bot 说要打开的网址，`browser_navigate` 会自动新建工作标签页加入该组；接管只用于换绑到已打开的页面。

## 工具（Bot 侧）

`browser_snapshot` / `browser_click` / `browser_fill` / `browser_read` /
`browser_scroll` / `browser_navigate` / `browser_screenshot`（先 `tool_search` 再调）。

- 快照返回元素 uid 列表（tag/role、名称、type、是否禁用、是否在视口内）、标签页列表与
  最近控制台报错。uid 只在当次快照内有效，页面导航后失效、须重取。
- 密码框（`type=password`）不进快照、不可读不可填；cookie/session 不上传。
- 控制台报错由 MAIN world 缓冲（上限 50 条/标签页），随快照一起回。

## 文件

- `manifest.json`：MV3 清单（固定 key；私钥在仓库外，不入库）
- `sw.js`：service worker（WebSocket 保活/重连、tab 组、六个原语执行）
- `lib/logic.js`：纯逻辑（URL 拼装、退避、快照序列化、密码过滤），有 node 单测
- `popup.html/js`：地址/token 填写、连接状态、接管当前标签页
- `content/console-main.js`：页面 console.error / window 错误缓冲（MAIN world）
- `content/console-bridge.js`：把缓冲转给 service worker（ISOLATED world）
