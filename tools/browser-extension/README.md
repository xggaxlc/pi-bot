# pi-bot 浏览器扩展（MVP）

给 pi-bot 平台的 Bot 一双手：扩展连上平台后，Bot 可以对**当前标签组**里的页面取快照、
查找元素、点击、填写、选择下拉项、读取、滚动、导航、截图，还能抓取页面发出的网络请求（列表 / 单个请求详情 / 导出 HAR）。
写操作（click/fill/select/navigate/upload/close）走平台既有工具审批；抓请求是只读的，不弹审批。

## 安装（开发者模式加载已解压）

1. 打开 `chrome://extensions`，右上角开「开发者模式」。
2. 点「加载已解压的扩展程序」，选这个目录（仓库里是 `tools/browser-extension/`；
   日常使用建议拷一份到仓库外稳定路径，见测试验收记录）。
3. 固定 `key` 在 manifest 里，手动加载的扩展 ID 因此稳定（重装不变）。

## 连接平台（登录一次，任意 Bot 可用）

token 绑「浏览器资产」（这台浏览器的扩展安装），不再绑单个 Bot：登录一次后，
平台里任何 Bot 都能经中继使用已连接的资产。本机/远程浏览器一视同仁。

1. 点扩展图标打开 popup，最上面先填**名称**（必填，最多 30 字）。默认名由系统与浏览器自动生成
   （如 `macOS · Chrome`），可改成「办公室 Mac 的 Chrome」这类好认的名字；留空不会发起连接。
2. 填 pi-bot 地址（如 `http://127.0.0.1:3214` 或 `https://pi-bot.example.com`）和登录密码。
   没设访问密码的 pi-bot 密码留空。
3. 点「连接」；状态行显示「已连接 · 127.0.0.1:3214」即成功。密码只在这次请求里使用，不写 storage。
   名称会记在扩展本地：下次打开弹窗自动预填上次的名字。
   连上后扩展会先给平台发一帧 `hello`，内容是自己的 `manifest.version`；设置页拿它显示「当前版本」，
   跟平台内置包版本比较，旧了就提示更新（老版本扩展不发这一帧，平台显示「当前版本未知」，不报错）。
4. 已连接时点状态行右侧「断开连接」只清本地令牌（instanceId 保留，下次登录复用同一条记录）。
5. 设置 → 浏览器 页显示浏览器名称（不显示 ID），可改名、撤销与下载安装包，不再有连接按钮。

公网地址必须用 `https://`；`http://` 只允许 loopback、私有网段或 `.local` 地址（局域网明文）。
同一浏览器重复登录会复用同一条资产记录（assetId 不变），旧 token 立即失效；新建时若名称
与已有活跃浏览器重复会自动加序号（`名称 2`、`名称 3`…）。在设置页改名后，弹窗再次登录不会把名字覆盖回去。

令牌只放在 WebSocket 子协议里（`pibot.token.<token>`），不再拼进连接地址的查询参数；
地址、日志和错误信息里都不会出现令牌明文。已连接的浏览器重新加载扩展后会自动用新方式重连，
**不需要重新登录**（token 未变）；平台侧旧 token 不受影响。

### 工作标签页（按对话隔离）

每个对话在扩展里有自己的工作标签页（作用域按对话隔离、互不覆盖），
在同一个 `pi-bot` 标签组内。直接对 Bot 说网址，`browser_navigate` 会为本对话
自动新建工作页；带 scope 的 Bot 命令要操作组外页面（显式 tabId 或当前活动页）时，
扩展会自动接管并归组，不需要在 popup 里手动点「接管」。

`browser_navigate` 每次都会真的发起导航（同地址也是重新加载，拿来刷新/重取数据），并等到
「目标文档已提交 + 页面确实渲染出内容」才返回（上限 10 秒，就绪即刻返回）：新建标签页的初始空白页、
复用标签页时的上一页都不会被当成「已经好了」。等不到时会明确报「页面还没渲染出任何元素」（附建议），
不会给你一个空快照当成功。

## 工具（Bot 侧）

