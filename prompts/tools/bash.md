在当前工作目录跑一条 shell 命令，返回合并后的 stdout 与 stderr；输出只留最后 2000 行 / 50KB，全文另存临时文件。改文件不要用它，用 edit。
{{#if win32}}
`~`/$HOME 是真实主目录（同 Linux）；`ln -s` 退化成复制，真链接用 `cmd //c mklink`。
{{/if}}
