const fs = require('node:fs');
const path = require('node:path');
const { getDb } = require('./db.cjs');
const { assertSafe } = require('./security.cjs');

// ---------------------------------------------------------------
// 操作系统异常 → 用户能看懂的中文提示
// EPERM/EACCES/EBUSY 在 Windows 与 macOS 上都可能因 WPS/Word 占用文件而触发
// ---------------------------------------------------------------
const ACTION_LABEL = {
  create_dir: '建文件夹', move: '移动', rename: '重命名', delete: '删除'
};

const FRIENDLY_BY_CODE = {
  EPERM: '文件被占用或权限不足（可能正被 WPS/Word 打开），已跳过',
  EACCES: '权限不足，已跳过',
  EBUSY: '文件正被其他程序占用，已跳过',
  ENOENT: '源文件不存在或已被移走，已跳过',
  EEXIST: '目标位置已有同名文件，已跳过',
  ENOTEMPTY: '目标目录非空，已跳过',
  ENOSPC: '磁盘空间不足，已跳过'
};

// 需要红色高亮的异常类型
const HIGHLIGHT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function describeError(err, action) {
  const code = err.code || '';
  const label = ACTION_LABEL[action] || action;
  const reason = FRIENDLY_BY_CODE[code] || err.message || '未知错误';
  return {
    code,
    highlight: HIGHLIGHT_CODES.has(code),
    message: `❌ ${label}失败：${reason}`
  };
}

function logAction(taskId, stepIndex, action, detail, status, errorMessage, executedAt) {
  // 原路径/新路径同时写入 src_path/dst_path 与 old_path/new_path：
  // 前者兼容历史代码，后者直接对应作业要求的字段名，撤销逻辑以两者为准。
  const src = detail.src ?? null;
  const dst = detail.dst ?? null;
  getDb().prepare(`
    INSERT INTO action_logs
      (task_id, step_index, action, src_path, dst_path, old_path, new_path, old_name, new_name, status, error_message, executed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    taskId, stepIndex, action,
    src, dst, src, dst, detail.oldName ?? null, detail.newName ?? null,
    status, errorMessage ?? null, executedAt
  );
}

function executeStep(step) {
  switch (step.action) {
    // 归档方案里的「保留最新版」是展示结论：文件留在原位，不产生实际文件操作
    case 'keep':
      return { src: step.src, kept: true };
    case 'create_dir': {
      const target = assertSafe(step.path, { allowRootItself: false });
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      return { src: target };
    }
    case 'move': {
      const src = assertSafe(step.src);
      // 目标文件夹可能尚不存在（如用户在方案里手动把图片改到别的分类）。
      // assertSafe 已能校验待创建路径（用最深已存在祖先的 realpath 拼接），
      // 校验通过后建好父目录再移动，兼顾安全与"移到新分类"的场景。
      const dst = assertSafe(step.dst, { allowRootItself: false });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return { src, dst };
    }
    case 'rename': {
      const src = assertSafe(step.src);
      const dst = assertSafe(step.dst, { allowRootItself: false });
      fs.renameSync(src, dst);
      return { src, dst, oldName: path.basename(src), newName: path.basename(dst) };
    }
    case 'delete': {
      const target = assertSafe(step.path);
      fs.rmSync(target, { recursive: true, force: false });
      return { src: target };
    }
    default:
      throw new Error(`未知操作：${step.action}`);
  }
}

// 执行单步并落库：同步与异步版本共用，保证行为一致
function executeOne(taskId, index, step, now, beforeStep) {
  // 「保留最新版」是方案里的展示结论，文件本就在原位：不落执行日志、不参与撤销
  if (step.action === 'keep') {
    return { step: index, action: 'keep', ok: true, detail: { kept: true } };
  }
  try {
    if (beforeStep) beforeStep(step, index);
    const detail = executeStep(step);
    logAction(taskId, index, step.action, detail, 'success', null, now);
    return { step: index, action: step.action, ok: true, detail };
  } catch (err) {
    const described = describeError(err, step.action);
    logAction(taskId, index, step.action, {}, 'failed', described.message, now);
    return {
      step: index, action: step.action, ok: false,
      error: described.message, code: described.code, highlight: described.highlight
    };
  }
}

// 执行整个计划：逐步落库，单步失败不中断后续步骤
// options.beforeStep 仅用于演示/测试注入异常，生产调用不传
function executePlan(taskId, plan, options = {}) {
  const now = new Date().toISOString();
  return plan.map((step, index) => executeOne(taskId, index, step, now, options.beforeStep));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 带视觉延迟的异步执行：每完成一步等待 stepDelayMs（默认 800ms），
 * 让用户能在资源管理器里看到文件逐个消失/移动，而不是瞬间完成。
 * options.onStep(result, index, total) 在每步完成后回调，用于向界面推送进度。
 */
async function executePlanAsync(taskId, plan, options = {}) {
  const delay = options.stepDelayMs ?? 800;
  const now = new Date().toISOString();
  const results = [];
  for (let index = 0; index < plan.length; index += 1) {
    const result = executeOne(taskId, index, plan[index], now, options.beforeStep);
    results.push(result);
    if (options.onStep) options.onStep(result, index, plan.length);
    // 最后一步之后不再等待，避免多余停顿
    if (delay > 0 && index < plan.length - 1) await sleep(delay);
  }
  return results;
}

// 撤销：只回滚成功且未回滚的步骤，逆序执行
function rollbackTask(taskId) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT * FROM action_logs
    WHERE task_id = ? AND status = 'success'
    ORDER BY step_index DESC
  `).all(taskId);
  const now = new Date().toISOString();
  const results = [];
  for (const row of rows) {
    let note = null;
    try {
      switch (row.action) {
        case 'create_dir':
          // 空目录删除失败（例如受保护目录的删除策略）不影响文件恢复这一核心目标，
          // 降级为提示而不是报错，避免撤销整体上看起来失败
          if (fs.existsSync(row.src_path)) {
            try {
              fs.rmdirSync(row.src_path);
            } catch {
              note = '空文件夹已保留（删除被环境策略拦截），文件本身已恢复';
            }
          }
          break;
        case 'move':
        case 'rename': {
          // 以作业要求记录的 old_path / new_path 为回滚依据；
          // 旧库若无这两列则回退到 src_path / dst_path。
          const from = row.new_path ?? row.dst_path;
          const to = row.old_path ?? row.src_path;
          if (from && to && fs.existsSync(from)) fs.renameSync(from, to);
          break;
        }
        case 'delete':
          results.push({ step: row.step_index, ok: false, error: '删除操作无法自动恢复' });
          continue;
      }
      db.prepare(`UPDATE action_logs SET status = 'rolled_back', rolled_back_at = ?, error_message = ? WHERE id = ?`)
        .run(now, note, row.id);
      results.push({ step: row.step_index, ok: true, note });
    } catch (err) {
      results.push({ step: row.step_index, ok: false, error: describeError(err, row.action).message });
    }
  }
  return results;
}

module.exports = { executePlan, executePlanAsync, rollbackTask, describeError };
