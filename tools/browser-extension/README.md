# pi-bot 浏览器扩展

扩展连上平台后，Bot 可对当前对话的 `pi-bot` 标签组执行快照、查找、交互、等待、抓包、模拟视口与（可选）脚本执行。各工具用法与参数见 `prompts/tools/browser_*.md` 与工具定义；本文只保留安装、连接、隔离、分级口径与跨工具约束。

## 安装（开发者模式）

1. 打开 `chrome://extensions`，右上角开启「开发者模式」。
2. 点「加载已解压的扩展程序」，选择 `tools/browser-extension/`（日常建议拷到仓库外稳定路径）。
3. `manifest.json` 固定了 `key`，重装后扩展 ID 不变。

## 连接平台

令牌绑定「浏览器资产」（不绑单个 Bot）；登录一次后，平台内任意 Bot 均可经中继调用。

1. 打开扩展 popup，填**名称**（必填，≤ 30 字，默认由系统与浏览器生成，重开弹窗自动预填）。
2. 填 pi-bot 地址（如 `http://127.0.0.1:3214` 或 `https://pi-bot.example.com`）与访问密码（无密码留空）；密码不写 storage。
3. 点「连接」，显示「已连接 · <名称>」即成功。连上后先发 `hello` 帧上报 `manifest.version` 供设置页对比更新（老扩展无此帧则显示「当前版本未知」）。
4. 点「断开连接」仅清本地令牌，保留 `instanceId` 以便下次复用同一资产记录。
5. 设置 → 浏览器 显示名称（不显示 ID），支持改名、撤销与下载安装包；改名后重登不覆盖。

安全与重连：

- 公网必须 `https://`；`http://` 仅限 loopback、RFC1918 私有网段、CGNAT（Tailscale `100.64/10`）、链路本地及 `.local` / `.localhost`。
- 同浏览器重登复用资产并使旧令牌失效；新建重名自动加序号（`名称 2`、`名称 3`…）。
- 令牌仅走 WebSocket 子协议 `pibot.token.<token>`，不进 URL query、日志或报错；重载扩展自动重连无需重登。

## 工作标签页（按对话隔离）

- 每对话拥有独立工作页，归入 `pi-bot` 标签组，互不覆盖。
- `browser_navigate` 自动新建工作页，每次真实导航（同地址亦重载），等到「文档提交 + 渲染出内容」（上限 10 秒）才返回；超时报未渲染元素，不返回空快照。
- 操作组外页面会自动接管归组；`browser_close` 只关本对话组内页，永不关用户自己的页。

## 跨工具约束与已知限制

工具共 18 个：`browser_snapshot`、`browser_find`、`browser_select`、`browser_click`、`browser_fill`、`browser_upload`、`browser_read`、`browser_scroll`、`browser_navigate`、`browser_close`、`browser_screenshot`、`browser_wait`、`browser_act`、`browser_network`、`browser_network_detail`、`browser_har`、`browser_emulate`、`browser_eval`（仅开启 `browser.allowEval` 时注册；先 `tool_search` 再调）。

- **多浏览器**：`assetId` 填名称（忽略大小写与首尾空白，兼容旧 ID）；重名或未找到时只列已连接名称，不暴露内部 ID。
- **uid 与查找**：uid 仅当次快照有效，失效先按 role + 可访问名 + DOM 路径重锚（唯一命中才用并标注），否则报 `stale_uid`；`browser_find` 不接受 CSS/XPath。
- **错误分类**：`click`/`fill`/`select`/`act` 统一返回 `covered`、`not_committed`、`timeout`、`navigated`、`stale_uid` 及建议。
- **文件选择与敏感字段**：点击 `input[type=file]`、关联 `<label>` 或 JS `input.click()` 前布防拦截并提示改用 `browser_upload`；密码框排除出快照且不可读写；OTP/银行卡/证件号等标 `[敏感]`/`[已隐藏]`，`fill` 跳过、`read` 不读出。
- **控制台报错**：MAIN world 缓冲 50 条/页，随快照返回。
- **抓包**：走 `chrome.debugger` + CDP `Network`（顶部出现调试提示条属正常；开 F12 会冲突拒绝）。每页环形缓冲 500 条元数据（响应体惰性拉取，WebSocket 只记握手与帧数）；tab 关闭或 10 分钟无调用自动停止。按 `tabId` 分桶隔离，跨对话 `tabId` 被拒。`browser_har` 不内嵌响应体，写工作区 `scratch/browser-har/`（1 小时后由下次导出顺手清理）。
- **`browser_wait(networkIdle)`**：靠 `document_start` 注入计数，安装前已开的旧页无计数，按无在飞请求处理并如实说明。
- **截图**：单边上限 `4000px`，超限等比缩小并在回执标注原尺寸与「已缩放」。
- **`browser_emulate`**：平台工具限 `width`/`height` `200–2560` CSS px（输出上限 `4000px` / `8.5MP`；扩展纯逻辑 `EMULATE_MAX_SIDE` 为 `4000`）；连续调用先清旧 override 再设新；调试条常驻。已知 Chrome 行为：`reset` 后后台标签页不会立刻重排，回执标 `probePending`，切到前台才生效。
- **`browser_eval`**：经 CDP `Runtime.evaluate` 主世界执行（无长度上限、不走 CSP/`new Function`），返回值截断 `20000` 字符，`userGesture: false`。关闭 `browser.allowEval` 时不注册，已载入会话再调亦被拒并提示去设置开启。

