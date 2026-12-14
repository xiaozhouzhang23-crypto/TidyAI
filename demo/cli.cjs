// 桌面演示窗口与核心代码之间的薄桥接层。
// 所有业务逻辑都调用 electron/ 下的真实模块，这里只负责参数整理与 JSON 输出。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '.data', 'demo');
const SANDBOX = path.join(ROOT, '下载');
const DB_FILE = path.join(ROOT, 'tidyai.db');

const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');
const { planWithFallback } = require('../electron/ai-gateway.cjs');

const SAMPLE_FILES = {
  '课程论文.docx': '数据结构 课程论文 期末 成绩评定',
  '复习提纲.pdf': '数据结构 期末 复习提纲 重点',
  'IMG_2026.jpg': '照片 图片 原始数据',
  '会议纪要.txt': '项目 周报 会议 纪要',
  '报销发票.png': '发票 报销 凭据'
};

function setup() {
  fs.mkdirSync(SANDBOX, { recursive: true });
  const db = openDb(DB_FILE);
  useDb(db);
  db.prepare('INSERT OR IGNORE INTO watch_directories (path, alias) VALUES (?, ?)').run(SANDBOX, '下载');
  security.setAllowedRoots([SANDBOX]);
  return db;
}

function seed() {
  fs.mkdirSync(SANDBOX, { recursive: true });
  for (const [name, content] of Object.entries(SAMPLE_FILES)) {
    if (!fs.existsSync(path.join(SANDBOX, name))) fs.writeFileSync(path.join(SANDBOX, name), content);
  }
}

function listTree(dir, prefix = '', depth = 0) {
  if (depth > 3) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push({ path: full, name: prefix + '📁 ' + e.name, dir: true, size: 0 });
      out.push(...listTree(full, prefix + '  ', depth + 1));
    } else {
      out.push({ path: full, name: prefix + e.name, dir: false, size: fs.statSync(full).size });
    }
  }
  return out;
}

function logsOf(db, taskId) {
  return db.prepare(`
    SELECT step_index, action, status, old_name, new_name, src_path, dst_path, error_message
    FROM action_logs WHERE task_id = ? ORDER BY step_index
  `).all(taskId);
}

function createTask(db, instruction, plan) {
  const info = db.prepare(
    'INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?, ?, ?)'
  ).run(instruction, JSON.stringify(plan), 'pending');
  return Number(info.lastInsertRowid);
}

async function dispatch(cmd, input) {
  const db = setup();

  switch (cmd) {
    case 'init':
      seed();
      return { sandbox: SANDBOX, files: listTree(SANDBOX) };

    case 'reset': {
      fs.rmSync(SANDBOX, { recursive: true, force: true });
      if (fs.existsSync(DB_FILE)) fs.rmSync(DB_FILE);
      setup();
      seed();
      return { sandbox: SANDBOX, files: listTree(SANDBOX), message: '演示沙箱已重置' };
    }

    case 'plan': {
      seed();
      const instruction = input.instruction || '';
      const result = await planWithFallback(instruction, SANDBOX, {
        forceNetworkError: !!input.forceNetworkError
      });
      const taskId = createTask(db, instruction, result.plan);
      return { taskId, ...result, files: listTree(SANDBOX) };
    }

    case 'execute': {
      const task = db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(input.taskId);
      if (!task) throw new Error('任务不存在');
      db.prepare("UPDATE agent_tasks SET status='running', updated_at=datetime('now') WHERE id=?").run(task.id);
      const plan = JSON.parse(task.plan_json || '[]');
      let locked = false;
      const results = executePlan(task.id, plan, input.simulateLocked ? {
        beforeStep: (step) => {
          if (!locked && (step.action === 'move' || step.action === 'rename')) {
            locked = true;
            throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
          }
        }
      } : {});
      const hasFail = results.some((r) => !r.ok);
      db.prepare("UPDATE agent_tasks SET status=?, updated_at=datetime('now') WHERE id=?").run(
        hasFail ? 'failed' : 'completed', task.id
      );
      return { results, logs: logsOf(db, task.id), files: listTree(SANDBOX), status: hasFail ? 'failed' : 'completed' };
    }

    case 'rollback': {
      const results = rollbackTask(input.taskId);
      db.prepare("UPDATE agent_tasks SET status='rolled_back', updated_at=datetime('now') WHERE id=?").run(input.taskId);
      return { results, logs: logsOf(db, input.taskId), files: listTree(SANDBOX) };
    }

    case 'list':
      return { files: listTree(SANDBOX) };

    case 'maintenance': {
      // 演示用：真实模拟 EPERM（把文件设为只读目录项在部分系统仍可 rename，
      // 因此这里用测试钩子触发，与 test 中的方式一致）
      seed();
      const instruction = input.instruction || "把 Word 文档放进'学习资料'文件夹";
      const result = await planWithFallback(instruction, SANDBOX, {});
      const taskId = createTask(db, instruction, result.plan);
      db.prepare("UPDATE agent_tasks SET status='running', updated_at=datetime('now') WHERE id=?").run(taskId);
      let locked = false;
      const results = executePlan(taskId, result.plan, {
        beforeStep: (step) => {
          if (!locked && step.action === 'move') {
            locked = true;
            throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
          }
        }
      });
      db.prepare("UPDATE agent_tasks SET status='failed', updated_at=datetime('now') WHERE id=?").run(taskId);
      return { taskId, results, logs: logsOf(db, taskId), files: listTree(SANDBOX), notice: null };
    }

    default:
      throw new Error('未知命令：' + cmd);
  }
}

let raw = '';
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', async () => {
  try {
    const input = raw ? JSON.parse(raw) : {};
    const output = await dispatch(process.argv[2], input);
    process.stdout.write(JSON.stringify(output));
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: err.message }));
    process.exitCode = 1;
  }
});
