const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

let db = null;

// 幂等迁移：旧版本数据库用 CREATE TABLE IF NOT EXISTS 打开时不会自动加列，
// 这里检测缺失列并补齐，保证已存在的 tidyai.db 升级后字段齐全。
function migrate(instance) {
  const addColumn = (table, column, definition) => {
    const cols = instance.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  addColumn('agent_tasks', 'original_name', 'TEXT');
  addColumn('agent_tasks', 'suggested_name', 'TEXT');
  addColumn('action_logs', 'old_path', 'TEXT');
  addColumn('action_logs', 'new_path', 'TEXT');
}

function openDb(file) {
  const instance = new DatabaseSync(file);
  instance.exec('PRAGMA foreign_keys = ON');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  instance.exec(schema);
  migrate(instance);
  return instance;
}

// userDataDir 由 Electron 传入；无头测试时传入临时目录，逻辑完全一致
function initDb(userDataDir) {
  const dir = userDataDir || path.join(process.cwd(), '.data');
  fs.mkdirSync(dir, { recursive: true });
  db = openDb(path.join(dir, 'tidyai.db'));
  return db;
}

function useDb(instance) {
  db = instance;
}

function getDb() {
  if (!db) initDb();
  return db;
}

module.exports = { initDb, useDb, getDb, openDb };
