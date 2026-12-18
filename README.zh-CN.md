# LaTeX Revise Studio（LaTeX 审阅台）

[English](./README.md) | 简体中文

面向 [Orca](https://github.com/stablyai/orca) 的宽屏 LaTeX 论文审阅与人机协作改稿插件。以论文 Git 仓库为中心，默认对比各分支/工作树与 `main` 基线的全部文字和图片改动，内置离线数学公式渲染与同步 PDF 预览，支持单块并发微调、勾选打包派发与派发前隐藏安全快照，并打通本地整理提交、合入 `main` 与 Overleaf / 科技云 LaTeX / 中国科大 LaTeX 的防覆盖增量同步闭环。

---

## 核心特性

- **规范化多分支对比与零遗漏变更捕获**
  - 按论文仓库聚合该仓下全部 Git 分支与 Worktree（不再限制目录或分支命名）。
  - 默认以 `merge-base(main, target) → 当前工作树` 为对比范围（包含已提交 + 未提交修改），避免 `main` 后续提交干扰；顶栏自定义下拉栏支持随时切换左端基线（分叉点 / 最新 `main` / 台账 Base Commit / 任意分支或 Commit SHA）与右端目标分支。
  - 完整覆盖已跟踪改动、删除、重命名、**未 `git add` 的新增文件**、图片资产及其他非忽略文件，并自动过滤 `*.aux` / `*.log` / `*.synctex.gz` 与主编译输出 PDF 等噪音。
  - 普通无 Worktree 本地分支默认只读对比，支持一键创建隔离 Worktree 立即转入编辑与派发 Bot。
  - 后台静默监听工作树变化：主聊天或外部修改自动无感同步，且已采纳的改动块若再次被改写会自动重置为「已更新·待复核」。

- **一等公民图片与矢量 PDF 对比卡片**
  - 原生支持 `.pdf`（通过 PyMuPDF 高清栅格化矢量图）、`.png`、`.jpg`、`.svg`、`.eps`、`.webp`。
  - 提供 **并排对比**、交互式 **卷帘滑块**、**像素差异高亮（含变化占比）** 三种视图模式。
  - 自动检索 `.tex` 中全部 `\includegraphics` 引用位置并联动跳转，支持原图无损撤回/恢复及直连派发 Bot 改图。

- **学术排版对比与同步 PDF 预览**
  - 离线 KaTeX 渲染行内/行间公式与修改理由，支持行内/左右对照切换及双击直接编辑 `.tex`。
  - 连续滚动 PDF.js 阅读器支持切换 **原稿**（带 SyncTeX 定位与协作者批注高亮）、**Diff**（`latexdiff`）与 **修订（Clean）** 三份 PDF，严格采用**手动编译策略**并清晰提示 PDF 归属与是否过期。

- **双轨 Bot 互动与派发前隐藏 Git 快照**
  - **单块并行只读提案**：同一 `.tex` 文件多处并发精修，产出只读候选 JSON，确认后自底向上安全落盘。
  - **全局指令栏与多块/多图打包派发**：在文字块与图片卡片上勾选多处（或发整篇/未改动段落指令），强绑定当前分支与 Worktree 路径，支持 `@` 联动本机或远程配对服务器上的协作 Bot。
  - **隐藏安全快照**：全局/打包/改图任务派发前自动在 `refs/revise-studio/snapshots/*` 保存完整工作树状态（不污染分支 `git log`），完成后显示增量摘要并支持一键回退。

- **本地收尾与多平台防覆盖线上同步**
  - 提供由用户主动触发的收尾按钮：**工作树本地提交**、**冲突保护合入 `main`**、以及 **同步到 Overleaf / 科技云 LaTeX / 中国科大 LaTeX**（兼容任意自托管 Overleaf/ShareLaTeX 实例）。
  - **推送前强检**：点击同步前先强制对当前单篇论文只读拉取线上最新源码与批注到 `main`，一旦发现合作者直接修改或新增批注立即拦截并引导切到最新 `main` 对照，绝不静默覆盖。
  - **凭据严格隔离**：平台级 Cookie 仅存放在 Orca 加密凭据库（`secrets:own`）或本地 `chmod 600` Cookie 文件中，绝不写入论文目录、`.revise-review.json` 或日志；自动兼容读取 `~/.config/researchos/cstcloud_papers.json` 预填项目链接。

---

## 安装方式

### 通过 Orca CLI 安装

```sh
orca plugin install Chocologism/latex-revise-studio
```

首次安装 `trusted-worker` 插件时，Orca 会列出权限清单与审批指纹（fingerprint），确认后携带指纹重新执行即可批准启用：

```sh
orca plugin install Chocologism/latex-revise-studio --approve <fingerprint>
```

### 通过 Orca 界面安装

1. 打开 **Orca** → **Settings → Plugins**。
2. 选择从 Git 仓库安装：`https://github.com/Chocologism/latex-revise-studio.git`。
3. 核对权限后点击批准启用。

### 环境依赖

- **Orca** `>= 1.4.291`
- **Git**
- **Python 3** + **PyMuPDF**（`pip install pymupdf`，用于 PDF 定位、批注锚定与矢量图片对比渲染）
- **TeX Live / MacTeX**（`latexmk`、`latexdiff`、`synctex`，用于手动编译 Clean / Diff / 原稿 PDF）

---

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `J` / `K` | 下一处 / 上一处改动 |
| `A` | 采纳当前块并跳到下一处未处理 |
| `R` | 撤回当前块（再次按下恢复） |
| `C` | 打开当前块修改意见输入框 |
| `E` | 直接行内编辑修订稿（自动切换左右对照） |
| `⌘↵` / `Ctrl+↵` | 发送单块意见或全局/打包指令 |
| `P` | 在右侧 PDF 中定位当前改动 |
| `Esc` | 收起输入框、浮层菜单或弹窗 |
| `?` | 查看快捷键说明 |

---

## 插件设置

在 **Orca → Settings → Plugins → LaTeX Revise Studio** 中配置：

| 设置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `botNameOrId` | `""` | 派发精修时调用的 Orca Bot 名称或 UUID（留空自动选择首个可用 Bot） |
| `runnerMode` | `"orca-bot"` | 执行引擎：`orca-bot`（多会话并行）、`claude`（`claude -p`）或 `codex`（`codex exec`） |
| `maxConcurrency` | `3` | 后台并行精修上限（`1`–`6`） |
| `manuscriptsRoot` | `""` | 额外扫描论文 Git 仓库与工作树的根目录 |
| `syncPullScript` | `""` | 可选：推送前只读强检拉取脚本路径 |
| `cstcloudConfigPath` | `""` | 可选：`cstcloud_papers.json` 路径，用于自动识别已注册论文项目链接 |

---

## 本地开发与测试

Orca 加载插件目录时直接转译 TypeScript，无需额外构建步骤：

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin dev watch .
```

---

## 开源许可与第三方致谢

本项目采用 [MIT License](./LICENSE) 开源。内置离线前端依赖归属如下：

- [KaTeX](https://katex.org/) — MIT License
- [PDF.js](https://mozilla.github.io/pdf.js/) — Apache-2.0 License
- [Lucide Icons](https://lucide.dev/) — ISC License
