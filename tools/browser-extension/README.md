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

### 手动连接（粘 token）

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

`browser_snapshot` / `browser_click` / `browser_fill` / `browser_upload` / `browser_read` /
`browser_scroll` / `browser_navigate` / `browser_screenshot`（先 `tool_search` 再调）。

- 快照返回元素 uid 列表（tag/role、名称、type、是否禁用、是否在视口内，文件控件标 `[文件控件]`）、标签页列表与
  最近控制台报错。uid 只在当次快照内有效，页面导航后失效、须重取。
- 文件选择口（`input[type=file]`、关联 `<label>` 或 JS 调起 `input.click()`）在 Bot `browser_click` 前布防拦截，
  不弹出系统原生选择器，直接提示改用 `browser_upload`。
- 密码框（`type=password`）不进快照、不可读不可填；cookie/session 不上传。
- 控制台报错由 MAIN world 缓冲（上限 50 条/标签页），随快照一起回。

## 文件

- `manifest.json`：MV3 清单（固定 key；私钥在仓库外，不入库）
- `icons/`：平台 logo SVG 与 16/32/48/128 PNG 扩展图标
- `sw.js`：service worker（WebSocket 保活/重连、tab 组、八个原语执行）
- `lib/logic.js`：纯逻辑（URL 拼装、退避、快照序列化、密码过滤、文件选择口判定），有 node 单测
- `lib/cursor-motion.js`：虚拟光标弧线运动规划，有 node 单测
- `popup.html/css/js`：连接状态、手动连接/高级折叠区、接管当前页、光标开关与停止按钮
- `content.js`：全框架快照采集与 click 文件选择口一次性捕获拦截（ISOLATED world）
- `content/file-guard-main.js`：Bot click 短窗口内拦截 JS 调起的 `input.click()` / `showPicker()`（MAIN world）
- `content/console-main.js`：页面 console.error / window 错误缓冲（MAIN world）
- `content/console-bridge.js`：把缓冲转给 service worker（ISOLATED world）
