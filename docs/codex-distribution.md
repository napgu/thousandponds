# Codex 0.180.0 发行核验

适用本分支的 Windows x64 和 Linux x86_64 构建。已发布的 preview.14 仍带旧引擎。本次未升级或验收 macOS。

## 固定来源

2026-12-26 UTC 查询 [OpenAI 官方稳定发布](https://github.com/openai/codex/releases/tag/rust-v0.180.0) 与 [npm 版本记录](https://registry.npmjs.org/@openai/codex/0.180.0)。GitHub 的最新正式版是 2026-12-23 发布的 `rust-v0.180.0`，非草稿、非预发布，npm 的 `latest` 同为 `0.180.0`。平台后缀来自该版本的 `optionalDependencies`，与[官方启动器的目标映射](https://github.com/openai/codex/blob/rust-v0.180.0/codex-cli/bin/codex.js#L14-L21)一致。构建只使用[清单](../scripts/codex.json)中的确切版本。

| 官方归档 | 字节数 | SHA-256 |
| --- | ---: | --- |
| npm 主包 `@openai/codex@0.180.0` | 4,956 | `e901cbeba1224d545f653b84c7e15c105f0d20e249834c0ab6e525b0cbac6524` |
| [npm Linux x64](https://registry.npmjs.org/@openai/codex/0.180.0-linux-x64) | 163,489,578 | `237ce4730665925c4d49d870daf3a26605a24fdc60987abc939c47085ab44571` |
| [npm Windows x64](https://registry.npmjs.org/@openai/codex/0.180.0-win32-x64) | 173,135,347 | `a268036769577a16341c3adfa83671ad659d18e955f8293ef803ef8ada7774ed` |
| GitHub `codex-package-x86_64-pc-windows-msvc.tar.gz` | 209,374,184 | `d2a45511115ca306fe7827d55e202af3ac25a200962a6ac4cdbb35a621dcfa8b` |

下载并计算三个 npm 归档的 SHA-512，分别对照注册表的 `dist.integrity`。用 [npm 公钥](https://registry.npmjs.org/-/npm/v1/keys)验证每包的两条签名，签名内容为 `<name>@<version>:<integrity>`。再与 [GitHub 发布元数据](https://api.github.com/repos/openai/codex/releases/tags/rust-v0.180.0) 中相应的 `codex-npm-*.tgz` 比对字节数和 SHA-256。Windows 独立包另按 GitHub 的摘要核验。构建不需要在线查询最新版本、公钥或签名。

## 原生文件

- Linux 主程序 `vendor/x86_64-unknown-linux-musl/bin/codex` 共 317,412,152 字节，SHA-256 为 `046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b`。受限命令依赖系统提供的 Bubblewrap 及允许创建用户命名空间的内核策略。参见[上游启动流程](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/linux-sandbox/src/launcher.rs)。
- Windows 主程序 `vendor/x86_64-pc-windows-msvc/bin/codex.exe` 共 412,357,936 字节，SHA-256 为 `1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2`。独立包与 npm 包主程序及 [35 个本机组件](../crates/runtime/src/cli/codex-windows-x64.sha256)逐文件一致。两种安装的 `codex-package.json` 不同，独立包另带 `bin/codex-exec-server.exe`，由 [Windows 运行时](../crates/runtime/src/cli/windows.rs)分别核验。
- 内置 Windows 包把 npm 的 `codex-resources/codex-command-runner.exe` 和 `codex-resources/codex-windows-sandbox-setup.exe` 放到 `codex-agent/codex.exe` 旁。上游的[命令执行器](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/windows-sandbox-rs/src/helper_materialization.rs#L164-L190)和[沙箱设置程序](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/windows-sandbox-rs/src/setup.rs#L918-L935)都优先查找同目录文件。运行时核对三份文件并保持只读句柄。缺失或被替换时停止。系统的 MXC 支持仍需单独验证。

## Linux 复核

在仓库根目录执行。下载需要访问官方 npm。两个探针仅使用临时配置、合成凭据和回环服务。

```sh
python3 -IB scripts/prepare_codex.py
python3 -IB scripts/prepare_codex.py --check
B="$PWD/desktop/src-tauri/codex-agent/codex"
python3 -IB research/codex/verify.py "$B"
python3 -IB research/codex/agent_probe.py "$B"
PONDS_TEST_CODEX="$B" cargo test --locked -p thousandponds-runtime --lib \
  cli::tests::codex_sources_and_one_time_authorization -- --ignored --exact --nocapture
```

Debian 13 x86_64 普通用户实测原版 `codex-cli 0.180.0`。两次独立生成 `app-server generate-json-schema --experimental` 的 v2 文件，SHA-256 均为 `76a81ac2946adc6f39acb42473766bb0e76259750551fd9533421df49c7812ba`。[协议探针](../research/codex/verify.py)先检查该摘要，再检查临时与持久会话、恢复、拒绝重复使用临时会话、错误、截断、未知工具、信号取消、超时和 `turn/interrupt`，逐项确认进程组和目录已清理。[动态工具探针](../research/codex/agent_probe.py)完成两次回环请求，包括一次 `item/tool/call` 回答。两者均检查握手及线程版本。Rust 单次文本入口覆盖本机与内置来源、正常回复、拒绝、工具请求、超时、取消和授权不可重用。

这里的 Windows 核验仅比较了发行文件。Windows 运行和终端回归需查看相应 CI 记录。以上探针不能验证实际账户、付费、生产网关或原生登录。助手与本人终端的授权和生命周期见[本机执行端与 Web 交互契约](codex-runtime.md)。
