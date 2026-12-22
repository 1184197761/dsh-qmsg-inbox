# dsh-qmsg-inbox

把原 `bin/qmsg-inbox.py` + 计划任务 `\QmsgInbox`（`wscript.exe` 起 `pythonw.exe --once`，每分钟一次）收进 DSH 宿主进程。

## 数据来源

- 上游：本机 QMSG 服务 `GET {base}/history?to=<me>&limit=<limit>`（缺省 `http://127.0.0.1:18800`）。
- 服务由同机的 `dsh-qmsg` 插件提供（`include:qmsg`，DSH 进程内监听 18800）。若该插件未启用，本插件采集会一直报 HTTP 连接失败，心跳照写。

## 落盘（与 python 版逐字段一致，下游不必改）

均在 `~/.cache/qmsg/`：

| 文件 | 内容 |
| --- | --- |
| `inbox-<me>.jsonl` | 每条消息一行原始 JSON（`id/ts/from/to/kind/text/in_reply_to/hops`），无附加字段，只追加 |
| `inbox-<me>.state.json` | `{"ids":[...最多 800 个], "last_ts": <秒>}`，先写 `.tmp` 再 rename |
| `inbox-<me>.heartbeat` | 本地时间 `YYYY-MM-DDTHH:MM:SS\n`，每轮无条件重写 |
| `inbox-<me>.lock` | 单实例锁，写 pid；mtime 超 120s 视为过期并接管 |

消费方（保持不变）：`bin/check-silent.py`（读 `inbox-laptop.heartbeat`）、`bin/dsh-mail.py`（读 `inbox-<QMSG_ME>.jsonl`，本机 `QMSG_ME=dsh-desktop`）、`bin/qmsg-inbox-tail.py`、`bin/qmsg-wait.py`。

## 身份

`me` 解析顺序：`config.me` → 环境变量 `QMSG_ME` → 命中 `config.hostnames` 映射（`{ 主机名子串: 身份 }`，大小写不敏感，缺省无）→ 兜底 `desktop`。

## 采集语义

- 每轮跳过 `from === me` 的消息（自己的发件不进自己的收件箱）与已见过 id。
- 新消息按 `ts` 升序追加，`ids` 只保留最近 800 个。
- 采集失败（服务未起、超时 8s）时不写 jsonl、不动 state，但**心跳照写**——心跳表达的是「采集器活着」，不是「上游可达」；上游状态看 `qmsg_inbox_status` 的「最近一次失败」。
- 同一时刻只允许一轮在跑（内存 inflight 去重 + 磁盘锁，跨进程也与 python 版互斥）。

## 配置项

| 键 | 缺省 | 含义 |
| --- | --- | --- |
| `base` | `http://127.0.0.1:18800` | QMSG 服务地址；缺省时读 `QMSG_BASE` |
| `dataDir` | `~/.cache/qmsg` | 落盘目录 |
| `me` | 自动判 | 本机身份 |
| `intervalSec` | `60` | 轮询间隔（5–3600） |
| `limit` | `200` | 每轮拉取上限（1–200，与 `/history` 上限一致） |
| `statusTool` | `true` | 是否注册 `qmsg_inbox_status` |
| `pollTool` | `true` | 是否注册 `qmsg_inbox_poll` |

## 工具

- `qmsg_inbox_status`：落盘条数、去重表大小、心跳时间与年龄、上次轮询结果。不触发采集。
- `qmsg_inbox_poll`：立刻跑一轮，返回新增条数（等价于旧 `--once`）。

## 能力边界

- **不做**：不发消息、不 ack、不读消息正文给模型——投递与签收属于 `dsh-qmsg`（`qmsg_send`/`qmsg_ack`）；本插件只负责把「发给本机的消息」稳定落盘。
- 宿主进程退出即停止采集。旧计划任务 `\QmsgInbox` 若仍启用，会与本插件抢同一把锁：表现为一方 `skipped`，不会重复落盘，但当天应把计划任务 Disable。
