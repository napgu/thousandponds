# 本机执行端与 Web 交互契约

本机已登录页面通过 `POST /api/v1/commands` 发送 JSON，复用现有会话和本机 IPC。所有操作的失败响应为 `{ok:false,error:string}`。界面应先检查 `ok`，遇到超时先核对进程和任务状态，不自动重复创建会话、输入或提交。只向已授权用户提供终端。终端等同本人在本机操作原版 CLI，输出可能含登录链接和代码，不保存到日志、助手上下文或浏览器持久存储。

## 工作目录

执行端收到本机选择的路径后，`{op:"pick_project"}` 领取一次选择，返回 `{ok:true,project:{id,path,paths,pendingTrust,directoryAccess}}`。旧执行端可能不返回 directoryAccess。数组按选择顺序排列，第一项是主目录。每个目录的 `{path,enter,list,create}` 表示 OS 允许进入、列举和创建的预检结果，未知为 null。创建或替换某个文件能否成功取决于实际操作，目录信任和 Codex 审批都不能改变 OS 权限。

如果 pendingTrust 非空，展示全部待确认的实际目标，发送 `{op:"confirm_project_trust",projectId}` 或 `{op:"cancel_project_trust",projectId}`。信任只在千潭阁内持久化，包含子目录，原 CLI 仍可自行提示信任。一次授权对应一次启动，启动后清空选择，下一次重新领取。网页不得向终端传入程序、命令行参数、环境变量或任意 cwd。

## 本人操作原版 CLI

```ts
type Mode = "auto_review" | "manual" | "full_access"
type Open = {
  op: "terminal_open"
  backend: "codex" | "claude" | "opencode"
  mode: "login" | "api"
  source: "bundled" | "local"
  projectId: string
  cols: number
  rows: number
  authorized: true
  codexMode?: Mode
  fullAccessConfirmed?: true
}
type Command = Open
  | {op: "terminal_read", sessionId: string, cursor: number}
  | {op: "terminal_write", sessionId: string, data: string}
  | {op: "terminal_resize", sessionId: string, cols: number, rows: number}
  | {op: "terminal_close", sessionId: string}
type Opened = {ok: true, sessionId: string}
type Output = {ok: true, data: string, nextCursor: number, exited: boolean, truncated?: boolean}
```

### 打开和授权

- 页面为 Codex 默认选 `source: "bundled"`，本机版本须明确选择 `"local"`。原生桌面入口遵循设置中的来源。任一来源校验失败都停止，不安装、不换源、不切到单次文本任务。Claude 和 OpenCode 仅使用 `local`、单目录，不传 Codex 权限字段。
- Codex 在首个目录启动，传入 `--cd`，其余目录分别用 `--add-dir`。启动前复核目录身份。使用 `--no-daemon` 隔离其他会话，保持正常的原版 CLI 登录和信任提示。用户应核对命令行显示的实际目录、来源、计费方式和权限，并按提示本人输入 `yes`。
- 缺省 `codexMode` 为 `auto_review`，使用官方 `--approve-for-me`。手动模式传 `manual`，使用工作区读写和按需人工审批。仅 `full_access` 必须同时传 `fullAccessConfirmed: true`，经本人再次确认后关闭 Codex 文件和网络沙箱及操作审批，仍受系统权限和受管策略约束。其余模式省略该确认字段，不自动提高权限。原 CLI 的审批和登录提示均由本人操作，禁止用助手的 `review_project` 或 `answer_question` 代答。
- 保留登录模式由原 CLI 管理账号和配置。独立 API 模式在终端输入完整 HTTPS 地址、模型和不回显的密钥。临时配置与原账号分开，CLI 只收到本机中继的一次性口令。禁止在启动请求中传入密钥。输入和屏幕字节经过本机网页会话和执行端，即使隐藏回显，页面也能接触输入。只在可信本机使用，禁用输入日志、终端录制和自动剪贴板读写。

### Windows 首次启动

