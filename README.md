# dsh-qmsg-inbox

QMSG 持久收件箱的 DSH 宿主插件。取代 `bin/qmsg-inbox.py` + 计划任务 `\QmsgInbox`。

- 每 `intervalSec`（缺省 60s）向本机 QMSG 服务拉 `/history?to=<me>&limit=200`，按 id 去重后追加到 `~/.cache/qmsg/inbox-<me>.jsonl`。
- 文件格式与 python 版逐字段一致，下游 `check-silent.py`、`dsh-mail.py`、`qmsg-inbox-tail.py`、`qmsg-wait.py` 不用改。
- 工具：`qmsg_inbox_status`（只看状态）、`qmsg_inbox_poll`（立刻采一轮）。

安装：

```
plugin_manager(action="install_bundle", target="<本插件的绝对路径>")
```

bundle 的 `cordis.patch.yml` 只在进程启动时应用，装完需手动重启 DSH 才生效。

细节见 [docs/DETAIL.md](docs/DETAIL.md)。