`browser_snapshot` / `browser_find` / `browser_select` / `browser_click` / `browser_fill` /
`browser_upload` / `browser_read` / `browser_scroll` / `browser_navigate` / `browser_close` /
`browser_screenshot` / `browser_wait` / `browser_act` / `browser_network` / `browser_network_detail` /
`browser_har` / `browser_emulate` / `browser_eval`（`browser_eval` 仅当设置里打开「允许在页面内执行脚本」时才会注册；先 `tool_search` 再调）。

- 快照返回元素 uid 列表（tag/role、名称、type、是否禁用、是否在视口内，文件控件标 `[文件控件]`）、标签页列表与
  最近控制台报错。uid 一次给整页可交互元素编好（不受列表分页影响），但只在当次快照内有效：
  页面更新后拿旧 uid 操作会明确提示「页面已更新，请重新取快照」，不会误点到别的元素。
  列表按字符预算分页，超出时提示已列出多少、用 `offset` 继续（可选 `limit`）。快照里的浏览器行只显示名称。
- `browser_find` 按语义查找元素：`text`（可见文本包含，不区分大小写）/`role`（ARIA role，含 HTML 隐式 role）/
  `label`/`placeholder`/`testid` 至少给一个，可用 `scope`（某个元素 uid）限定范围，`limit` 默认 10、上限 50；
  返回 uid + role + 名称，零命中给相近候选。只读、不审批；不接受 CSS/XPath（避免任意选择器注入）。
- `browser_select` 给选择框选值：`uid` 指向原生 `select` 或 `role=combobox/listbox` 的自定义下拉，
  `label`/`value`/`index` 至少给一个（`label` 优先）。原生 `select` **不点 option**（系统弹层点不到），
  而是校验选项存在后设值、派发 `input`/`change` 并回读确认；自定义下拉点开后用真实鼠标点选项、
  回读触发器显示值，只高亮未提交会如实报；禁用项拒绝，找不到选项时列出当前可见选项。
- 多浏览器连接时，`browser_*` 工具的 `assetId` 参数填**浏览器名称**（忽略大小写与首尾空白；旧 assetId 仍兼容）；
  名称重复或找不到时，错误信息会列出当前已连接的浏览器名称，不会暴露内部 ID。
- 文件选择口（`input[type=file]`、关联 `<label>` 或 JS 调起 `input.click()`）在 Bot `browser_click` 前布防拦截，
  不弹出系统原生选择器，直接提示改用 `browser_upload`。
- 密码框（`type=password`）不进快照、不可读不可填；验证码（OTP/MFA）、银行卡号/CVV/有效期、
  证件号（SSN/身份证/护照）等敏感字段在快照里标 `[敏感]`、值显示为 `[已隐藏]`，`browser_fill` 跳过、
  `browser_read` 不读出；cookie/session 不上传。
- 控制台报错由 MAIN world 缓冲（上限 50 条/标签页），随快照一起回。
- `browser_close` 只关闭本对话 pi-bot 标签组内的工作页（省略 `tabId` 时关绑定的那一页）；用户自己的标签页永不关闭，
  目标页已不存在按「已经关闭」返回。
- `browser_wait` 先等页面收敛再动手（只读、不审批）：`condition` 四选一——`load`（页面加载完成）、
  `networkIdle`（在飞请求归零并静默 `idleMs`，默认 500ms）、`domSettled`（DOM 变更停止，默认 150ms）、
  `elementReady`（元素存在 + 可见 + 未禁用 + 中心点没被遮挡，需 `uid`）；`timeoutMs` 默认 5000、上限 30000。
  回执一定给 `reason`（load/idle/settled/ready/timeout）与 `elapsedMs`；**超时会报当前实际状态**——还有几个
  请求在飞（带 URL 与已等时长）、最后一次 DOM 变更距今多少毫秒、元素具体卡在哪一项（不可见/禁用/不在视口/被谁挡住）。
  网络空闲靠页面侧计数（`content/net-main.js` 在 document_start 包一层 fetch/XMLHttpRequest，只计数不改请求），
  扩展装好前就打开的旧页面没有计数，回执会如实说明「按没有在飞请求处理」。
