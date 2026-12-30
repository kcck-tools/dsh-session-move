# @kcck/dsh-session-move

DeepSeek Harness (DSH) 插件：把一条会话（对话）移动到另一个项目（工作区）。

只做一件事——**会话移动到项目**。本包从 `ui-tweaks` 中拆出，原始版权归 `kcck-tools` 所有，以 MIT 许可证发布。

## 功能

- **侧栏 `⋯` 菜单**：鼠标移到左侧某条会话 → 点该行 `⋯` → 菜单出现「📁 移动到项目 ▸」。悬停约 150ms 或点击展开二级项目列表。
  - 列出 DSH 当前所有项目；当前所在项目左侧显示 `✓` 并置灰。
  - 目录不存在、Git worktree、Git 子模块的项目也会列出，但置灰并标注原因。
  - 点击其他项目立即移动，不弹二次确认。
  - 斜着把鼠标移向二级列表不会中途消失（安全三角 + 450ms 延迟）。
  - 面板底部固定灰字：「只移动这条对话，分支不会跟随」。
- **左键拖拽**：按住左侧栏中的一条会话，拖到另一个项目的文件夹头行，目标行高亮，松手即移动。拖到同一项目内不接管，保持 DSH 原生排序；拖动前已选中文字（非空选区）时不接管。
- **成功提示与撤销**：移动成功后底部出现轻提示「已移动到『XX』」8 秒，带「撤销」按钮；撤销会尝试移回原项目。已在目标项目时给出「对话已在该项目下」提示。
- **失败提示**：按原因给出明确中文提示（运行中/等待审批、日志句柄不可用、目标已存在同名目录、目标目录已不存在、Git worktree/子模块、后台未加载等）。

### English summary

A DSH plugin that moves one session (conversation) to another project/workspace. Use the sidebar session `⋯` menu (「移动到项目」 with a project submenu) or drag the session onto a project folder header row. A toast with Undo appears after a successful move. Running sessions or sessions awaiting approval/answers cannot be moved. Moving rewrites the session directory, the session log header `cwd`, the working-directory state, and the workspace registry index; failures roll back in order. Extracted from `ui-tweaks`; original copyright `kcck-tools`; MIT licensed.

## 安装

```bash
dsh plugin --profile desktop add @kcck/dsh-session-move
```

也可以打开 DSH 的 **Plugins → Add plugin**，选择本地插件目录或输入包名安装。

安装后按 DSH 的提示启用/重启；本仓库只包含插件源码，不会自动修改或安装到任何 profile。

## 使用

1. 在左侧栏找到要移动的会话。
2. 方式一：点会话行的 `⋯`，选择「📁 移动到项目 ▸」，再点目标项目。
3. 方式二：左键按住会话行，拖到目标项目的文件夹头行后松手。
4. 成功后点击底部提示里的「撤销」可移回原项目。

## 边界与风险

- **运行中不可移动**：正在运行、等待审批或等待回答的会话会被拒绝（通过 `workspace/session-activity` 判定；拿不到活动信息时 fail-closed 拒绝）。
- **会改动的持久化状态**：
  - 会话目录从 `$DSH_HOME/sessions/<旧 projectKey>/<会话 id>` 移到目标项目的 `projectKey` 目录；
  - 当前日志生成文件的**首帧（header）**中的 `cwd` 改写为目标项目路径，后续已提交事件帧保持逐字节不变；
  - 工作区注册表（workspace registry）的 `attachSession` / `detachSession` 账本与 header 索引同步；
  - 当前打开的 live 会话的 header / writer header 与 `workingDirectory` 一起切换；
  - 空闲冷会话若存在显式 `working-directory/change` 投影，会追加一条指向新目录的 change 事件。
