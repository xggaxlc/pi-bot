在指定远程机器上运行命令，返回合并的 stdout/stderr；危险命令会被拦，不会回退本机。远程 shell 不带 Bot 凭据，需要时用会话绑定的 bash。耗时操作可用 background / waitSec / daemon 转后台托管，异步等待完成。
