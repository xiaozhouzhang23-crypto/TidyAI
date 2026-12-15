# TidyAI 智能整理师

一个以 **AI 语义理解为核心**、文件操作全程在本地完成的桌面整理应用。用自然语言描述整理需求，大模型读懂你的意图和文件内容、生成可预览可勾选的整理方案，你确认后才真正动手——文件操作与撤销全部在授权的本地文件夹内完成，文档内容不上传（仅把短摘要发给你在设置页配置的 AI 服务用于理解）。

> 课程《数智编程技术基础及应用》个人标志性成果

## 核心特性

- **AI 语义整理（核心）**：配置 AI 服务后，大模型读懂 docx/pptx/pdf 的真实内容，理解意图、判断课程与类型、给出贴切命名；支持 DeepSeek / 通义 / 智谱 / OpenAI 等 OpenAI 兼容服务，Key 仅存本机。未配置时降级为离线基础整理并明确提示。
- **本地图片识别**：内置 MobileNet 按画面把图片归入 风景/动物/食物/其他图片，全程离线、图片不上传，附缩略图人工核对。
- **Human-in-the-loop**：所有操作先生成方案清单，支持全部批准 / 部分勾选 / 拒绝；删除需二次输入确认。
- **安全沙箱**：仅能访问你显式授权的文件夹；主进程对每条路径做 `realpath` 校验，阻断 `../` 越权与符号链接逃逸。
- **完整可回滚**：每一步记录 `old_path` / `new_path`，一键撤销任意一次整理，文件回到原位。
- **课件去重不硬删**：按课程内容识别课程、SHA-256 判重、版本打分只保留最新版；旧版移入「待清理」文件夹，绝不直接删除。
- **智能命名多选项**：推荐 / 简洁 / 按学期 / 自定义四种命名候选，文件名与文件夹名都能在方案里选；批量默认采用推荐名，支持逐项微调。
- **慢动作执行 + 日志流**：确认后打开目标文件夹，每步 800ms 逐条执行并实时显示日志，过程清晰可见。
- **隐私优先**：无注册登录；首次启动弹出隐私授权声明；SQLite 数据库与配置全部存放在本机 `userData` 目录。

## 技术栈

| 层次 | 技术 |
| --- | --- |
| 桌面壳 | Electron 37（Node 22 内置 `node:sqlite`，零外部数据库依赖） |
| 数据库 | SQLite 三表：`watch_directories` / `agent_tasks` / `action_logs` |
| 安全 | `contextIsolation` + `sandbox` + preload IPC 白名单，渲染进程无 `fs` 权限 |
| AI 语义 | OpenAI 兼容大模型（语义决策层），见 `electron/ai-decision.cjs` / `ai-plan.cjs` |
| AI 视觉 | TensorFlow.js + MobileNet（本地离线，图片识别） |
| 文档解析 | yauzl（docx/pptx/xlsx）+ pdf-parse（pdf），见 `electron/doc-text.cjs` |
| 安全 | 模型只输出语义决策，路径由本地重建并 realpath 校验，绝不生成 delete |
| 打包 | electron-builder → macOS dmg / Windows nsis |

## 文档

- `docs/作品说明文档.md`：作业要求的十个板块、八项设计内容、完成度对照表。
- `docs/AI使用说明.md`：AI 生成内容、提示词策略、本人判断与修改。

## 目录结构

```
TidyAI/
├── db/schema.sql            # SQLite 三表结构
├── electron/
│   ├── main.cjs             # 主进程：窗口、IPC、执行调度
│   ├── preload.cjs          # 安全 IPC 白名单桥接
│   ├── db.cjs               # 数据库读写与幂等迁移
│   ├── security.cjs         # 沙箱路径校验（realpath / 防逃逸）
│   ├── executor.cjs         # 执行引擎与逆序回滚
│   ├── rules.cjs            # 意图解析与计划生成
│   ├── ai-gateway.cjs       # 在线模型接入与断网降级
│   ├── archive.cjs          # 课程归档 / SHA-256 去重 / 版本判定
│   ├── folder-namer.cjs     # 读内容自动命名文件夹
│   └── naming-select.cjs    # 命名候选应用与自定义名校验
├── demo/app-preview.html    # 单文件界面原型（软件交互演示）
├── src/                     # React 前端源码
├── test/                    # 无头测试（7 套）
└── package.json
```

## 本地运行

```bash
npm install
npm run dev            # 启动开发模式
npm run test:core      # 运行核心测试
npm run dist:mac       # 打包 macOS dmg
```

> 需要 Node.js 22+（使用内置 `node:sqlite`）。打包产物在 `release/`。

## 三轮迭代

本仓库的提交历史对应三次迭代开发，每条提交说明中附有该轮的代码变更解释：

1. **V1** 项目骨架、SQLite 三表与本地文件整理核心
2. **V2** 规则引擎 / AI 网关、安全沙箱与执行回滚
3. **V3** 课程归档、自动命名、命名交互与界面打包

## 许可

MIT
