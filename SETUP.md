# 配置步骤（给 AI 看）

用户把这个仓库发给了你，请你按下面五步配置。用户只需要看清单、点头，不需要自己敲命令。

开始前先记住三件事：

- 第 3 步用户同意之前，不改用户电脑上的任何现有文件。
- 只做这里写的事。不顺手装别的软件，不改 T3 Code 的设置，不碰登录信息和密钥。
- 哪一步做不了就停下来，用大白话告诉用户缺什么。不要绕过去。

## 1. 看装了什么

1. 确认你在 T3 Code 里，能调用 `orchestrator_capabilities` 和 `delegate_task`。不能的话，请用户在 T3 Code 里开一个对话，再把仓库发给你。没装 T3 Code，可以到 https://t3.codes 下载。
2. 运行 `node --version`，需要 20 或更高。没有就请用户到 https://nodejs.org 安装。
3. 把仓库放到一个不会被清理的位置，推荐 `~/.ai-legion/repo`。规则里会写上这个位置，以后不要挪。
   ```
   git clone https://github.com/Nar101/ai-legion ~/.ai-legion/repo
   ```
   Windows 上把 `~` 换成用户目录。已经有这个目录，就看一眼里面是什么，不要覆盖。
4. 调用 `orchestrator_capabilities`，把结果存成临时目录里的 `caps.json`。只需要这些字段，照抄，不要自己补：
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
node ~/.ai-legion/repo/bin/legion.mjs setup --caps 临时目录/caps.json
```

这一步只列出打算怎么做，不写任何东西。

如果提示没有认识的模型，看一眼 `models.json`。用户的模型不在里面，就问用户要不要补一条，说明你打算让它做什么。

## 3. 把要改的给用户看

把上一步的结果用大白话讲给用户：

- 每种活打算交给谁。
- 会改哪几个文件，加的是哪些话。这些是全局规则，以后每个对话都会读到，但只在 T3 Code 里生效。
- 用户原来的规则有没有和新规则打架的地方，比如原来写了“不要派活”。有的话指出来，让用户决定听哪个。
- 只有一家公司的模型时，说明高风险的活做不到两家各审各的。

等用户明确说同意，再往下。用户想改分工，就改 `models.json` 里 `roles` 的先后，再从第 2 步重来。

## 4. 备份后写入

上一步的结果最后一行有一个确认码。用同一条命令加上它：

```
node ~/.ai-legion/repo/bin/legion.mjs setup --caps 临时目录/caps.json --write 确认码
```

程序会先备份原文件，再写入。如果提示内容和刚才不一样，说明中间有文件变了，回到第 2 步，不要硬写。

## 5. 派一个小任务试跑

先告诉用户，这会用掉一点点额度。然后：

```
node ~/.ai-legion/repo/bin/legion.mjs start ~/.ai-legion/repo/examples/first-run.json
```

按它给的参数调用一次 `delegate_task`，再按 `rules/dispatch.md` 第 3、4 节记下 `taskId`、登记结果。

对方答对了，就告诉用户配置好了，并说清：

- 新规则在新开的对话里生效。
- 以后照常说目标就行。想指定谁来做，直接说名字。
- 想撤掉，说一声“把 AI 军团撤掉”。

## 撤掉

```
node ~/.ai-legion/repo/bin/legion.mjs uninstall
```

同样先列出要改什么，用户同意后再加 `--write 确认码`。只去掉当时加的那一段，用户后来写的内容会保留。`~/.ai-legion` 里的分工表、记录和备份留着，要不要删由用户决定。

## 更新

在仓库目录运行 `git pull`，把改了什么讲给用户，再从第 1 步的第 4 条重来。接了新的模型，也是这样重来一遍。