## 能力分级与敏感信息口径

前缀与 `src/contracts/browser-capability.ts` 一致：

- **`〔只读〕`**：`browser_snapshot`、`browser_find`、`browser_read`、`browser_scroll`、`browser_screenshot`、`browser_wait`、`browser_network`、`browser_network_detail`、`browser_har`。不弹审批。
- **`〔写操作〕`**：`browser_click`、`browser_fill`、`browser_select`、`browser_act`、`browser_navigate`、`browser_upload`、`browser_close`、`browser_emulate`。除 `browser_emulate`（只改渲染，不弹审批）外，审批走平台 `extension.tool.write` 预设。
- **`〔高危〕`**：`browser_eval`。开关默认关；开启后审批同 `extension.tool.write`，审批卡完整展示脚本。

敏感信息单一开关：设置 → 浏览器 → 「显示完整敏感信息」（`browser.revealSensitive`），默认关闭。

- **关闭**：`NET_SENSITIVE_HEADERS` 9 个标准敏感头（`Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`X-Api-Key`、`X-Auth-Token`、`X-Access-Token`、`X-CSRF-Token`、`X-XSRF-Token`）显示 `[已隐藏]`。URL/query、请求体与响应体**仍是明文**（不做猜测打码，也不截断 URL）。
- **打开**：原样返回并进入对话记录，HAR 附「本文件包含明文凭据，请勿分享」；Bot 可在自身机器复现重发请求，**建议用完即关**。
- 切换仅影响之后取数；头信息仅存浏览器内存、不落盘、跨标签页隔离，按取数时开关决定是否打码。无论开关均不读 cookie 库（不调 `Network.getAllCookies` / `Storage.getCookies`），不篡改请求/响应。

## 关键文件

- `manifest.json`：MV3 清单（固定 `key`，私钥在仓库外）。
- `sw.js`：按依赖序 `importScripts` 并挂监听；可变状态集中 `sw/state.js`，注入页面的 `pibext*` 须自包含。
- `sw/cdp.js`：引用计数调试会话，防点击/填写顶掉常驻抓包或模拟会话。
- `sw/nav-wait.js`：无 `chrome.*` 依赖的导航就绪状态机（node 单测直跑）。
- `content/collector.js`：content script 与 SW 注入共用的快照采集源。
- `content/file-guard-main.js` / `content/net-main.js`：MAIN world 文件选择拦截与 `fetch`/XHR 计数。
- `lib/logic-*.js` + `lib/logic.js`：合为 `BrowserExtLogic`（按 `sw.js`/`manifest.json` 顺序加载）；与 `lib/net-logic.js`、`lib/cursor-motion.js` 均为纯逻辑，有 node 单测。

其余 `sw/*.js`、`content/console-*.js`、`popup.*`、`icons/` 按文件名自明。

## 版本（改扩展代码必须 bump `manifest.version`）

设置 → 浏览器 凭 `manifest.version` 判断是否需更新扩展。

- 改运行代码（`sw/**`、`content/**`、`lib/**`、`sw.js`、`content.js`、`popup.js`、`popup.html`、`popup.css`，及 `manifest.json` 权限/命令/`content_scripts` 等）→ **必须 bump `manifest.version`**（新能力或行为变化升 minor，修 bug 升 patch）。
- 纯文档改动（本 README）不 bump。
- 漏改会被 `npm run check:fast` 的 `check:browser-ext-version`（及 CI）拦截。
