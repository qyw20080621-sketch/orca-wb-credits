# WorkBuddy Credits for Orca

**简体中文** · [English](README.en.md)

在 [Orca](https://orca.dev) 状态栏与侧栏面板里查看 WorkBuddy 积分额度与本对话用量。数据全部来自本机，无需联网。

![preview](docs/preview.svg)

- **状态栏**
  - `WB xx%` — WorkBuddy 剩余积分（多账户取最近活跃，可指定）
  - `Sess 18c · 6.3M tok · 91t/s` — 本对话：积分 · tokens · 速度
- **侧栏面板（点击状态项或从插件入口打开）**
  - **本对话（精确）**：积分（含子代理）、Tokens 入/出、命中率、速度、首字延迟、轮次
  - **今日**：积分、费用、Tokens、缓存命中、平均速度、首字延迟
  - **按模型（今日）**：模型 / 次数 / 积分 / 入出 / 命中 / 速度
  - **7 日趋势**：每日积分 → 点击切换每日费用 / 每日 Tokens
  - **按模型（7 日）**：7 日维度的模型明细
  - **最近请求**：逐轮 时间 / 模型 / 入出 / 命中 / 速度 / 首字 / 积分
  - **积分余额**：各 WorkBuddy 账户明细与重置时间

## 数据来源

- **Magpie 本地 API**（默认 `http://127.0.0.1:3425`）
  - `/v1/magpie/quotas` — 各账户剩余积分
  - `/v1/magpie/usage?period=today`、`?period=7d` — 今日聚合、按模型、7 日趋势
- **本机 CodeBuddy 会话日志** — `~/.codebuddy/projects/<proj>/<sessionId>.jsonl`
  - 精确逐轮积分（含子代理）、Tokens、首字延迟（`time_to_first_token_ms`）、总耗时（`duration_ms`）→ 速度、缓存命中

## 前置要求

- 已安装 **Orca** 与 **CodeBuddy**（提供 `~/.codebuddy/projects` 会话日志）
- 本机 **Magpie** 正在运行，默认监听 `127.0.0.1:3425`（今日/趋势/余额来自它）
- 插件为 `trusted-worker`（在本机 Node 进程运行），安装时需确认一次授权

## 安装

### 从文件夹（最快）
```bash
orca plugin install "/path/to/wb-credits"
```
或在 Orca：设置 → 插件 → Install from Folder，选择本目录。首次安装会要求批准，按提示执行 `--approve <fingerprint>` 或界面确认。

### 从 Git 仓库
```bash
orca plugin install <owner>/<repo>
# 装指定版本
orca plugin install <owner>/<repo>@v0.2.0
```

## 配置

设置 → 插件 → **WorkBuddy Credits**：

| 键 | 说明 | 默认 |
| --- | --- | --- |
| `endpoint` | Magpie API 地址 | `http://127.0.0.1:3425` |
| `provider` | 统计的 provider | `workbuddy` |
| `account` | 固定账户名；留空自动取最近活跃 | 空 |
| `metric` | 状态栏口径：`remaining` 剩余% / `used` 已用% / `absolute` 剩余 credits | `remaining` |
| `interval` | 刷新间隔（秒） | `30` |

## 说明与限制

- 本对话/逐轮数据来自本地会话日志，**精确**；子代理积分按 `conversationRequestId` 归并到对应轮次。
- 今日/趋势/余额来自 Magpie 的 period 聚合。Magpie 未运行时状态栏显示 `WB ✕`，不崩溃。
- Magpie 不提供「按模型 × 按天」，故趋势按每日总额绘制，模型明细单独成表。
- 多账户默认取最近活跃，可在设置里指定账户名。

## 许可

MIT © 2026 Owen_Q+DSH
