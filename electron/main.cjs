const { app, BrowserWindow, ipcMain, dialog, shell, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { isOnline } = require('./net-status.cjs');
const { initDb, getDb } = require('./db.cjs');
const security = require('./security.cjs');
const { executePlanAsync, rollbackTask } = require('./executor.cjs');
const { planWithFallback } = require('./ai-gateway.cjs');
const { wantsRename } = require('./rules.cjs');
const { applyNameSelections } = require('./naming-select.cjs');
const { countPending, clearPending } = require('./pending.cjs');
const aiConfig = require('./ai-config.cjs');

const isDev = !app.isPackaged;
const DEV_URL = 'http://localhost:5173';
// 渲染层统一使用打磨好的单文件界面（demo/app-preview.html）。
// 该文件自带双模式：浏览器预览走演示数据，Electron 内检测到 window.tidyai 自动接真实 IPC。
// 开发态从源码目录读取，打包态从 asar 内的 app 目录读取。
function rendererHtml() {
  // __dirname 在开发态是项目 electron/，打包态是 app.asar/electron/，
  // 两种情况下 '../demo/app-preview.html' 都能正确定位（asar 内路径同样可被 loadFile 读取）。
  return path.join(__dirname, '..', 'demo', 'app-preview.html');
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    title: 'TidyAI 智能整理师',
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.loadFile(rendererHtml());

  // 录制专用：仅在显式设置 TIDYAI_RECORD_MODE 时生效，正常启动完全不受影响。
  // 'fullscreen' → 原生全屏；'large' → 整屏无边框大窗口（ Finder 浮层在 macOS 上更稳）。
  try {
    const mode = process.env.TIDYAI_RECORD_MODE;
    if (mode === 'fullscreen') {
      win.setFullScreen(true);
    } else if (mode === 'large') {
      const disp = screen.getPrimaryDisplay();
      const wa = disp.workArea; // 扣除菜单栏和 Dock
      win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
    }
  } catch (e) {}

  if (isDev && process.env.TIDYAI_DEVTOOLS === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }
}

app.whenReady().then(() => {
  // AI 配置、隐私标记等轻量 JSON 与数据库同放 userData，避免打包后
  // process.cwd() 指向不可写目录导致配置保存失败（保存按钮看似无反应）。
  process.env.TIDYAI_USERDATA = app.getPath('userData');
  initDb(app.getPath('userData'));
  // 用已授权的目录初始化安全白名单
  const roots = getDb().prepare('SELECT path FROM watch_directories WHERE enabled = 1').all().map((r) => r.path);
  security.setAllowedRoots(roots);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

function refreshRoots() {
  const roots = getDb().prepare('SELECT path FROM watch_directories WHERE enabled = 1').all().map((r) => r.path);
  security.setAllowedRoots(roots);
}

// ---------- 隐私声明确认状态 ----------
// 纯本地单机应用，无任何账号/登录体系；首次启动是否展示隐私引导，
// 由本地 JSON 标记决定（不新增数据库表，保持作业要求的三张表结构）。
const privacyFile = path.join(app.getPath('userData'), 'privacy.json');
function readPrivacy() {
  try { return JSON.parse(fs.readFileSync(privacyFile, 'utf8')); }
  catch { return { acknowledged: false }; }
}
function writePrivacy(acknowledged) {
  fs.writeFileSync(privacyFile, JSON.stringify({ acknowledged, at: new Date().toISOString() }));
}
ipcMain.handle('privacy:status', () => readPrivacy());
ipcMain.handle('privacy:ack', () => { writePrivacy(true); return true; });

// ---------- AI 服务配置（OpenAI 兼容，Key 仅存本机）----------
ipcMain.handle('ai:status', () => aiConfig.getStatus());
ipcMain.handle('ai:presets', () => aiConfig.PRESETS);
ipcMain.handle('ai:save', (_e, cfg) => aiConfig.writeConfig(cfg || {}));
// 连通性自检：用配置的参数发一个最小请求，不写入任何业务数据
ipcMain.handle('ai:test', async () => {
  const status = aiConfig.getStatus();
  if (!status.ready) return { ok: false, error: '请先填写服务地址、模型与 API Key 并启用' };
  const call = aiConfig.resolveForCall();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(call.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${call.apiKey}` },
      body: JSON.stringify({
        model: call.model,
        messages: [{ role: 'user', content: '只回复 OK 两个字母' }],
        max_tokens: 16
      }),
      signal: controller.signal
    });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || '';
    return { ok: true, model: call.model, reply: String(text).trim().slice(0, 60) };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? '请求超时' : err.message };
  } finally {
    clearTimeout(timer);
  }
});

// ---------- 目录授权 ----------
ipcMain.handle('dir:list', () => getDb().prepare('SELECT * FROM watch_directories ORDER BY id DESC').all());

// 必须先确认隐私声明，才允许唤起系统文件夹选择框
ipcMain.handle('dir:add', async () => {
  if (!readPrivacy().acknowledged) {
    return { error: '请先阅读并确认隐私与安全声明' };
  }
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return { canceled: true };
  writePrivacy(true);
  const dir = result.filePaths[0];
  getDb().prepare('INSERT OR IGNORE INTO watch_directories (path, alias) VALUES (?, ?)').run(dir, path.basename(dir));
  refreshRoots();
  return getDb().prepare('SELECT * FROM watch_directories WHERE path = ?').get(dir);
});

ipcMain.handle('dir:toggle', (_e, id, enabled) => {
  getDb().prepare('UPDATE watch_directories SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  refreshRoots();
  return true;
});

ipcMain.handle('dir:remove', (_e, id) => {
  getDb().prepare('DELETE FROM watch_directories WHERE id = ?').run(id);
  refreshRoots();
  return true;
});

// ---------- 目录读取（只列授权目录内的文件） ----------
ipcMain.handle('dir:read', (_e, dirPath) => {
  const safe = security.assertSafe(dirPath, { allowRootItself: true });
  const entries = fs.readdirSync(safe, { withFileTypes: true });
  return entries.map((e) => ({
    name: e.name,
    isDir: e.isDirectory(),
    size: e.isFile() ? fs.statSync(path.join(safe, e.name)).size : 0
  }));
});

// ---------- 打开沙箱内的文件：图片大图 / 归档文件查看共用 ----------
// 只接受「已授权根目录 + 文件名」，两次沙箱校验，前端无需知道绝对路径之外的信息。
async function openSandboxFile(rootDir, fileName) {
  try {
    const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
    // 只允许纯文件名，杜绝 ../ 之类穿越；path.basename 后再拼接
    const name = path.basename(String(fileName || ''));
    if (!name || name === '.' || name === '..') return { ok: false, error: '文件名无效' };
    let target = security.assertSafe(path.join(safeRoot, name));
    // 整理执行后旧版可能已移入「待清理」，从那里也能打开核对
    if (!fs.existsSync(target)) {
      try {
        const pending = security.assertSafe(path.join(safeRoot, '待清理', name));
        if (fs.existsSync(pending)) target = pending;
      } catch (_) { /* 待清理目录不存在时保持原路径 */ }
    }
    if (!fs.existsSync(target)) return { ok: false, error: '文件已不在原位置' };
    const openResult = await shell.openPath(target);
    return { ok: !openResult, error: openResult || null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
ipcMain.handle('image:open', async (_e, rootDir, fileName) => openSandboxFile(rootDir, fileName));
ipcMain.handle('file:open', async (_e, rootDir, fileName) => openSandboxFile(rootDir, fileName));

// ---------- 任务 ----------
// 意图理解：在线失败自动降级到离线规则，UI 通过 notice 显示断网提示
ipcMain.handle('task:plan', async (event, instruction, rootDir, options) => {
  const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
  // 图片识别逐张推送进度：让界面显示"正在识别第 X/Y 张"，避免误以为卡死。
  const onProgress = (done, total, fileName) => {
    try {
      event.sender.send('task:progress', {
        phase: 'plan-progress', done, total,
        fileName: fileName ? path.basename(String(fileName)) : ''
      });
    } catch {}
  };
  return planWithFallback(instruction, safeRoot, { ...(options || {}), onProgress });
});

ipcMain.handle('task:create', (_e, instruction, plan, selections) => {
  // 用户在方案里为命名步骤挑选的候选名，先解析并同步整条计划的路径，再落库。
  const resolved = applyNameSelections(plan ?? [], selections ?? {});
  const finalPlan = resolved.plan;
  // 智能重命名：把计划里的重命名建议提取出来，落到 agent_tasks 专列，
  // 供「整理记录」展示 AI 的原名→建议名，体现语义理解能力。
  const renames = finalPlan.filter((s) => s.action === 'rename');
  const originals = renames.map((s) => path.basename(s.src ?? ''));
  const suggestions = renames.map((s) => path.basename(s.dst ?? ''));
  // 改名授权以用户指令为准：未显式要求改名时，原样/建议名字段不落库，
  // 执行层会据此拦截任何 rename 步骤，杜绝「自作主张改文件名」。
  const renameAuthorized = wantsRename(instruction);
  // 缩略图只是方案卡片里给肉眼确认用的展示数据，不落库（避免 plan_json 膨胀数百 KB）。
  // 执行与回滚只用 action/src/dst，剥离 thumb 不影响任何文件操作。
  const planForDb = finalPlan.map((s) => { const { thumb, ...rest } = s; return rest; });
  const info = getDb().prepare(
    `INSERT INTO agent_tasks (user_instruction, plan_json, original_name, suggested_name, status)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    instruction,
    JSON.stringify(planForDb),
    renameAuthorized && originals.length ? JSON.stringify(originals) : null,
    renameAuthorized && suggestions.length ? JSON.stringify(suggestions) : null,
    'pending'
  );
  return { ...getDb().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(info.lastInsertRowid), appliedNames: resolved.applied };
});

ipcMain.handle('task:list', () => getDb().prepare('SELECT * FROM agent_tasks ORDER BY id DESC').all());

// 从计划推断本次操作所在的授权根目录，用于打开资源管理器
function rootDirOfPlan(plan) {
  const roots = getDb().prepare('SELECT path FROM watch_directories WHERE enabled = 1').all().map((r) => r.path);
  for (const step of plan) {
    const candidate = step.src || step.path || step.dst;
    if (!candidate) continue;
    const hit = roots.find((r) => candidate === r || candidate.startsWith(r + path.sep));
    if (hit) return hit;
  }
  return roots[0] || null;
}

ipcMain.handle('task:execute', async (event, taskId, options = {}) => {
  const task = getDb().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(taskId);
  if (!task) throw new Error('任务不存在');
  let plan = JSON.parse(task.plan_json || '[]');

  // 部分勾选执行：只保留被选中的步骤索引。
  // 必须在剔除 rename 之前过滤，否则索引错位会误删用户勾选的步骤。
  if (Array.isArray(options.stepIndices)) {
    const picked = new Set(options.stepIndices);
    plan = plan.filter((_, i) => picked.has(i));
  }

  // 最后一道闸门：用户未显式授权改文件名时，任何 rename 步骤都不执行。
  // 即使规则或模型误产出 rename，也在这里被拦掉，保证不自作主张。
  if (!wantsRename(task.user_instruction || '')) {
    const stripped = plan.filter((s) => s.action !== 'rename');
    if (stripped.length !== plan.length) {
      plan = stripped;
      event.sender.send('task:progress', {
        taskId, phase: 'rename-suppressed',
        notice: '你未要求修改文件名，已保留所有文件原名'
      });
    }
  }

  // 高危删除：必须携带确认令牌才能执行，防止误删与模型幻觉
  if (plan.some((s) => s.action === 'delete') && options.deleteConfirmed !== true) {
    return { blocked: true, reason: '方案包含删除操作，需用户二次确认后才可执行' };
  }

  // 确认执行后第一步：打开目标文件夹的本地资源管理器，方便用户对照观察文件变化
  const folder = rootDirOfPlan(plan);
  if (folder && fs.existsSync(folder)) {
    const openResult = await shell.openPath(folder); // 空字符串表示成功；非空为错误说明
    event.sender.send('task:progress', { taskId, phase: 'folder-opened', folder, ok: !openResult });
  }

  getDb().prepare(`UPDATE agent_tasks SET status = 'running', updated_at = datetime('now') WHERE id = ?`).run(taskId);
  const results = await executePlanAsync(taskId, plan, {
    stepDelayMs: options.stepDelayMs ?? 800,
    onStep: (result, index, total) => {
      event.sender.send('task:progress', { taskId, phase: 'step', result, index, total });
    }
  });
  const hasFail = results.some((r) => !r.ok);
  getDb().prepare(`UPDATE agent_tasks SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(
    hasFail ? 'failed' : 'completed', taskId
  );
  return results;
});

ipcMain.handle('task:rollback', (_e, taskId) => {
  const results = rollbackTask(taskId);
  getDb().prepare(`UPDATE agent_tasks SET status = 'rolled_back', updated_at = datetime('now') WHERE id = ?`).run(taskId);
  return results;
});

ipcMain.handle('log:list', (_e, taskId) => {
  if (taskId) return getDb().prepare('SELECT * FROM action_logs WHERE task_id = ? ORDER BY step_index').all(taskId);
  return getDb().prepare('SELECT * FROM action_logs ORDER BY id DESC').all();
});

// ---------- 「待清理」文件夹：统计与永久清空 ----------
// 只统计/删除指定授权根目录下「待清理」文件夹里的文件，不碰其它任何文件。
ipcMain.handle('pending:count', (_e, rootDir) => {
  try {
    security.assertSafe(rootDir, { allowRootItself: true });
    return { count: countPending(rootDir) };
  } catch (e) {
    return { count: 0, error: e.message };
  }
});

ipcMain.handle('pending:clear', (_e, rootDir) => {
  try {
    // 二次确认由 UI 负责；这里再做一次沙箱守卫，确保 rootDir 在授权范围内
    security.assertSafe(rootDir, { allowRootItself: true });
    return { ok: true, ...clearPending(rootDir) };
  } catch (e) {
    return { ok: false, removed: 0, names: [], error: e.message };
  }
});

ipcMain.handle('app:ping', () => ({ ok: true, time: Date.now() }));

ipcMain.handle('net:status', () => ({ online: isOnline() }));