在 Windows 上，首次使用优先按[原版指引](https://learn.chatgpt.com/docs/windows/windows-sandbox)配置 MXC 或提升模式。0.180.0 在没有沙箱后端时会将工作区读写[降为只读](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/config/src/config_toml.rs#L897-L910)。[附加目录检查](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/additional_dirs.rs#L7-L32)根据主目录的有效策略判断能否继续。[Windows Server 2022 首次启动记录](https://github.com/napgu/thousandponds/actions/runs/51983757948/job/160726031175)复现了系统允许写入、原版 CLI 仍因只读拒绝多目录的情形。

未检测到系统配置或受管策略时，自动审核和手动审批的启动提示提供两个选择。输入 `native` 仅沿用原版沙箱配置。输入 `yes` 同时同意本次使用原版非管理员沙箱作为兼容选项。后者网络隔离较弱，提示注入风险较高，可能调整目录访问控制项，仅在组织允许时使用。界面不得自动回答。检测到系统策略或无法核实策略时，保留登录模式不添加兼容选项，独立 API 按原策略停止。保留全部目录，不会改用 Full Access。助手的项目构建仍要求 MXC。

保留登录模式使用 0.180.0 的[兼容解析](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/windows_sandbox.rs#L136-L171)。`--enable experimental_windows_sandbox` 对本次进程生效，已有的 `windows.sandbox` 或旧版提升模式优先。该参数可覆盖旧版同名开关的 false，且上游已经将其[标为移除](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/features/src/lib.rs#L1875-L1888)，升级必须重验。独立 API 只对私有进程指定 `windows.sandbox="unelevated"`。两者均不写用户配置文件。请将测试用的 CODEX_HOME 放在系统 Temp 之外，原版 CLI 不允许在 Temp 下创建辅助命令。

### 传输和关闭

- 由用户操作会话。Linux 使用 PTY，Windows 使用 ConPTY。使用支持 VT 的终端组件，将 `data` 按标准 Base64 解码为原始字节，按序写入，不逐块按 UTF-8 解码。将键盘、粘贴和组件的终端查询响应按序编码为标准 Base64。每次写入为 1 至 65536 个字节，发送成功仅表示已入队。终端尺寸限制为 2 至 512 列、2 至 256 行。
- `terminal_open` 成功表示辅助进程已启动。请持续轮询 `terminal_read` 读取登录、确认、错误及退出信息。首次 `cursor` 为 0，后续传上次返回的 `nextCursor`。避免重叠读取。每次最多返回 64 KiB，内存仅保留最近 1 MiB。遇到 `truncated: true` 清屏并提示丢失旧输出。遇到 `exited: true` 先处理最后一批字节再关闭。应用不解析原 CLI 的提示或为其批准操作。
- 写入、缩放和关闭成功均返回 `{ok: true}`。需要中断当前轮时发送该 CLI 的原生中断按键。关闭页签或退出登录前主动发送 `terminal_close` 并等待回执。执行端最多同时跟踪 8 个会话，连续 180 秒没有任何终端请求时回收该会话进程。执行端退出时关闭所有终端。重启后原会话 ID 失效，重新选择目录并启动。未获回执时不可自动重放输入。

### 原进程回归

本机发行目录须含 `thousandponds-web`、`thousandponds-executor` 和完整的 `codex-agent`。在一次性账户中运行 `python3 -IB scripts/test_native_pty.py target/debug`。该脚本通过实际网页 HTTP 接口连接执行端，启动真实 Codex 进程。保留登录模式使用临时 CODEX_HOME 和本机模拟 Responses 供应商。原版 Codex 连续两轮执行限定命令，核验实际工作目录、随机文件的创建、修改和读回。默认使用自动审核和真实工作区沙箱。追加 `--preset manual` 可复核手动模式。在一次性测试主机上可显式选择 `--preset full_access`，这项测试不验证系统沙箱。独立 API 模式测试隐藏输入和启动后取消。测试不使用真实登录、付费账户或生产网关。

## 助手会话

普通任务和递归叶子走 `submit`，同一会话后续消息使用已创建的 sessionId。助手使用绑定的供应商，不借用私人 CLI 登录。必传 `authorized:true`、`codexMode`、`assistantInteraction`，界面默认 auto_review 和 true。项目附加 `projectId`、`projectAuthorized:true`。full_access 只允许已选项目且明确提供 `fullAccessConfirmed:true`，其他模式省略该字段。

沿用 `snapshot.live[taskId]` 流式消息、`codexProcesses` 进程、`events` 操作、`projectApprovals` 待办和 `reviewHistory` 结果。技术询问交给助手或本人，原生询问仅交本人。按待办 ID 发送 `{op:"answer_question",id,answer}` 或 `{op:"review_project",id,approved}`，取消使用 `{op:"cancel",taskId}`。不得按消息文字推断批准或授权。

`snapshot.codexVersion` 为受支持的版本号。每条 `codexProcesses` 记录的 `cliVersion` 和 `projectRootCount` 初始为 null，实际线程的版本、工作目录、全部授权目录和审批策略一致后才写入。没有附加项目时项目数为 0。执行端在私有目录启动无守护进程的 app-server，线程以第一项为 cwd。只将其余目录作为附加可写目录校验，拒绝丢失、调序和越权。不会把项目的 Codex 配置、AGENTS.md 或个人账号导入助手。用户原版登录终端则遵循原 CLI 自身配置。

助手的项目读写由宿主工具逐次核对目录身份、授权、文件类型和访问模式。技术询问和项目审批不会把原版用户终端的输入权交给模型。允许的构建或测试在临时副本中执行，需要独立的系统沙箱预检。预检失败不会改成宿主机裸跑。用户需要在原目录直接运行其他命令时，可启动本人终端。

## 浏览器整合验收

合入支持网页终端的界面后，先构建前端，再构建两个本机程序，保证可执行文件旁有完整的 `codex-agent`。安装 `desktop/package-lock.json` 锁定的依赖，将 `CHROMIUM_PATH` 设为测试用的 Chromium 或 Chrome。使用可启动原生沙箱的普通用户，在仓库根目录执行以下命令。

```sh
python3 -IB scripts/test_native_pty.py target/debug --browser
```

该项通过本机执行端的 `--terminal-project` 授权两个临时非 Git 目录用于一次终端启动。普通 `--project` 仅提供目录选择。无头模式的 Full Access 终端另需 `--full-access-terminal-project` 和网页二次确认。Playwright 从网页领取选择、确认信任、核对自动审核和两条路径、输入确认、完成两轮交互并关闭终端。模拟上游分别检查进程工作目录、真实工具回传、磁盘内容和上下文。该用例不覆盖系统目录对话框、真实账号登录或真实计费。

[原生 Codex 的 Git 元数据收集](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/turn_metadata.rs#L689-L708)独立于环境提示词。实际测试中，即使关闭环境提示词和分析，工作区的绝对路径仍可能随 Responses 客户端元数据发出。当前助手禁用了原生 shell，仅给 app-server 进程提供空的私有程序搜索目录和隔离的 Git 环境。回归检查模拟供应商收到的请求体，确保不含测试目录名、Git 远端或 HEAD。独立运行的构建沙箱及本人操作的原版终端仍使用各自的环境。
