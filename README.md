# dsh-plugins

自研 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）插件集合。一个仓库放多个插件，每个插件一个独立包，目录在 `packages/<包名>/`。

## 插件列表

| 包名 | 一句话说明 | 需要额外配置 |
|---|---|---|
| [`dsh-tool-arg-normalize`](packages/dsh-tool-arg-normalize) | 摘掉可选筛选参数里的空值占位（空串 / null），避免内置「键存在即冲突」校验误报 | 否 |
| [`dsh-omnisearch`](packages/dsh-omnisearch) | 多源网络资料检索 MCP 服务端：八类来源、多语言查询扩展、可续查会话、零外部依赖 | 可选（代理） |

## 安装

每个包都是 DSH **bundle**（`package.json` 里声明了 `dsh.bundle.patch`）。安装后 DSH 会把包内 `cordis.patch.yml` 的行自动插进 profile 阵容，不用手改 profile 的 YAML。

**方式一：DSH 插件管理界面**，填仓库里的子目录地址：

```
https://github.com/zhongyf221b-spec/dsh-plugins/tree/main/packages/<包名>
```

**方式二：命令行**（`<profile>` 换成你的 profile 名，桌面版是 `desktop`）：

```bash
dsh plugin --profile <profile> add github:zhongyf221b-spec/dsh-plugins#path:/packages/<包名>
```

例：

```bash
dsh plugin --profile desktop add github:zhongyf221b-spec/dsh-plugins#path:/packages/dsh-tool-arg-normalize
dsh plugin --profile desktop add github:zhongyf221b-spec/dsh-plugins#path:/packages/dsh-omnisearch
```

**方式三：本地目录**（开发时）：

```bash
dsh plugin --profile <profile> add link:D:\path\to\dsh-plugins\packages\<包名>
```

卸载：

```bash
dsh plugin --profile <profile> remove <包名>
```

## 要求

- DSH `0.2.2-rc.3` 或更新（bundle 机制所需）。
- Node ≥ 22（`dsh-omnisearch` 的 MCP 服务端用 `node` 拉起，需要它在 PATH 上）。

## 通用注意

- **改 profile 前先备份**：profile 目录在 `$DSH_HOME/profiles/<profile>`（Windows 默认 `C:\Users\<你>\.dsh\profiles\...`）。装 bundle 时 DSH 会自己改 `package.json` 与 `node_modules`，不用手工编辑。
- **`serverName` 全局唯一**：`dsh-omnisearch` 的 `serverName` 是 `omnisearch`，工具名前缀因此是 `mcp__omnisearch__*`。若你之前手工挂过同名的 `dsh-mcp-client` 行，先删掉手工行再装。
- 各包的具体配置、验证与排障见各自的 README。

## License

MIT，见 [LICENSE](LICENSE)。
