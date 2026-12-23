const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('tidyai', {
  platform: process.platform,
  ping: () => call('app:ping'),
  netStatus: () => call('net:status'),
  privacyStatus: () => call('privacy:status'),
  privacyAck: () => call('privacy:ack'),
  aiStatus: () => call('ai:status'),
  aiPresets: () => call('ai:presets'),
  aiSave: (cfg) => call('ai:save', cfg),
  aiTest: () => call('ai:test'),
  dirList: () => call('dir:list'),
  dirAdd: () => call('dir:add'),
  dirToggle: (id, enabled) => call('dir:toggle', id, enabled),
  dirRemove: (id) => call('dir:remove', id),
  dirRead: (dirPath) => call('dir:read', dirPath),
  imageOpen: (rootDir, fileName) => call('image:open', rootDir, fileName),
  fileOpen: (rootDir, fileName) => call('file:open', rootDir, fileName),
  taskPlan: (instruction, rootDir, options) => call('task:plan', instruction, rootDir, options),
  taskCreate: (instruction, plan, selections) => call('task:create', instruction, plan, selections),
  taskList: () => call('task:list'),
  taskExecute: (id, options) => call('task:execute', id, options),
  taskRollback: (id) => call('task:rollback', id),
  logList: (taskId) => call('log:list', taskId),
  pendingCount: (rootDir) => call('pending:count', rootDir),
  pendingClear: (rootDir) => call('pending:clear', rootDir),
  // 订阅执行进度：打开文件夹事件 + 每一步完成事件（只读，不暴露发送能力）
  onTaskProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('task:progress', listener);
    return () => ipcRenderer.removeListener('task:progress', listener);
  }
});