- `browser_act` 按顺序批量操作（写操作，整批一次审批）：`steps` 1–20 步，动作复用单步工具语义
  （`click`/`fill`/`select`/`press`/`hover`/`scroll`/`wait`），每步回一行结果；失败默认**立即停**，
  回执给第几步、动作、可读原因、已完成步骤，`stopOnError: false` 则继续并汇总；`includeSnapshot: true`
  带回操作后的新快照。审批提示会写出「批量操作 N 步：点击×2、填写×3、选择」。
- 引用失效重锚：uid 失效时不再直接报错——用快照时记下的 role + 可访问名 + DOM 路径在当前页面重新找一次，
  **唯一命中才用**（同页有多个同名元素时还要路径唯一对上），命中就在结果里标「已按名称重新定位」；
  零命中或多命中才报过期，要求重取快照。
- 错误分类（click/fill/select/act 统一）：`covered`（中心点被遮挡，报遮挡元素是什么）、`not_committed`
  （自定义下拉只高亮未提交）、`timeout`（等待类）、`navigated`（动作触发导航，提示重新取快照）、
  `stale_uid`（重锚失败），每类都给一句可执行建议。
- 抓请求走 `chrome.debugger` + CDP `Network` 域（只有它能拿响应体）：第一个 `browser_network` 调用会隐式开始记录，
  浏览器顶部出现「pi-bot 已开始调试此浏览器」提示条属正常；同一标签页只能挂一个调试器，**开着 F12 时会拒绝**并提示
  换个新标签页。每标签页保留最近 500 条元数据（响应体惰性拉取，WebSocket 只记握手与帧数），tab 关闭或 10 分钟没有
  network 调用自动停止。`browser_network` 列表（`#序号 方法 URL → 状态 类型 耗时`，支持 filter/since/limit）→
  `browser_network_detail` 看请求头/响应头/时序/请求体/响应体（默认截 64KB）→ `browser_har` 把缓冲导成 HAR 1.2
  写到工作区 `scratch/browser-har/`（1 小时后由下一次导出顺手清理）。`Authorization`/`Cookie`/`Set-Cookie`/`X-Api-Key`/
  `Proxy-Authorization` 等**标准敏感头**的值**默认**显示 `[已隐藏]`（打开「显示完整敏感信息」后才是明文，见下一节）；
  URL **原样保留**、不截断不改写 —— 靠猜参数名（token / api_key / password …）打码漏的概率高，那种假防护不做；
  绝不读 cookie 库（不调 `Network.getAllCookies`/`Storage.getCookies`），也不做请求/响应篡改。
- 抓包数据按 tabId 分桶：每个对话只看自己标签组里的页面，模型传进来的 `tabId` 不属于本对话标签组会被拒绝。
- `browser_screenshot` 默认只截当前可视区域；`fullPage: true` 按页面内容尺寸截整页（`Page.getLayoutMetrics` +
  `captureBeyondViewport`），任一边超过 4000px 会整体等比缩小并在回执里写明「已缩放」与原尺寸，图片像素尺寸
  从 PNG 的 IHDR 回读，不靠参数猜。
- `browser_emulate` 把**本对话的工作标签页**模拟成手机/桌面尺寸（按写操作标注，但**不弹审批**）：`device` 预设
  `iphone-14`（390×844 dpr3 触摸）/`ipad`（768×1024 dpr2 触摸）/`desktop-1280`/`desktop-1920`，
  也可以直接给 `width`/`height`（200–4000 CSS px）+ `deviceScaleFactor`（1–3）/`mobile`/`orientation`，
  `userAgent` 会连带补 `userAgentMetadata`（platform/mobile 跟着 UA 走，不让 Client Hints 与 UA 打架）。
  结果回读页面里的 `innerWidth`/`innerHeight`/`devicePixelRatio`/`hasTouch`/UA，并明示这是「模拟视口」不是窗口大小。
  同一标签页连续调用会先清旧 override 再设新的（Chrome 会忽略完全相同的 override）；`reset: true` 恢复真实视口，
  关闭标签页或调试通道断开（开 DevTools、急停）时扩展自动清掉记录。模拟要常驻调试会话，所以调试提示条会一直在，
  属正常；用户自己的标签页不受影响。
  已知 Chrome 行为：`reset` 清掉 override 后，**后台标签页不会立刻重排**（页面 JS 里还是旧尺寸，截图也还是旧视口），
  要等这个标签页被切到前台才按真实窗口重排；回执在这种情况下会如实标注 `probePending`（「等切到前台才重排」），
  不当成已恢复。要马上看到真实尺寸就先切到那个标签页。
