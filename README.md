# dsh-logs

把 DSH 的全局日志做成一个可查看的面板——类似 `journalctl -f`，但只在浏览器里。

## 干什么用

- **实时**看到整个 DSH 进程的输出：主程序、每个插件、报错堆栈
- 出问题时不用再去看启动 DSH 的那个终端，也不用翻日志文件
- 支持按级别、按来源（哪个插件）过滤，按关键字搜索
- 暂停时**主机仍在记录**，恢复后接着看，不会丢
- 一键复制当前过滤结果，方便贴给别人

## 安装

```sh
dsh plugin --profile web add github:cc7w7cc/dsh-logs
```

或者从插件市场装。装完重载 profile 即可。

## 用法

右侧栏 `＋` → **日志**。

```
┌────────────────────────────────────────────┐
│ [error▾] [全部来源▾] [过滤文字…] 暂停 跟随 复制 清空 │
├────────────────────────────────────────────┤
│ 01:55:02.117  browser    ready                    │
│ 01:55:04.530  logs       日志采集已启动…          │
│ 01:55:09.880  stream     routes ready             │
├────────────────────────────────────────────┤
│ ● 实时   128 / 512 条   缓冲 512 条               │
└────────────────────────────────────────────┘
```

| 按钮 | 作用 |
|---|---|
| 级别 | 只看 `info` 及以上，或只看 `warn` / `error` |
| 全部来源 | 按插件过滤（来源取自日志行开头的 `[browser]` 这类前缀） |
| 过滤文字 | 关键字过滤，忽略大小写 |
| 暂停 | 停止刷新视图（Host 继续记录），用来仔细看某段 |
| 跟随 | 自动滚到底部；往上滚动查看历史时会自动停止跟随 |
| 复制 | 复制当前过滤后的全部内容 |
| 清空 | 清空 Host 里的环形缓冲（采集继续） |

## 留存策略

工具栏最左边可以选磁盘日志保留多久（**默认保留 1 周**）：

| 选项 | 行为 |
|---|---|
| 保留 1 天 | 超过 1 天的日文件自动删除 |
| **保留 1 周（默认）** | 超过 7 天自动删除 |
| 保留 1 个月 | 超过 30 天自动删除 |
| 永不删除 | 一个都不删（自己注意磁盘） |
| 手动清理 | 不自动删，只在你点「清理已过期」时按策略清理 |

- 文件按**本地日期**切分：`~/.dsh/logs/dsh-logs-YYYY-MM-DD.log`
- 启动时清理一次，之后每小时检查一次（跨天自动开新文件）
- 策略保存在 `~/.dsh/dsh-logs.json`
- 页脚显示当前磁盘占用和是否自动清理

## 滚动窗口与磁盘历史

界面是一个**滚动窗口**，和 `journalctl -f` 一样：

- 最新的行持续追加在底部，自动跟随
- 内存窗口一满（普通 5000 条 / 原始模式 20000 条），**最上面的行自动滑出**，不会卡住
- 滑出内存不等于丢：每一行同时写入 `~/.dsh/logs/dsh-logs.log`（超过 20MB 轮转成 `.1`），
  页脚会显示这个路径，完整历史都在里面

```sh
tail -f ~/.dsh/logs/dsh-logs.log        # 在终端里看同一份
grep -i error ~/.dsh/logs/dsh-logs.log  # 翻旧记录
```

## 记录范围

- **所有**插件和 DSH 自身的 `console.log / info / warn / error` 输出
- 写到 stderr 的内容标记为 `error`（错误级别）
- 未捕获的 Promise 异常
- 保留最近 **5000 条**，超出后丢最早的

## 留存策略

工具栏最左边可以选磁盘日志保留多久（**默认保留 1 周**）：

| 选项 | 行为 |
|---|---|
| 保留 1 天 | 超过 1 天的日文件自动删除 |
| **保留 1 周（默认）** | 超过 7 天自动删除 |
| 保留 1 个月 | 超过 30 天自动删除 |
| 永不删除 | 一个都不删（自己注意磁盘） |
| 手动清理 | 不自动删，只在你点「清理已过期」时按策略清理 |

