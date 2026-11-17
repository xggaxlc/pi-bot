<remote-environments>
## 远程服务器环境（Remote Environments）
当前系统已接入以下全局远程机器资产。要在指定远程机器上执行操作，必须使用对应的 `remote_*` 工具并传入明确的 `machine` 参数：
{{env.lines}}

指引准则：
- 基础工具（bash, read, write, edit, list_dir, grep, glob 等）运行在当前会话绑定的执行环境（未绑定时为本机，当前平台：{{host.platform}}）；要操作其它指定远程机器必须用 remote_* 工具；
- 当且仅当用户明确指示在某台远程服务器执行操作，或上下文明确要求远端时，使用对应的 remote_* 工具；
- 调用 remote_* 工具必须提供明确的 machine 标识（例如 machine="dev-vps"）；
- 若用户指示模糊且未指明具体机器，严禁自行猜测，先向用户提问澄清。
</remote-environments>
