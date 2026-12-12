# 树书：接入外部 harness（以 dsh / DeepSeek Harness 为例）

「树书」指整套系统：treebook 脚手架 + 外部 harness 写作 worker。

treebook 脚手架不调用任何模型。写作由外部 harness 完成，两种接入方式：

## 1. 被动接入：harness 会话里手动领任务

在 harness 的 MCP 配置里加一个 streamable-http server，指向 treebook：

```yaml
- insert:
    - id: mcp-treebook
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: treebook
        transport: streamable-http
        url: http://100.69.225.112:8787/mcp
        toolCallTimeoutMs: 180000   # task_next 长轮询上限 120s
        failOnStartupError: false
        reconnect:
          maxAttempts: 60
```

之后在 dsh 对话里说「循环调用 mcp__treebook__task_next 领任务写正文，
node_commit 交稿，直到队列为空」即可。模型就是当前会话选的模型。

## 2. 主动调用：harness-worker 常驻拉起

`examples/harness-worker.mjs` 盯着队列：某本书有排队任务时，spawn 一次
`dsh headless`，用一句胶水指令让它循环 task_next → 写作 → node_commit
（限定 bookId），队列空了进程退出。worker 本身不含任何写作逻辑。

```bash
TREEBOOK_URL=http://100.69.225.112:8787 node examples/harness-worker.mjs
```

注意 dsh headless 需要与 dsh 服务相同的环境（DSH_HOME、凭据来源等），
用 systemd user service 托管时把 EnvironmentFile / Environment 对齐
dsh.service 即可。

## 模型怎么选

三层，优先级从高到低：

1. **每本书**：阅读器「设定」页签的「写作模型」（provider / model /
   推理强度）。worker 拉起 harness 时把它写成一个 dsh `--patch` overlay，
   覆盖 `agent-default-model`，所以每本书可以用不同模型写，
   不影响 dsh 日常会话的默认模型。
2. **worker 环境变量**：`TREEBOOK_MODEL_PROVIDER` / `TREEBOOK_MODEL` /
   `TREEBOOK_MODEL_REASONING`，作为所有书的默认。
3. **都不设**：用 harness profile 自己的默认模型
   （dsh 里是 cordis.patch.yml 的 `agent-default-model`）。

provider / model 的取值来自 harness 自己的模型目录
（dsh 的 settings.yaml providers 列表），treebook 只透传字符串，
不校验、不调用。
