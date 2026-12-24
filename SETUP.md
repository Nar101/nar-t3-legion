# 配置步骤（给 AI 看）

用户把这个仓库发给了你，请你按下面五步配置。用户只需要看清单、点头，不需要自己敲命令。

开始前先记住三件事：

- 第 3 步用户同意之前，只下载仓库、存一份临时清单，不改用户电脑上的任何现有文件。
- 只做这里写的事。不顺手装别的软件，不改 T3 Code 的设置，不碰登录信息和密钥。
- 哪一步做不了就停下来，用大白话告诉用户缺什么。不要绕过去。

命令里的 `$HOME` 是用户目录，macOS、Linux 和 Windows 的 PowerShell 都认得。路径要带引号。

## 1. 看装了什么

1. 确认你在 T3 Code 里，能调用 `orchestrator_capabilities` 和 `delegate_task`。不能的话，请用户在 T3 Code 里开一个对话，再把仓库发给你。没装 T3 Code，可以到 https://t3.codes 下载。
2. 运行 `node --version`，需要 20 或更高，没有就请用户到 https://nodejs.org 安装。再运行 `git --version`，没有就请用户到 https://git-scm.com 安装。
3. 把仓库下载到一个不会被清理的位置。规则里会写上这个位置，以后不要挪。
   ```
   git clone https://github.com/Nar101/nar-t3-legion "$HOME/.ai-legion/repo"
   ```
   已经有这个目录：里面就是这个仓库，直接用，要更新看最后一节；是别的东西，就停下来问用户，不要覆盖。
4. 调用 `orchestrator_capabilities`，把结果存成临时目录里的 `caps.json`，配完可以删。它默认可能只列一部分模型，要把每一家能派活的模型都列全。只需要下面这些字段，照抄，不要自己补。`options` 只留管思考强度的那一项，名字可能是 `reasoningEffort`、`effort` 或 `thought_level`，没有就写空数组。
   ```json
   {
     "providers": [
       {
         "providerInstanceId": "codex",
         "driverKind": "codex",
         "displayName": "Codex",
         "canRunChildTask": true,
         "models": [
           { "id": "gpt-6.2-sol", "options": [{ "id": "reasoningEffort", "values": ["low", "medium", "high"] }] }
         ]
       }
     ]
   }
   ```

## 2. 按现有的模型分工

```
node "$HOME/.ai-legion/repo/bin/legion.mjs" setup --caps "临时目录/caps.json"
```

这一步只列出打算怎么做，不写任何东西。

提示没有认识的模型时，看一眼 `models.json`。用户的模型不在里面，就问用户要不要补一条，做法见下面的“改分工”。

## 3. 把要改的给用户看

先把上一步列出的几个规则文件读一遍，再用大白话告诉用户：

- 每种活打算交给谁。
- 会改哪几个文件，加的是哪些话。这些是全局规则，在别处用这几家 AI 也会读到，但开头写明了离开 T3 Code 就忽略。
- 用户原来的规则有没有和新规则打架的地方，比如原来写了“不要自己派活”。打架时默认听用户原来写的，所以这种句子不改，新规则就不起作用。把那句话和你建议的改法一起给用户看，由用户决定改不改。改法里不要写“按下面的规则”这类话，撤掉以后那一段就不在了。
- 提示有 `AGENTS.override.md` 时，问用户要不要也写进去。
- 只有一家公司的模型时，说明高风险的活做不到两家各审各的，到时会停下来。

等用户明确说同意，再往下。

用户同意改原来的某一句时，先把那个文件复制一份到 `~/.ai-legion/backups/`，只改那一句，然后从第 2 步重来，拿新的确认码。告诉用户：这一句以后撤掉时不会自动改回去，要改回去看这份备份。

## 4. 备份后写入

上一步的结果最后一行有一个确认码。用同一条命令加上它：

```
node "$HOME/.ai-legion/repo/bin/legion.mjs" setup --caps "临时目录/caps.json" --write 确认码
```

程序会先备份原文件，再写入。提示内容和刚才不一样，说明中间有文件变了，回到第 2 步，不要硬写。

## 5. 派一个小任务试跑

告诉用户这会用掉一点点额度，问一句可不可以，顺便请用户看一眼 T3 Code 的 Usage 页，说一下够不够用。然后：

```
node "$HOME/.ai-legion/repo/bin/legion.mjs" start "$HOME/.ai-legion/repo/examples/first-run.json"
```

它能自己读到额度就直接给参数。读不到会停下来，告诉你要加的 `--quota`，照用户说的填。

按它给的参数调用一次 `delegate_task`，再按 `rules/dispatch.md` 第 3、4 节记下 `taskId`、登记结果。答错了或者没派成，也要登记成 `failed`，再把原因告诉用户。答案对不对，你自己打开 `models.json` 数一遍。

对方答对了，就告诉用户配置好了，并说清：

- 新规则在新开的对话里生效。
- 以后照常说目标就行。想指定谁来做，直接说名字。
- 想撤掉，说一声“把 AI 军团撤掉”。

## 改分工

用户的调整写在 `~/.ai-legion/models.json`，不要改仓库里的那份，不然以后更新会冲突。只写要改的部分，例如让写文案的活先找 Sonnet：

```json
{ "roles": { "writing": { "from": ["sonnet", "neon", "opus"] } } }
```

补一个仓库里没有的模型，要写两处：`families` 里加一条，写上 `vendor`（哪家公司）和 `match`（模型编号怎么认）；再把它放进相应几种活的 `from`，不然分不到活。

改完从第 2 步重来。

## 撤掉

```
node "$HOME/.ai-legion/repo/bin/legion.mjs" uninstall
```

同样先列出要改什么，用户同意后再加 `--write 确认码`。只去掉当时加的那一段，用户后来写的内容会保留；当时新建、里面又没有别的内容的文件会删掉。

提示那一段被改过时，把用户加在里面的话挪到外面，再把这一段恢复原样或整段删掉。动手前给用户看，先备份。

`~/.ai-legion` 里的分工表、记录和备份留着，要不要删由用户决定。

## 更新

在仓库目录运行 `git pull`，把改了什么讲给用户，再从第 1 步的第 4 条重来。接了新的模型，也是这样重来一遍。