- 文件按**本地日期**切分：`~/.dsh/logs/dsh-logs-YYYY-MM-DD.log`
- 启动时清理一次，之后每小时检查一次（跨天自动开新文件）
- 策略保存在 `~/.dsh/dsh-logs.json`
- 页脚显示当前磁盘占用和是否自动清理

## 滚动窗口与磁盘历史

界面是一个**滚动窗口**，和 `journalctl -f` 一样：

- 最新的行持续追加在底部，自动跟随
- 内存窗口一满（普通 5000 条 / 原始模式 20000 条），**最上面的行自动滑出**，不会卡住
- 滑出内存不等于丢：每一行同时写入 `~/.dsh/logs/dsh-logs.log`（超过 20MB 轮转成 `.1`），
  页脚会显示这个路径，完整历史都在里面

```sh
tail -f ~/.dsh/logs/dsh-logs.log        # 在终端里看同一份
grep -i error ~/.dsh/logs/dsh-logs.log  # 翻旧记录
```

## 记录范围（补充：结构化事件）

除了进程输出，还订阅了 **78 个 Cordis 事件**（`source` 显示为 `event`）：

| 事件 | 显示成 |
|---|---|
| `session/event` | `seq=33161 type=step/start`（会话里的每条事件） |
| `session/created` / `disposed` | `session=<id>` |
| `session/flush` | `session=<id>` |
| `agent/assistant-stream` | `frame=start/chunk/end`（限速 5 行/秒） |
| `agent/status` | `status=idle/running` |
| `tools/result` | `tool=<名字> ok=<成功>` |
| `plugin-manager/install-state` | `phase=… name=…`（插件安装阶段） |
| `plugin-manager/install-log` | 安装输出原文 |
| `plugin-manager/changed` | 插件/包变更 |
| `domain/changed` | `table=… key=… op=…`（存储写入） |
| `settings/document-updated` | `ns=… rev=…` |
| `app-boot/config-reload` | profile 补丁重新组合 |
| …还有 60 多个 | JSON 摘要（深度 2、单值 120 字、整行 220 字） |

**只订阅 `emit` / `parallel` 事件。** `waterfall` / `serial` / `bail` 是决策链，监听者不调 `next()` 就会把 DSH 的流程截断，所以日志器不碰它们。

## 想连启动过程一起看

插件本身要等 profile 组合完才加载，DSH 自己的启动输出（约 20–30 秒）那时已经过去了。
把 DSH 的输出重定向到文件，本插件会在加载时**回填**该文件并持续跟随：

```sh
dsh web --port 3080 >> ~/.dsh/logs/dsh-web.log 2>&1
```

默认路径 `~/.dsh/logs/dsh-web.log`，可用 `DSH_LOGS_FILE=/别的/路径` 指定。回填的行来源显示为 `file`。

## 浏览器端的报错

各个插件的 **client 半边**（跑在浏览器里）的 `console` 输出和未捕获错误，
会通过 `POST /dsh-logs/append` 转发到这里，来源显示为 `client`。
没有这一步，这些报错只在开发者工具里，宿主看不到。

## 限制

- 不重定向输出的话，从**插件加载那一刻**开始记录；启动过程见上一节。
- DSH 的输出本身不带级别，stdout 一律记为 `info`，只有 stderr 记为 `error`。按文本猜级别只会更糟。
- 插件安装**进度条**目前没有百分比可读：`install-state` 只有阶段（phase），没有 0–100%。界面上先按阶段文字呈现。

## 开发者

Host 半边把 `process.stdout/stderr` 的 `write` 包了一层（DSH 用 `vm` 沙箱跑插件，各插件拿到的是自己那份 `console` 包装，只有进程流能看到全部），
再通过 `GET /dsh-logs/tail?since=<seq>` 提供增量读取。客户端每 1 秒增量拉一次，过滤都在本地做。

- `GET /dsh-logs/tail?since=0&limit=500&level=warn&source=browser` — 增量/过滤
- `GET /dsh-logs/info` — 缓冲状态与来源统计
- `POST /dsh-logs/clear` — 清空缓冲
