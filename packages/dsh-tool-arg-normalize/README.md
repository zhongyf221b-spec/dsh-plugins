# dsh-tool-arg-normalize

> 摘掉可选筛选参数里的空值占位，避免内置的「键存在即冲突」校验误报。

## 解决什么问题

DSH 里一些工具的可选筛选参数用的是**键存在性**判断，不看值是否为空。例如
`team_task_list` 的 `owner` / `unowned`：

```js
if (args.owner !== void 0 && args.unowned !== void 0) throw new Error("owner and unowned filters cannot be combined")
```

模型习惯把 schema 里所有属性都填一遍，空的值填 `""` 或 `null`。于是
`{ owner: "", unowned: undefined }` 这种「其实什么都没筛」的调用会被判成「两个筛选冲突」而报错。

本插件在宿主调用工具**之前**（`tools/pre-execute`）把这些无意义的空值键删掉，
让校验看到的是「没传」而不是「传了空」。

## 边界（不做什么）

- 只删 `undefined` / `null` / 空串或纯空白字符串；`false` 与 `0` **一律保留**
  （`unowned:false`、`ready:false`、`rootsOnly:false` 都是有语义的筛选值）。
- 只处理白名单里的查询类工具与字段，见下表；选择会话、权限、写入内容一律不改写。
- 只认已知的**参数校验**错误；审批拒绝、网络错误、执行失败、工具输出不缓存。

| 工具 | 允许省略的字段 |
|---|---|
| `team_task_list` | `cursor` `limit` `owner` `ready` `status` `unowned` |
| `task_board_list` | `includeArchived` `limit` `offset` `parentId` `query` `rootsOnly` `status` `tag` |
| `engram_search` | `asOf` `limit` `room` |
| `engram_timeline` | `since` `until` |
| `engram_episode_timeline` | `since` `until` `limit` `windowMinutes` |
| `session_search` | `created_at_from` `created_at_to` `event_time_from` `event_time_to` |
| `session_event_search` | `time_from` `time_to` |

附带一个防重放：同一份参数刚刚因参数校验失败过，30 秒内再原样调用会被直接拒绝并给出修正提示，
省掉一次必然失败的重试。另外对 `bash`/`pwsh`/`edit`/`write`/`run_code` 的
sandbox 参数配对错误、以及 `windows_computer_use_accessibility_tree` 的定位参数错误给出提示
（只提示，不改参数、不绕过权限）。

## 安装

DSH 插件管理界面里填：

```
https://github.com/zhongyf221b-spec/dsh-plugins/tree/main/packages/dsh-tool-arg-normalize
```

或命令行（`<profile>` 换成你的 profile 名）：

```bash
dsh plugin --profile <profile> add github:zhongyf221b-spec/dsh-plugins#path:/packages/dsh-tool-arg-normalize
```

本包是 bundle：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，
安装后 DSH 自动把插件行插进 profile 阵容，**不用手改 profile 的 YAML**。
卸载：`dsh plugin --profile <profile> remove dsh-tool-arg-normalize`。

## 验证

```bash
cd packages/dsh-tool-arg-normalize
node test/self-check.mjs        # 纯函数行为
node test/guard-check.mjs       # 白名单 / 边界 / 事件挂载
node test/time-args-check.mjs   # 时间字段
node test/e2e-hook.mjs          # 用真实 cordis 上下文跑 pre-execute / result 钩子
```

安装后在 DSH 里传一次空值参数（例如 `team_task_list` 带 `owner: ""`），不再报冲突即生效。
日志里偶尔会看到 `[arg-normalize] team_task_list cleaned {...}`。

## 结构

```
dsh-tool-arg-normalize/
├── lib/index.js          # 插件本体（apply + 两个导出）
├── cordis.patch.yml      # bundle patch：插入插件行
├── test/                 # 四个检查脚本 + baseline 假宿主
└── package.json
```

## License

MIT
