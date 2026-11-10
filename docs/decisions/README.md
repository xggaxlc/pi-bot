# decisions/

现行决策看 [INDEX.md](INDEX.md)。原文在 [../archive/decisions-history.md](../archive/decisions-history.md)：整份从 `docs/DECISIONS.md` 搬过来，正文没有改。

编号不重排、不重用（C6-2）。D 号是代码注释、测试名和 PR 描述里的引用键。重号（D65、D84）和空号只记在 INDEX 的「编号异常」里。别名（例如 D65a / D65b）本轮没有启用，用不用由 PM 定。

索引由脚本生成，不要手改：

```bash
node scripts/decisions-index.mjs
node scripts/decisions-index.mjs --check
```

状态要校对时改 [status-overrides.json](status-overrides.json)，再重跑脚本。脚本自己只会从标题、日期，以及正文里的「已落地 / 已撤回」和「已被 Dxxx 取代」推断状态；推断不了的写「未知」。

新决策：单文件 ADR 还没启用，本目录先不放 `Dxxx-slug.md`。在那之前，把新编号追加到原文末尾（当前最大号 + 1，不补空号），然后重跑脚本。