- **失败回滚**：移动过程中的任何失败都会按注册表可接受的顺序回滚已应用的步骤（目录、header、索引、账本、workingDirectory）。若回滚本身也有失败，结果会返回 `rolledBack: false` 和 `warning`，提示里会附带显示，不会静默吞掉。
- **只移动当前这一条会话**：分支、子任务、派生会话不会跟随。
- **Git 限制**：源会话或目标项目位于 Git worktree / 子模块时拒绝移动；`.git` 文件不可读或无法识别时 fail-closed 拒绝。
- **大日志 / 旧格式**：冷会话日志超过 32MB，或 `formatStatus !== 'current'` 时，跳过追加 `working-directory/change` 并返回 warning；目录与 header 仍照常迁移。
- **落盘强度**：写会话头与暂存文件使用写文件 + 改名（未做额外 `fsync`）；正常退出或进程崩溃不会留下半截文件，但断电型崩溃不保证刚写入内容已落盘。
- **启动恢复**：进程在「移到暂存区」之后、「移到目标」之前退出时，下次 Host 启动会把暂存目录中带合法新 header 的会话目录补完；目标已存在同名目录时保留在暂存原地并记录 warn，不覆盖。自动补完只做目录搬迁，不重建工作区注册表索引/账本，所以侧栏归属可能需再次重启或刷新视图后完全同步。
- **暂存目录**：`$DSH_HOME/.dsh-session-move-staging`（本插件独立命名，避免与其他 session-move 插件争抢暂存目录 / 误恢复对方在途会话）。
- **依赖 DSH 版本**：Host 依赖 `webServer`、`workspaceRegistry`、`sessionPersistence`、`sessions`、`agents`、`workingDirectory`、`waterfall` 等服务，Client 依赖 `sidebar.workspaces.session.menu.item` 槽位与 `@deepseek-ai/dsh-client-ui-primitives` 的 `MenuItemButton`（缺失时回退为普通按钮）。缺少必要 Host 服务时三条路由返回 503 `session-move/unavailable`。
- **HTTP 路由**（仅本机回环 Host）：
  - `GET /dsh-session-move/workspaces?sessionId=`
  - `POST /dsh-session-move/move`
  - `GET /dsh-session-move/diagnostics?sessionId=&targetWorkspaceId=`
  - 与 `ui-tweaks` 共享同一套 Host/Origin/sec-fetch-site 校验逻辑；POST 还要求 `content-type: application/json` 和自定义头 `x-dsh-session-move: 1`，请求体流式上限 64KB（超出 413）。
- **无功能开关**：本包只包含会话移动功能，不包含重启按钮、结项标记、草稿暂存、消息删除或 `features.json`。
- **隔离验证**：已在 compact-lab 隔离 profile 安装并启动，Host 路由成功注册并响应；客户端 UI 以单元测试和假 DOM 冒烟测试为准，未在 desktop profile 与真实用户数据上做页面交互验证。

## 测试

在包目录下执行（需要 Node.js，建议 Node 22+；测试用到 `node:zlib` 的 zstd API）：

```bash
# 语法检查
node --check index.js
node --check guard.js
node --check session-move-host.js
node --check client.js

# 宿主端纯函数 / 路由测试（42 项）
node --test test/session-move-host.test.mjs

# 宿主入口 apply() 挂载检查
node --test test/index.test.mjs

# 客户端冒烟（模块加载、⋯ 菜单二级面板、安全三角、拖拽、撤销、错误文案）
node test/session-move-smoke.mjs

# 或一次执行
npm test
```

本地测试结果：`node --check` 全部通过，宿主端测试 42/42 通过，宿主入口 `apply()` 测试 1/1 通过，客户端冒烟输出 `SESSION_MOVE_SMOKE_PASS`。

## 文件结构

- `index.js`：Host 入口，在 `webServer` 可用时挂载三条路由并注入请求防护。
- `guard.js`：本机回环 Host/Origin/sec-fetch-site 校验与自定义请求头校验。
- `session-move-host.js`：会话移动核心与三条 HTTP 路由（从 `ui-tweaks` 拆出的独立实现）。
- `client.js`：`window.__ModuleLoader__.load` 工厂，注册 `sidebar.workspaces.session.menu.item` 槽位、`⋯` 菜单二级面板、拖拽、toast、守卫与清理。
- `cordis.patch.yml`：插入 `dsh-session-move` 行（`@kcck/dsh-session-move`）。
- `locale/zh.json`、`locale/en.json`、`icon.svg`：插件展示元数据与图标。
- `test/`：宿主端、入口与客户端测试。
- `LICENSE`：MIT。

## 来源与许可证

本包从 `ui-tweaks` 中拆出，仅保留 `sessionMove`（会话移动到项目）相关代码与资源；原始版权归 `kcck-tools` 所有。以 MIT 许可证发布，详见 [LICENSE](LICENSE)。
