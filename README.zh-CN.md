# LaTeX Revise Studio（LaTeX 审阅台）

[English](./README.md) | 简体中文

面向 [Orca](https://github.com/stablyai/orca) 的宽屏 LaTeX 论文差异审阅插件——**100% 自包含、零个人耦合、零目录污染、无需 PyMuPDF 即可开箱使用、中英双语自适应**。

在宽屏双栏界面中零遗漏审阅任意分支/提交与原稿之间的全部文本改动、未跟踪新文件与图片/矢量 PDF 插图变化，联动预览 Clean / 红蓝 Diff / 原稿 PDF，按需派发并行或全局 AI 精修（附隐藏 Git 快照一键无损回退），并支持本地 Git 闭环及 Overleaf / 任意自建 Overleaf CE 平台的先拉后推安全同步。

---

## 核心特性

- **Overleaf / 自建 Overleaf CE 实时协同双轨审阅（`v1.0`）**：左侧原稿可直接保持与 Overleaf 或任意高校/实验室自建 Overleaf CE 的持久 Socket.IO 实时连接，右侧为本地与 AI Bot 修改工作稿。顶栏实时展示在线协作者彩色光标胶囊（精确到文件与行号，点击直跳），告别盲改撞车。
- **全文双栏实时展开 ↔ 折叠差异卡片一键切换（`v1.0`）**：顶栏一键切换 **「差异卡片」** 与 **「全文双栏」**——展开后左栏直接呈现带协作者实时闪烁光标、名字旗标与紫色新改高亮的完整云端稿件，右栏对齐本地修改稿并支持逐段操作。内置超长单行 LaTeX 段落**分句二级词级对齐**与 **`% 注释` 视觉折叠**（精准保留 `99\%` 与 `\url{%20}`，绝不篡改底层文件）。
- **单块精准微创推上云 & 5 秒空闲无感自动同步（`v1.0`）**：审过哪一条即可点 **「采纳并推上云」**（或多选打包仅推已勾选），通过 ShareJS 字符级 OT 在 ~200ms 内仅将该段落推上 Overleaf，未审阅块留在本地不受牵连、线上批注锚点完好保留；协作者在线修改你未触碰的段落时，停笔 5 秒且无 Bot 写盘即自动无感吸收到本地；若双方改到同一段则高亮「双向碰撞」并提供一键推本地 / 用云端 / 让 Bot 融合。
- **单分支线性里程碑时间线（`M → M+1` 步进）与四角色实名溯源（`v1.0`）**：无需建多分支/多目录，直接在 `main` 单分支打里程碑即可线性推进（同时完整兼容多 Worktree）。点击顶部时间线任意历史节点 `M`，自动切换左 `M` → 右 `M+1` 查看两次里程碑之间的纯增量改动，支持 `◀ 上一段 / 下一段 ▶` 步进与按 **`☁️ 线上协作者真名` / `🤖 AI Bot` / `✍️ 手动修改` / `🔀 碰撞融合`** 一键筛选。

- **零配置自动发现 + 侧边栏显式绑定**：自动识别 Orca 中已打开的 LaTeX Git 项目与工作树，同时在侧边栏直接提供「添加本地目录」（支持系统文件夹选择器或路径粘贴）。若选中尚未初始化的普通 LaTeX 文件夹，提供**一键初始化 Git 基线**引导。
- **零目录污染（系统标准缓存）**：审阅会话、编译生成的 PDF、AI 提案回执和临时缓存全部归口到系统标准缓存目录（macOS：`~/Library/Caches/latex-revise-studio`；Linux：`~/.cache/latex-revise-studio`；Windows：`%LOCALAPPDATA%\latex-revise-studio\Cache`），绝不向论文目录或上级目录写入临时文件，不触发 iCloud/Dropbox/OneDrive 网盘冲突，也不污染投稿打包。内置过期缓存自动清理、**打开/清理缓存**与 **导出 PDF** 按钮。
- **作者主导的小轮敲定与大轮收尾**：Bot 仅负责编辑工作树文件，禁止私自 `git commit` 或越权递增小轮/大轮号。点击对比栏 **「轮次敲定」** 即可随时 **敲定本小轮**（自动整理提交并打 Git 标签 `revise-pass/<branch>/<N>`，可选切换为「本小轮新增」聚焦视角，后续只显示新小轮增量，历史采纳记录由持久分支台账永久保存），或 **结束本大轮**（安全合入 `main`、打归档标签 `revise-round/<branch>-final` 并一键创建打开下一大轮如 `revise/R2` 的干净工作树）。
- **任意两阶段 A → B 历史回看与零遗漏对比（切视角不丢进度）**：对比栏左右两端均支持自由选择阶段——左端可选「本小轮新增（`last-pass`）」、`merge-base(main)`、最新主分支、只读线上镜像、任意历史小轮里程碑或 Commit/Tag；右端除实时工作树与分支外，也可选择任意历史小轮、只读线上镜像或自定义提交进入**只读历史回看**（支持一键 **「仅看本小轮」** 如 `#4 → #5` 增量对比），绝不覆盖或丢失实时工作树的采纳记录；完整覆盖已跟踪改动、删除、重命名、未跟踪新文件与实时外部改动。
- **一等公民图片与矢量 PDF 对比（无需 PyMuPDF）**：对 PNG / JPG / SVG / WebP / GIF 与矢量 PDF 插图提供**并排 / 卷帘 / 像素差异热力图**三种视图，缺 `pymupdf` 时自动由内置 PDF.js + 浏览器 Canvas 完整渲染并计算像素变化占比，同时检出 `.tex` 中 `\includegraphics` 引用位置并支持无损撤回/恢复。
- **内置离线 PDF 预览与编译引擎自适应**：内置离线 PDF.js 连续滚屏预览（原稿 / 红蓝 Diff / 新稿）、护眼纸色、点击改动块联动定位、**导出 PDF**，以及自动识别 `pdflatex` / `xelatex`（检测到 `ctex`/`xeCJK`/`fontspec` 自动切换）/ `lualatex` 编译引擎。
- **可选 AI 精修（严格职责分离）**：自动探测 **Orca Bot**、**Claude Code CLI** 或 **Codex CLI**，也可在界面直接切换；本机未配置任何 AI 时自动优雅退化为纯 Diff/PDF 审阅台。后台模板仅传递任务上下文、安全边界与回执契约，绝不干预 Bot 自身技能配置；全局/打包/图片改写前自动保存隐藏 Git 快照（`refs/revise-studio/snapshots/*`），随时一键无损回退。
- **100% 自包含无损 Overleaf / Overleaf CE 同步（只读镜像审阅 + 无痛三方合入）**：以 Overleaf 官方为默认预设，粘贴任意高校/科研云/实验室自建 Overleaf CE 项目链接（`https://<域名>/project/<id>`）即可自动建档；凭据默认走 Orca 系统钥匙串加密保存（本地文件仅作高级选项）。拉取线上更新仅写入独立只读镜像（`refs/revise-studio/remote-sync`），**绝不静默修改 `main`**；检测到线上新改动时在顶部中性横幅提示，可先点「查看线上改动」逐条核对文字与图片变化，再一键创建安全快照并三方合入当前工作树分支（自动记为新「线上同步」小轮，无需被迫重开大轮，冲突自动回滚保护现场）。已有 `.tex`/`.bib` 文本推送走 **Overleaf 实时 Socket.IO 字符级微创 OT 差分（`applyOtUpdate`）**，完整保留线上批注锚点不塌缩且遇异常严格 fail-closed；图片/二进制与新增文件走 CSRF 增量 `/upload`。
- **中英双语自适应 + 新手 3 步引导 + 环境体检**：默认跟随 Orca 语言自动切换简体中文 / English 并支持手动覆盖；首次无项目时展示 3 步快速引导卡片，侧边栏底部内置可折叠「运行环境体检」抽屉。

---

## 安装方式

### 通过 Orca CLI 从 GitHub 安装

```bash
orca plugin install Chocologism/latex-revise-studio
```

由于本插件以 `trusted-worker` 模式运行（用于本地 Git 差异计算、LaTeX 编译及文件读写），首次安装时 Orca 会展示权限与指纹，确认后执行：

```bash
orca plugin install Chocologism/latex-revise-studio --approve <fingerprint>
```

### 通过 Orca 桌面端界面安装

打开 **Settings → Plugins → Install from GitHub**，输入 `Chocologism/latex-revise-studio` 并同意权限提示即可。

---

## 环境要求

- **Orca** `>= 1.4.291`
- **Git**（核心依赖；普通未建仓目录可在侧边栏一键初始化 Git 基线）
- **可选 — 本地 PDF 编译**：TeX Live / MacTeX（`latexmk` 与 `latexdiff`）
- **可选 — AI 精修**：至少一个 **Orca Bot**，或本机 **Claude Code CLI**（`claude`）/ **Codex CLI**（`codex`）；不装 AI 也可完整使用纯 Diff/图片/PDF 审阅功能
- **可选 — 线上 Overleaf 同步**：Python 3 标准库即可（零第三方 pip 依赖）
- **可选 — SyncTeX 高精度加速**：`python3 -m pip install pymupdf`（用于词级高亮框精准定位；不安装时内置 PDF.js 会自动接管 PDF 预览、矢量图对比与文本搜索）

---

## 快速上手

1. 在 Orca 右侧边栏打开 **LaTeX Revise Studio** 面板。
2. Orca 中已打开的 LaTeX Git 项目会自动出现；也可点击 **添加本地目录**（支持系统选目录或直接粘贴路径）绑定单篇论文或批量扫描目录。
3. 选中分支并点击 **打开宽屏审阅台**。
4. 逐块审阅文字改动（`A` 保留、`R` 撤回、`E` 行内编辑、`C` 派发 AI）与图片差异（并排 / 卷帘 / 像素差异）。
5. 点击 **编译 PDF** 生成 Clean 与红蓝 Diff PDF（自动存入系统缓存，不污染论文目录；随时可点 PDF 工具栏下载图标导出到任意位置）。
6. 在顶部对比栏点击 **轮次敲定** 敲定本小轮里程碑或合入主分支开启下一大轮，或点击 **线上同步** 粘贴任意 Overleaf / 自建 Overleaf CE 项目链接开启先拉后推安全同步。

---

## 常用快捷键

| 按键 | 功能 |
| :--- | :--- |
| `J` / `K` | 跳到下一处 / 上一处改动 |
| `A` | 保留当前改动并自动跳往下一处未处理 |
| `R` | 撤回当前改动到基线版本 |
| `E` | 行内直接编辑修订稿（自动切换双栏） |
| `C` | 打开 AI 精修意见框（支持 `@Bot` 协作） |
| `⌘↵` / `Ctrl+↵` | 发送精修或全局指令 |
| `P` | 在右侧 PDF 中定位当前改动 |
| `G` | 唤出 / 收起 AI 整篇指令栏 |
| `Esc` | 关闭当前输入框、弹窗或弹层 |

---

## 三层渐进式修改理由与 `REVISION_CHANGELOG.md`

每张文字 diff 卡片与图片变更卡片都支持可折叠展开的修改理由条，由三层数据自动融合提供：

1. **可选 Markdown 修改日志（按分支绑定或仓库内自动识别）**：自动识别仓库内的 `REVISION_CHANGELOG.md`、`CHANGELOG_REVISION.md` 或 `.latex-revise/changelog.md`；也可在对比栏点击 **「修改日志」** 为当前分支绑定任意外部 `.md` 文件或包含多轮日志的文件夹（自动按时间线合并完整追踪表与增量变更表，同时挂载到文字改动与图片变更卡片，并智能消解已闭环的「待拍板」提醒）。
2. **审阅台 AI 精修理由留存**：在审阅台内采纳的 AI 修改提案会自动把修改指令与理由留存在该卡片的展开历史中。
3. **Git 提交记录自动兜底**：未被修改日志覆盖、或在最新日志快照之后产生的新提交，会自动提取对应 `base..HEAD` 的 Git commit 说明作为兜底，零配置开箱即用。

最小可用的 `REVISION_CHANGELOG.md` 示例（兼容中英文 3~6 列 Markdown 表格及多轮增量表）：

```markdown
| ID | Location | Summary / Rationale |
| :--- | :--- | :--- |
| `C01` | `main.tex:L42-48` | 澄清径向标度因子以回应审稿人 1 |
| `C02` | `figures/fig2.pdf` | 替换图 2 为带广角插图的新版 PDF |
```

---

## 插件设置

在 **Orca Settings → Plugins → LaTeX Revise Studio** 中配置（大部分也可直接在侧边栏切换）：

| 设置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `language` | `auto` | `auto`（跟随 Orca 语言）、`en` 或 `zh-CN` |
| `runnerMode` | `auto` | `auto`（自动探测 Orca Bot → Claude → Codex → 纯审阅）、`orca-bot`、`claude`、`codex` 或 `none` |
| `botNameOrId` | `""` | 可选默认 Orca Bot 名称或 UUID（留空自动选择或在侧边栏直接下拉选） |
| `maxConcurrency` | `3` | 后台并行精修任务上限（`1–6`） |
| `botWaitTimeoutMinutes` | `60` | 等待 Orca Bot 产出结果的超时上限（分钟）；设为 `0` 表示**不设限制**，一直等到完成或手动取消 |
| `latexEngine` | `auto` | `auto`（中文字体自动用 `xelatex`，LuaTeX 用 `lualatex`，其余用 `pdflatex`）或手动指定 |

---

## 本地开发与测试

```bash
# 校验清单与权限声明
orca plugin validate .

# 检查侧边栏面板场景与宽屏编辑器资源加载
orca plugin check .

# 运行完整单元测试（13 个测试文件，67 项测试）
LATEX_REVISE_STUDIO_SKIP_CLI_OPEN=1 orca plugin test .

# 以开发模式挂载到本机 Orca
orca plugin dev load .
```

---

## 第三方开源声明

本插件内置离线前端资源，隔离编辑器运行期零外部网络依赖：

- [KaTeX](https://katex.org/) — MIT License
- [PDF.js](https://mozilla.github.io/pdf.js/) — Apache-2.0 License
- [Lucide Icons](https://lucide.dev/) — ISC License

---

## 开源协议

[MIT](./LICENSE) © 2026 Chocologism
