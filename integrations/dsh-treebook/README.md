# dsh-treebook

树书在 dsh 宿主侧的注册插件。工作区注册表的权威状态在 dsh 宿主进程
内存里（`ctx.workspaceRegistry`），直接改 `storages/workspace.json`
不会进原生侧栏，下一次宿主写注册表还会覆盖外部改动。树书 worker 因此
通过本插件端点走正规路径注册：

- `POST /treebook-api/register` `{ path, title, sessionIds? }` ——
  resolveByPath 复用或 create，setTitle，逐个 attachSession。
- `GET /treebook-api/health`

只允许注册 `~/dsh-workspace/projects/treebook` 之下的目录
（`TREEBOOK_DSH_BASE` 可覆盖）。

安装：把本目录放到 `~/dsh/dsh-home/plugins/dsh-treebook`，在
`profiles/web/package.json` 加 link 依赖和 bundles 项，重启 dsh。
