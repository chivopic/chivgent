<div align="center">
  <a href="https://chivgent-web.vercel.app/"><img src="docs/assets/chivgent-leaf-mark.png" width="80" alt="chivgent 官网"></a>

# chivgent

### 终端里的 coding agent。

和 [Claude Code](https://code.claude.com)、[Codex](https://github.com/openai/codex) 同一类。模型你自己带。

[![npm](https://img.shields.io/npm/v/chivgent?color=111111)](https://www.npmjs.com/package/chivgent) [![CI](https://img.shields.io/github/actions/workflow/status/chivopic/chivgent/ci.yml?label=CI&color=111111)](https://github.com/chivopic/chivgent/actions/workflows/ci.yml) ![Node.js >=22](https://img.shields.io/badge/Node.js-%3E%3D22-111111) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

**[官网 ↗](https://chivgent-web.vercel.app/)** · [架构](docs/architecture.md) · [Shell](docs/shell-sandbox.md) · [登录](docs/subscription-oauth.md) · [English](README.md) · **简体中文**

</div>

chivgent 是运行在当前目录里的本地 coding agent：读项目、改文件、在沙箱里跑命令、随时恢复会话，模型使用你自己的 API Key 或 ChatGPT/xAI 订阅。

![chivgent 首页，显示当前目录、输入框、模型和权限模式](product-media/cli/01-terminal-tui.png)

## 快速开始

需要 Node.js 22+。首次启动若未配置模型会自动打开供应商设置（也可提前导出环境变量，或输入 `/login`）。

```bash
npm install -g chivgent                                          # 或 macOS/Linux：curl -fsSL https://chivgent-web.vercel.app/install.sh | bash
cd /path/to/project && chivgent                                  # 交互式 rich TUI（更新：chivgent update）
chivgent "入口在哪？"                                             # 只读单次提问
chivgent --permission-mode workspace "跑测试并修掉"               # 工作区编辑 + 沙箱命令
chivgent --provider deepseek "讲讲 src/"                         # 指定供应商
chivgent --continue                                              # 恢复当前目录上次会话
```

### 从源码启动

使用 Node.js 22 或更高版本，在仓库根目录运行以下命令即可体验当前分支的 TUI。

```bash
npm ci
npm run build
node dist/cli.js
```

## 权限与安全

| 模式 | 自动允许 | 启用方式 |
| --- | --- | --- |
| `ask-first` | 仅读取；每次改文件和跑命令都需确认 | 本地 rich TUI 默认，或 `--permission-mode ask-first` |
| `workspace` | 工作区编辑与断网沙箱命令（`scope: "network"` / `"host"` 单次确认） | TUI 按 `Shift+Tab` 切到 Auto mode，或 `--permission-mode workspace` |
| `unrestricted` | 沙箱内允许宽宿主机访问与网络；文件工具仍限工作区 | `--permission-mode unrestricted` |
| 只读 | 仅读取；写入和 shell 需显式开关（`--allow-writes`、`--allow-shell`） | `--simple`、headless 和远程启动默认 |

`--permission-mode` 仅对当前进程生效（恢复会话不继承），不能与旧开关（`--allow-writes`、`--allow-shell`、`--approve-all-shell`、`--shell-network`）或 `--serve`/`--connect` 混用。`/plan` 保持只读。

- **工作区文件隔离：** 拒绝 `..`、符号链接逃逸和常见凭据路径。
- **失败即拒绝沙箱：** macOS 用 Seatbelt，Linux 用 Docker，无降级、无原生 Windows shell；非交互和 `--serve` 会话需 `--approve-all-shell`。
- **信任与存储：** 扩展以当前用户身份进程内运行（每目录首次确认）；凭据、日志和 `--serve` Unix socket 仅所有者可读。详见[Shell 安全](docs/shell-sandbox.md)。

## 模型与网页搜索

| 供应商 | `--provider` | 环境变量 | 默认模型 |
| --- | --- | --- | --- |
| OpenAI（Responses API） | `openai`（默认） | `OPENAI_API_KEY` | `gpt-5.6` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-flash` |
| 兼容端点 | `openai-compatible` | `OPENAI_API_KEY` + `OPENAI_BASE_URL` | `OPENAI_MODEL` |
| OpenRouter / Groq / xAI / Moonshot | `openrouter` \| `groq` \| `xai` \| `moonshot` | `<NAME>_API_KEY` | `<NAME>_MODEL` |

`--model` 覆盖模型变量；Key 顺序：`--api-key` → 环境变量 → `~/.chivgent/auth.json`。会话内用 `/login`、`/logout` 管理 API Key 与订阅凭证（支持 TUI 掩码输入与凭证来源显示），用 `/model` 打开可搜索的跨供应商模型选择器（或 `/model provider/model`）。详见[兼容端点](docs/architecture.md#openai-compatible-providers)与[订阅登录](docs/subscription-oauth.md)。

用 `@供应商/模型 问题` 临时提问。rich TUI 中可用 `/reviewer 供应商/模型` 设置审查模型，再用 `@reviewer 问题` 检查改动。用 `/adopt R1.1 要求` 将选中的意见交给主模型。详见[临时提问与独立审查](docs/tui.md#临时提问与独立审查)。

**网页搜索：** 已登录 DeepSeek 官方模型时自动启用（`--no-web-search` 关闭）；也可通过 `--web-search <url>`（`CHIVGENT_WEB_SEARCH_TOKEN`）接入 SearXNG。详见[网页搜索](docs/web-search.md)。

## 会话

本地交互终端默认使用 rich TUI：支持长行自动换行与 Markdown/表格渲染、运行期底部圆角状态框、`Shift+Tab` 循环（Plan → Auto mode → Ask for me）、斜杠命令参数补全（`/model`、`/login`、`/logout`、`/status`、`/diff`、`/resume`、`/compact`），也可用 `--simple` 切回追加式输出。默认轮次预算为 20 轮（启用写入或权限模式为 40 轮，`--max-turns` 最高 200），达上限时自动做一次无工具收尾总结。会话保存在 `~/.chivgent/sessions`（`--continue`、`/resume`、`/compact`、`/status`、`/help`）。详见[TUI](docs/tui.md)与[上下文管理](docs/architecture.md#context-management)。

## 桌面版（开发中）

Electron 桌面应用（`npm run desktop:dev`）复用同一本地 Agent，提供按项目多会话导航（独立草稿与持久化）、流式 Markdown 与 Git diff 视图、文件权限模式（默认只读，可选 `ask-first` 或 `workspace`；暂未启用 Shell，需配置 API Key）、单实例锁与后台通知。详见[桌面行为与限制](docs/desktop-architecture.md)。

![chivgent 桌面版开发预览](product-media/desktop/01-workspace.png)

## 文档与开发

- [1.2.2 发布说明](docs/release-1.2.2.md) · [架构](docs/architecture.md) · [Shell 安全](docs/shell-sandbox.md) · [网页搜索](docs/web-search.md) · [订阅登录](docs/subscription-oauth.md)
- [TUI](docs/tui.md) · [桌面版](docs/desktop-architecture.md) · [Evals](docs/evals.md) · [扩展与远程会话](docs/extensions-and-remote.md)

```bash
git clone https://github.com/chivopic/chivgent.git && cd chivgent && npm install && npm test
```

测试使用脚本化模型客户端，不消耗 API 额度。采用 [MIT](LICENSE) 许可证。
