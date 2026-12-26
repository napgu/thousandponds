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

- Codex 默认选择 bundled、auto_review。本机版本另选 local。Claude 和 OpenCode 使用 local，不传 Codex 权限字段。独立 API 在终端提示时输入地址、模型和密钥，保留登录由原 CLI 管理。禁止将密钥作为启动参数传入。
- 使用支持 VT 的终端组件。data 是标准 Base64 编码的 PTY 原始字节，按序写入终端，不逐块按 UTF-8 解码。首次 cursor 为 0，后续使用上次 nextCursor。避免重叠读取，保序发送键盘和粘贴输入。truncated 表示旧输出已淘汰，清屏并提示。退出时处理最后一批字节并关闭会话。关闭页签或退出登录前也应主动关闭。
- Full Access 需单独警告并传 fullAccessConfirmed。不要为解决文件问题自行提高权限。原 CLI 自己显示的审批和登录提示由本人操作。不能用助手的 review_project 或 answer_question 替用户向 PTY 注入输入。

## 助手会话

普通任务和递归叶子走 `submit`，同一会话后续消息使用已创建的 sessionId。助手使用绑定的供应商，不借用私人 CLI 登录。必传 `authorized:true`、`codexMode`、`assistantInteraction`，界面默认 auto_review 和 true。项目附加 `projectId`、`projectAuthorized:true`。full_access 只允许已选项目且明确提供 `fullAccessConfirmed:true`，其他模式省略该字段。

沿用 `snapshot.live[taskId]` 流式消息、`codexProcesses` 进程、`events` 操作、`projectApprovals` 待办和 `reviewHistory` 结果。技术询问交给助手或本人，原生询问仅交本人。按待办 ID 发送 `{op:"answer_question",id,answer}` 或 `{op:"review_project",id,approved}`，取消使用 `{op:"cancel",taskId}`。不得按消息文字推断批准或授权。
