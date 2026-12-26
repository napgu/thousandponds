# 制作专属环境的 Linux 镜像

开发版安装用户可在「助手设置 → 专属环境 → 准备依赖」中核对下载说明，勾选本人授权，点击「下载并准备镜像」。执行端自带制作工具、清单与许可文件，使用系统 Python 在当前用户的私有目录组装镜像。无需源码或自设路径。首次下载约 205 MiB，请预留 1.5 GiB 空间。关闭网页不会停止准备，可点「取消准备」中止。QEMU、Python 及硬件虚拟化功能需另行确认并安装或启用。[使用和诊断](../../docs/v1/专属环境.md)

- Linux 需要发行版提供的 `/usr/bin/python3`，版本 3.10 或更高。Windows 需要 python.org 的 64 位 Python 3.10 至 3.14，使用默认安装目录。请保留含 HTTPS、LZMA 和 tar 支持的完整标准库。
- 下文适用于**手动构建或离线准备**。从同版仓库根目录运行，选择仅本人可写的新目录，保留现有数据盘。无需管理员权限或 Docker。若指定 `THOUSANDPONDS_VM_IMAGE`，网页不会替换该外部镜像。手动设置变量后请从同一终端启动执行端。

## Windows x64

按 [QEMU 官方下载页](https://www.qemu.org/download/#windows) 的指引选择可信发行包。请自行核对来源和 SHA-512 后决定是否安装。使用 WHPX 时，请在「启用或关闭 Windows 功能」中自行启用「Windows 虚拟机监控程序平台」，按系统提示重启。仍需固件虚拟化支持。详见 [WHPX 指南](https://www.qemu.org/docs/master/system/whpx.html)。

在启动执行端的 PowerShell 中运行以下命令。镜像目录中的 `codex` 是给 Linux 客机使用的原版程序。Windows 版 `codex.exe` 不能作为客机程序。

```powershell
$env:THOUSANDPONDS_VM_IMAGE = Join-Path $env:LOCALAPPDATA "ThousandPonds-Guest-v1"
python -ISB scripts/pond_vm/build.py --codex --output $env:THOUSANDPONDS_VM_IMAGE --cache (Join-Path $env:LOCALAPPDATA "ThousandPonds-Debs")
$env:THOUSANDPONDS_QEMU = "C:\Program Files\qemu\qemu-system-x86_64.exe"
```

## Linux x86_64

在 Debian 或 Ubuntu 上，可检查发行版提供的 `qemu-system-x86` 和 `seabios`，核对版本后按系统提示安装。运行硬件加速前，请确认当前普通用户能访问 `/dev/kvm`，并检查内核的 Landlock 支持。请勿以 root 运行应用。

```sh
umask 077
export THOUSANDPONDS_VM_IMAGE="$HOME/.local/share/thousandponds-guest-v1"
python3 -ISB scripts/pond_vm/build.py --output "$THOUSANDPONDS_VM_IMAGE" --cache "$HOME/.cache/thousandponds-debs"
export THOUSANDPONDS_QEMU=/usr/bin/qemu-system-x86_64
```

Linux 内置来源复用现有 Linux Codex 资源。选择「本机」来源时，两种宿主系统都须把 `THOUSANDPONDS_VM_LOCAL_CODEX` 指向独立核验的 Linux x86_64 原版 `codex` 文件绝对路径。可用 `--codex` 单独准备，版本、大小和摘要必须与 [Codex 发行清单](../codex.json) 相符。当前固定为 0.180.0。切换来源需重启客机。

宿主没有硬件加速时，仅对可信测试内容明确选择 TCG。它会实际启动同一个 Linux 内核，速度受模拟开销和负载影响。[QEMU 官方安全说明](https://www.qemu.org/docs/master/system/security.html)不为 TCG 运行不可信客机提供安全保证。

## 运行文本项目

在网页停止此环境中的活动任务和交互终端，再导入测试目录，例如 `sample`。确认成功后打开环境 Shell，在项目根目录运行以下命令。使用绝对路径可避免在错误目录中执行测试。仅对已审查或可信的代码执行单元测试。

```sh
cd /workspace/sample
python3 -I -m compileall -q .
python3 -I -m unittest discover
```

可用 BusyBox 的 `vi`、`sed`、`diff` 和 `patch` 编辑与核对文本。项目导出前请先结束终端和任务。工作区顶层的 `lost+found` 是 ext4 的恢复目录，普通账户不能读取，在顶层执行 `compileall` 时可能看到该提示。镜像包含 Python 标准库与终端数据，没有自带 Node.js、Cargo 或 Python 第三方包。

目录导入使用客机普通账户和临时目录。所有文件写入后，原子改名为新的工作区子目录，不覆盖同名项目。导出只读该目录的普通文本文件，跳过隐藏项以及 `__pycache__`、`node_modules`、`target`、`dist`、`build`、`venv` 目录。空目录不会传输，遇到链接、特殊文件或不安全路径时拒绝传输。每个项目限 1 至 128 个文本文件，单文件 64 KiB，合计 512 KiB。导出最多检查 4096 个目录项。相对路径限 512 个 UTF-8 字节和 16 层。

## 核验与离线安装

- 手动构建时使用 `--cache` 保存所需的 28 个 Debian 包（约 49 MiB）。若需 Linux Codex，用空镜像目录加 `--codex`，会另存官方 npm 归档 `codex-0.180.0-linux-x64.tgz`，缓存合计约 205 MiB。仅将核验完成的包移入缓存。拒绝意外跳转，Debian 快照仅允许同站点跳到同名包的文件地址。
- 离线重建时复制完整缓存和下列 11 个文件，保持相对路径、文件内容和许可原文不变。命令中用 `--cache` 指向副本，并追加 `--offline`。缺包或摘要错误时停止，无网络回退。自定义输出目录包含 `vmlinuz`、`initrd`，使用 `--codex` 时另含 `codex` 和三份许可文件。网页准备使用一次性缓存。

| 相对目录 | 文件 |
| --- | --- |
| `scripts/pond_vm/` | `build.py`、`debian.json`、`image.json`、`init`、`agent.py`、`child.py` |
| `scripts/` | `codex.json`、`prepare_codex.py` |
| `desktop/src-tauri/codex-agent/` | `LICENSE`、`NOTICE`、`RATATUI-LICENSE` |

- [debian.json](debian.json) 固定 Debian 13.8 trixie amd64 的 28 个包，含 Linux 6.12.117、BusyBox 1.37、Python 3.13 和 Bubblewrap 0.12。使用 2026-11-21 的 Debian 签名 InRelease 核对主仓库 amd64 Packages.xz，后者 SHA-256 为 `be3d7d96a040eda0505c1808cccc67f183bbc05dff0842c50f88e6c396557412`。可在 Debian 上用安装自发行版的 sqv 和 Debian archive keyring 复核保存的同版索引。
- `build.py` 不执行包内脚本，只将指定条目与本目录的客机程序组装成 newc。核对 [image.json](image.json) 后输出 `vmlinuz`、`initrd`。执行端启动前再校验实际复制的内核、initrd 及可选 CLI。CLI 通过只读块设备传送，客机检查只读属性和长度。仅 `/workspace` 位于每潭独占的 ext4 数据盘，重启后保留。临时 HOME、登录与进程不跨重启。
- 镜像仅供用户在本地构建。Debian 组件适用各自许可证，例如 Linux 和 BusyBox 受 GPL 条款约束。包内的 `/usr/share/doc/<包名>/copyright` 及 [Debian 源码库](https://sources.debian.org/) 提供各版本许可和对应源码。重新分发前须另行落实相应的许可声明与源码义务。`--codex` 同步核验并复制原版 LICENSE、NOTICE、RATATUI-LICENSE。

维护者更新时先审查新签名索引和包变更，然后审查客机代码、刷新两项镜像摘要并重新编译执行端。普通安装请勿加 `--update-lock`。使用保存的同版索引和缓存可重复核验。

```sh
python3 -ISB scripts/pond_vm/test_build.py -v
python3 -ISB scripts/pond_vm/test_tree.py -v
python3 -IB scripts/pond_vm/audit.py InRelease Packages.xz
python3 -ISB scripts/pond_vm/build.py --offline --cache "$HOME/.cache/thousandponds-debs" --output "$THOUSANDPONDS_VM_IMAGE" --update-lock
cargo test --locked -p thousandponds-runtime --lib environment::machine::tests::real_guest_persists_across_clean_restart -- --ignored --exact --nocapture
```