- `browser_eval` 在页面**主世界**执行一段 JavaScript（CDP `Runtime.evaluate`，`awaitPromise` + `returnByValue`），
  页面能看到脚本本身；脚本能读页面数据、改页面，也能以页面身份发出请求。没有长度上限，也不走页面
  CSP/`new Function` 那条路（那会被 CSP 拦）。返回值按 JSON 回传：`undefined` 回「(无返回值)」，
  不可序列化（如 DOM 节点、函数）会说明类型与原因，`NaN`/`Infinity`/`-0`/`BigInt` 会带上 CDP 的 `unserializableValue` 原文，抛错回 `eval_error` 并带错误信息；返回值太长时
  截断到 20000 字符并报总长度。Promise 结果会被 await，但只在回执期限内：期限取当前命令 `deadlineAt` 的剩余时间，同时传给 CDP 的 `timeout` 并加本地竞速兜底，死循环或未 settle 的 Promise 到点回 `eval_timeout` 并释放串行队列。`userGesture: false`，不模拟用户手势、不承诺能过弹窗/剪贴板限制。开关 `browser.allowEval` 默认关闭：关时工具不注册，
  已载入工具的会话再次调用会被拒并提示去 设置 → 浏览器 打开开关。审批与其它写操作同一套
  （`extension.tool.write` 预设：开放不弹、标准弹出、严格拒绝），审批卡完整展示脚本且可滚动；「详细参数」默认折叠且不重复脚本，参数区同样限高滚动。

## 能力分级与敏感信息口径

工具按三档标注，描述里带 `〔只读〕`/`〔写操作〕`/`〔高危〕` 前缀：

- **只读**：`browser_snapshot`、`browser_find`、`browser_read`、`browser_scroll`、`browser_screenshot`、`browser_wait`、
  `browser_network`、`browser_network_detail`、`browser_har`。不改页面、不改请求，直接执行、不弹审批。
- **写操作**：`browser_click`、`browser_fill`、`browser_select`、`browser_act`、`browser_navigate`、
  `browser_upload`、`browser_close`、`browser_emulate`。会改变页面（或浏览器）状态，审批**完全交给平台既有的
  写入审批**（`extension.tool.write` 安全预设）：能力层不另加提示行、不改审批语义。`browser_emulate` 按写操作
  标注但不弹审批（只改渲染、不动页面数据）。
- **高危**：`browser_eval`。在页面主世界执行任意脚本（能读页面数据、改页面、以页面身份发请求），
  开关默认关闭、关时不注册；打开后审批与写操作同一套（`extension.tool.write` 预设），审批卡完整展示脚本。

敏感信息只有**一个**开关：设置 → 浏览器 → 「显示完整敏感信息」（`browser.revealSensitive`），默认关闭。
页面内执行脚本另有自己的开关「允许在页面内执行脚本」（`browser.allowEval`），默认关闭，见上。

- **关闭时（默认）**：`Authorization` / `Cookie` / `Set-Cookie` / `X-Api-Key` / `Proxy-Authorization` 等**标准敏感头**的
  值，在列表、详情、HAR 里一律是 `[已隐藏]`。URL 原样保留（不按参数名猜着打码，也不再截断 URL）。
  URL 与 query、请求体、响应体**仍是明文**（这里只打码标准敏感头，不做靠猜的过滤）。
