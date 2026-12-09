-- TidyAI 数据库结构（SQLite）
-- 文档要求：本地数据库不少于 3 张表；所有数据本地持久化，关掉再开仍然存在。

PRAGMA foreign_keys = ON;

-- 1. 监控目录表：用户授权的白名单文件夹，Agent 只能在这些路径内读写
CREATE TABLE IF NOT EXISTS watch_directories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT    NOT NULL UNIQUE,
  alias       TEXT    NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 2. 任务表：原始指令 + AI 计划 + 状态机
-- 状态映射需求中的四态：pending=待确认，running=执行中，completed=已完成，rolled_back=已回滚
-- 额外保留 confirmed（已批准待执行）与 failed（执行失败），便于日志追踪
CREATE TABLE IF NOT EXISTS agent_tasks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_instruction TEXT    NOT NULL,
  plan_json        TEXT,
  -- 智能重命名：AI 读取内容后给出的原名与建议名（多个文件以 JSON 数组存放）
  original_name    TEXT,
  suggested_name   TEXT,
  status           TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'confirmed', 'running', 'completed', 'failed', 'rolled_back')),
  error_message    TEXT,
  created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 3. 操作日志表：每一次物理操作的完整细节，撤销功能的数据来源
-- src_path / dst_path 与 old_path / new_path 并存：前者是历史列名，后者语义更直观，
-- 两者都写入相同的值，保证撤销逻辑与新作业要求（严格记录原路径/新路径）同时满足。
-- old_name / new_name 记录重命名前后的文件名。
-- rolled_back = 1 表示该步已回滚，避免重复撤销。
CREATE TABLE IF NOT EXISTS action_logs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        INTEGER NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  step_index     INTEGER NOT NULL,
  action         TEXT    NOT NULL CHECK (action IN ('create_dir', 'move', 'rename', 'delete')),
  src_path       TEXT,
  dst_path       TEXT,
  old_path       TEXT,
  new_path       TEXT,
  old_name       TEXT,
  new_name       TEXT,
  status         TEXT    NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'success', 'failed', 'rolled_back')),
  error_message  TEXT,
  executed_at    TEXT,
  rolled_back_at TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_action_logs_task ON action_logs(task_id, step_index);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status);
CREATE INDEX IF NOT EXISTS idx_watch_directories_enabled ON watch_directories(enabled);
