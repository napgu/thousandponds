# 制作专属环境的 Linux 镜像

从仓库根目录操作，使用 Python 3.11 以上版本。选择仅当前用户可写的新目录，保留已经存在的用户数据盘。构建使用 Python 标准库，无需管理员权限或 Docker。运行时仅从执行端读取以下环境变量。

## Windows x64

按 [QEMU 官方下载页](https://www.qemu.org/download/#windows) 的指引选择可信发行包。请自行核对来源和 SHA-512 后决定是否安装。使用 WHPX 时，请在「启用或关闭 Windows 功能」中自行启用「Windows 虚拟机监控程序平台」，按系统提示重启。仍需固件虚拟化支持。详见 [WHPX 指南](https://www.qemu.org/docs/master/system/whpx.html)。

在启动执行端的 PowerShell 中运行以下命令。镜像目录中的 `codex` 是给 Linux 客机使用的原版程序。Windows 版 `codex.exe` 不能作为客机程序。

```powershell
$env:THOUSANDPONDS_VM_IMAGE = Join-Path $env:LOCALAPPDATA "ThousandPonds-Guest-v1"
python -IB scripts/pond_vm/build.py --codex --output $env:THOUSANDPONDS_VM_IMAGE --cache (Join-Path $env:LOCALAPPDATA "ThousandPonds-Debs")
$env:THOUSANDPONDS_QEMU = "C:\Program Files\qemu\qemu-system-x86_64.exe"
```

## Linux x86_64

在 Debian 或 Ubuntu 上，可检查发行版提供的 `qemu-system-x86` 和 `seabios`，核对版本后按系统提示安装。运行硬件加速前，请确认当前普通用户能访问 `/dev/kvm`，并检查内核的 Landlock 支持。请勿以 root 运行应用。

```sh
umask 077
export THOUSANDPONDS_VM_IMAGE="$HOME/.local/share/thousandponds-guest-v1"
python3 -IB scripts/pond_vm/build.py --output "$THOUSANDPONDS_VM_IMAGE" --cache "$HOME/.cache/thousandponds-debs"
export THOUSANDPONDS_QEMU=/usr/bin/qemu-system-x86_64
```

Linux 内置来源复用现有 Linux Codex 资源。选择「本机」来源时，两种宿主系统都须把 `THOUSANDPONDS_VM_LOCAL_CODEX` 指向独立核验的 Linux x86_64 原版 `codex` 文件绝对路径。可用 `--codex` 单独准备，版本、大小和摘要必须与 [Codex 发行清单](../codex.json) 相符。当前固定为 0.180.0。切换来源需重启客机。

宿主没有硬件加速时，仅对可信测试内容明确选择 TCG。它会实际启动同一个 Linux 内核，速度受模拟开销和负载影响。[QEMU 官方安全说明](https://www.qemu.org/docs/master/system/security.html)不为 TCG 运行不可信客机提供安全保证。

## 核验与离线安装

- `--cache` 保存所需的 Debian 包。若还需准备 Linux Codex，首次用空镜像目录加 `--codex`，会缓存官方 npm 归档。离线时携带脚本、仓库内的 Codex 清单与许可证、完整缓存，在同一命令末尾加 `--offline`。不论缓存是否命中，均先核验包长度和摘要，失败不会执行安装脚本或改用其他版本。
- [debian.json](debian.json) 固定 Debian 13.8 trixie amd64 的 22 个包，含 Linux 6.12.117、BusyBox 1.37、Python 3.13 和 Bubblewrap 0.12。使用 2026-11-21 的 Debian 签名 InRelease 核对主仓库 amd64 Packages.xz，后者 SHA-256 为 `be3d7d96a040eda0505c1808cccc67f183bbc05dff0842c50f88e6c396557412`。可在 Debian 上用安装自发行版的 sqv 和 Debian archive keyring 复核保存的同版索引。
- `build.py` 不执行包内脚本，只将指定条目与本目录的客机程序组装成 newc。核对 [image.json](image.json) 后输出 `vmlinuz`、`initrd`。执行端启动前再校验实际复制的内核、initrd 及可选 CLI。CLI 通过只读块设备传送，客机检查只读属性和长度。仅 `/workspace` 位于每潭独占的 ext4 数据盘，重启后保留。临时 HOME、登录与进程不跨重启。
- 镜像仅供用户在本地构建。Debian 组件适用各自许可证，例如 Linux 和 BusyBox 受 GPL 条款约束。包内的 `/usr/share/doc/<包名>/copyright` 及 [Debian 源码库](https://sources.debian.org/) 提供各版本许可和对应源码。重新分发前须另行落实相应的许可声明与源码义务。`--codex` 同步核验并复制原版 LICENSE、NOTICE、RATATUI-LICENSE。

维护者更新时先审查新签名索引和包变更，然后审查客机代码、刷新两项镜像摘要并重新编译执行端。普通安装请勿加 `--update-lock`。使用保存的同版索引和缓存可重复核验。

```sh
python3 -IB scripts/pond_vm/audit.py InRelease Packages.xz
python3 -IB scripts/pond_vm/build.py --offline --cache "$HOME/.cache/thousandponds-debs" --output "$THOUSANDPONDS_VM_IMAGE" --update-lock
cargo test --locked -p thousandponds-runtime --lib environment::machine::tests::real_guest_persists_across_clean_restart -- --ignored --exact --nocapture
```