- **打开时**：这些值原样返回，进入抓包结果与对话记录；Bot 可以据此在它自己那台机器上用 curl / node / python
  复现、修改并重发这些请求 —— 等同于把当前站点的登录态交给它。导出的 HAR 文件里同样是明文，落盘结果会附一行
  「本文件包含明文凭据，请勿分享」。
- 切换只影响**之后**的抓包；已经进入对话记录的值无法撤回。**建议用完立刻关掉。**
- 不管开关怎么设置，都**不读** cookie 库（不调 `Network.getAllCookies` / `Storage.getCookies`），也不篡改请求/响应。

内部实现：请求/响应头在环形缓冲里保留 CDP 原样（只在浏览器内存、不落盘、跨标签页隔离），是否打码由平台在**每次
取数时**按开关决定（`lib/net-logic.js` 的 `redactHeaders`/`maskHeaderRows` + `sw/net.js` 的输出层），所以改开关不需要
重装扩展、也不需要重开抓包。


## 文件

- `manifest.json`：MV3 清单（固定 key；私钥在仓库外，不入库）
- `icons/`：平台 logo SVG 与 16/32/48/128 PNG 扩展图标
- `sw.js`：service worker 入口（按依赖序装配模块、注册 chrome 监听、WebSocket 保活/重连、登录换令牌、tab 组）
- `sw/cdp.js`：调试通道会话（引用计数 attach/detach：抓包常驻 attach 期间点击/填写复用同一会话）
- `sw/net.js`：抓请求（Network 域事件 → 每标签页环形缓冲 → 三个只读命令）
- `sw/emulate.js`：设备模拟（`Emulation.*` 覆盖视口/DPR/触摸/UA，常驻会话 + 断开即清）
- `sw/nav-wait.js`：导航就绪等待（新文档提交 + 渲染出内容才算就绪；初始空白页、复用页、SPA 路由各有判据），有 node 单测
- `lib/logic.js` + `lib/logic-fields.js` / `lib/logic-snapshot.js` / `lib/logic-interact.js`：纯逻辑（地址归一、令牌子协议、退避、快照序列化、敏感字段判定、交互辅助），四个文件合并为同一份 `globalThis.BrowserExtLogic`（装配顺序见 sw.js / manifest.json），有 node 单测
- `lib/net-logic.js`：抓请求的纯逻辑（环形缓冲、增量/过滤、脱敏、HAR 1.2、自动停条件），有 node 单测
- `lib/cursor-motion.js`：虚拟光标弧线运动规划，有 node 单测
- `popup.html/css/js`：单列连接状态、按需停止按钮、连接表单（名称 + 地址 + 密码）
- `content.js`：全框架快照采集与 click 文件选择口一次性捕获拦截（ISOLATED world）
- `content/file-guard-main.js`：Bot click 短窗口内拦截 JS 调起的 `input.click()` / `showPicker()`（MAIN world）
- `content/console-main.js`：页面 console.error / window 错误缓冲（MAIN world）
- `content/console-bridge.js`：把缓冲转给 service worker（ISOLATED world）
- `content/net-main.js`：统计页面 fetch / XMLHttpRequest 的在飞请求（MAIN world，`browser_wait(networkIdle)` 读）

## 版本（改扩展代码必须 bump `manifest.version`）

`manifest.json` 的 `version` 是用户判断「要不要更新扩展」的唯一依据：设置 → 浏览器 里每条连接显示
「当前版本」（扩展自己上报的）和「最新版本」（当前平台内置的），旧的会提示更新。**版本不 bump，用户永远
不知道自己装的是旧的。**

- 改**运行代码**（`sw/**`、`content/**`、`lib/**`、`sw.js`、`content.js`、`popup.js`、`popup.html`、
  `popup.css`，以及 `manifest.json` 的权限 / 命令 / content_scripts 等）→ **必须同时 bump `manifest.version`**：
  能力新增或行为变化用 minor（`0.2.0`），只修 bug 用 patch（`0.2.1`）。
- 纯文档改动（本 README）不 bump。
- 忘了会怎样：`npm run check:fast` 里的 `check:browser-ext-version` 直接红（CI 也跑），PR 过不去；
  提示会指出改哪个文件、`manifest.json` 哪一行要改。

