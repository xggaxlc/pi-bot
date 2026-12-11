# pi-bot 浏览器扩展（MVP）

给 pi-bot 平台的 Bot 一双手：扩展连上平台后，Bot 可以对**当前标签组**里的页面取快照、
点击、填写、读取、滚动、导航、截图。写操作（click/fill/navigate）走平台既有工具审批。

## 安装（开发者模式加载已解压）

1. 打开 `chrome://extensions`，右上角开「开发者模式」。
2. 点「加载已解压的扩展程序」，选这个目录（仓库里是 `tools/browser-extension/`；
   日常使用建议拷一份到仓库外稳定路径，见测试验收记录）。
3. 固定 `key` 在 manifest 里，手动加载的扩展 ID 因此稳定（重装不变）。

## 连接平台（配对一次，任意 Bot 可用）

token 绑「浏览器资产」（这台浏览器的扩展），不再绑单个 Bot：配对一次后，
平台里任何 Bot 都能经中继使用已连接的资产。

### 网页一键配对（推荐）

1. 在平台 Web 页打开「设置 → 功能扩展 → 浏览器」分区，点「连接此浏览器」→「允许」。
2. 页面把一次性配对凭证直接发给扩展，扩展自动连接；状态显示「已连接」即成功。
   需在同一浏览器、且平台页以 `http://localhost` 或 `http://127.0.0.1` 打开。

### 手动兜底（粘 token）

1. 在同一分区点「生成手动 token」复制，或登录后调 `POST /api/ext/pairing-token`（body 可带 `{"label":"名称"}`），
   或在测试机上用 `node scripts/mint-browser-ext-token.mjs --out <文件>`。
2. 点扩展图标打开 popup，填平台 WebSocket 地址（默认 `ws://127.0.0.1:3214/api/ext/ws`）
   与资产 token（`pbt_…`），点「连接」。

### 工作标签页（按对话隔离）

每个对话在扩展里有自己的工作标签页（作用域按对话隔离、互不覆盖），
在同一个 `pi-bot` 标签组内。直接对 Bot 说网址，`browser_navigate` 会为本对话
自动新建工作页；popup 的「接管当前标签页」把当前页绑到默认作用域，
仅当要操作已打开页面（且不用对话上下文）时才需要。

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
