在当前工作目录跑 shell，返回合并输出（只留最后 400 行 / 16KB）。读找搜列用 read/glob/grep/list_dir；改文件不要用它，用 edit。长耗时可用 background / waitSec / daemon 转后台托管。
{{#if win32}}
`~`/$HOME 是真实主目录（同 Linux）；`ln -s` 退化成复制，真链接用 `cmd //c mklink`。
{{/if}}
