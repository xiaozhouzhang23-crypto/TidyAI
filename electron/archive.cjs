const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const docCache = require('./doc-cache.cjs');

// ---------------------------------------------------------------
// 课件归档模块：按课程分组 + SHA-256 内容去重 + 版本新旧判定。
// 核心安全约束：全程只生成 create_dir / move，绝不生成 delete。
// 旧版本「移到待清理文件夹」而不是删除，因此每一步都能被 action_logs 完整撤销。
// ---------------------------------------------------------------

const COURSES = [
  { name: '数智编程', re: /数智编程|数智技术基础/i },
  { name: '数据结构', re: /数据结构/i },
  { name: '高等数学', re: /高等数学|高数/i },
  { name: '线性代数', re: /线性代数|线代/i },
  { name: '操作系统', re: /操作系统/i },
  { name: '计算机网络', re: /计算机网络|计网/i },
  { name: '大学英语', re: /大学英语|英语/i },
  { name: '数据库系统', re: /数据库系统|数据库原理/i },
  { name: '编译原理', re: /编译原理/i },
  { name: '机器学习', re: /机器学习|machine learning/i },
  { name: '人工智能', re: /人工智能|artificial intelligence/i },
  { name: '社区药店药品进销存管理系统', re: /社区药店|药品进销存|进销存管理系统/i },
  // 常见公共课 / 专业课：覆盖高校课件的高频课程名
  { name: '毛泽东思想和中国特色社会主义理论体系概论', re: /毛泽东思想|中国特色社会主义|毛概|马原|马克思主义基本原理/ },
  { name: '概率论与数理统计', re: /概率论与数理统计|概率论|数理统计|概率统计/ },
  { name: '大学物理', re: /大学物理|普通物理/ },
  { name: '思想道德修养与法律基础', re: /思想道德修养|思修/ },
  { name: '中国近现代史纲要', re: /中国近现代史纲要|近代史纲要/ },
  { name: '自然语言处理', re: /自然语言处理|自然语言理解|NLP/i },
  { name: '智能语音技术', re: /智能语音|语音识别|语音技术/ },
  { name: '区块链', re: /区块链/ },
  { name: '云计算', re: /云计算/ },
  { name: '大数据技术', re: /大数据/ },
  { name: '新闻学概论', re: /新闻学|新闻概论|新闻传播/ }
];

const SEASON = { 春: 1, 夏: 2, 秋: 3, 冬: 4 };
const PENDING_DIR = '待清理';

// 通用词：这些词单独出现时只是章节/附件标记，不是课程名
const GENERIC_TOPICS = new Set([
  '引言', '绪论', '补充', '复习', '期末', '作业', '习题', '课件',
  '讲义', '答案', '总结', '提纲', '测试', '考试', '试卷', '笔记',
  '资料', '复习课', '复习提纲', '复习资料'
]);

// 词库没命中时，从文件名智能提取课程名：
// 剥掉学期/年份/章节序号/括号标记/「复习课、期末、正版」等后缀，取剩余中文主题。
// 这样任何没写进词库的课程（如「数字媒体技术」）也能自动建同名文件夹。
function extractCourseFromName(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  // 只对常见课件文档启用启发式，避免把手写的便签/简历/发票误判成课程
  if (!['.pdf', '.doc', '.docx', '.ppt', '.pptx'].includes(ext)) return null;
  let base = path.basename(String(fileName || ''), ext);
  base = base.replace(/[\[【(（][^\])】)]*[\]】)）]/g, ' ');       // 去括号标记
  // 必须有课件特征：学期前缀 / 章节序号 / 课件相关词，否则不猜课程名
  const hasSemester = /^\s*20\d{2}\s*[-–—年.]/.test(base);
  const hasChapter = /^\s*\d+(?:\.\d+)*\s*\S/.test(base);
  const hasCourseHint = /(课件|复习|期末|讲义|习题|试卷|提纲|答案|补充|绪论|引言|作业|笔记|大纲|教案|课程)/.test(base);
  if (!hasSemester && !hasChapter && !hasCourseHint) return null;
  base = base.replace(/^\s*20\d{2}\s*[-–—]\s*20\d{2}\s*[-–—]\s*\d?\s*/, ''); // 去 2025-2026-1
  base = base.replace(/^\s*20\d{2}\s*[年.\-–]\s*\d{0,2}\s*/, '');  // 去 2025-2 / 2023年
  base = base.replace(/^\s*\d+(?:\.\d+)*\s*[.、\s_\-]*/, '');      // 去 1 / 2.2 / 2.0 章节号
  base = base.replace(/^[_\-\s]+|[_\-\s]+$/g, '');
  base = base.replace(/^(补充|引言|绪论|复习|期末|习题|作业|课件|讲义|提纲|答案)\s*/, '');
  base = base.replace(/\s*(复习课|复习提纲|复习资料|期末试卷|期末|复习|课件|讲义|答案|习题|作业|笔记|正版|定稿|最终版)\s*$/g, '');
  base = base.replace(/[_\-\s]+[A-Za-z0-9]{1,4}$/, '');            // 去 _W / _DZR 等导出标记
  const parts = base.match(/[\u4e00-\u9fa5]{2,20}/g);
  if (!parts) return null;
  const topic = parts.sort((a, b) => b.length - a.length)[0];
  if (GENERIC_TOPICS.has(topic) || topic.length < 2) return null;
  return topic;
}

// 课程识别：词库（文件名+内容）优先，文件名智能提取兜底
function courseOf(fileName, content = '') {
  const text = `${fileName}\n${String(content || '').slice(0, 512)}`;
  for (const c of COURSES) if (c.re.test(text)) return c.name;
  return extractCourseFromName(fileName);
}

// 分块哈希，避免大文件一次性读入内存
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(64 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readSnippet(file, maxBytes = 4096) {
  const cached = docCache.get(file);
  if (cached !== null) return cached.slice(0, Math.max(maxBytes, 8192));
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  }
}

// 归一化「同一份课件的不同版本」：剥掉版本号/final/学期/副本等标记。
// macOS 复制粘贴对中文文件名会自动加「（1）」「（2）」这类全角序号，
// 必须与半角 (1)、方括号 [1] 一并剥掉，否则副本无法归为同一组。
function canonicalKey(name) {
  const ext = path.extname(name).toLowerCase();
  const base = path.basename(name, ext)
    .replace(/[\s_\-]*(?:v\s*\d+|第\s*\d+\s*版|final|最终版?|定稿|完稿|最新版|终版|副本|copy|[\(（\[【]\s*\d+\s*[\)）\]】])[\s_\-]*/gi, '')
    .replace(/20\d{2}\s*[春夏秋冬]|20\d{2}[-年.]\d{1,2}/gi, '')
    .replace(/[\s_\-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return { key: base, ext };
}

// 提取复制序号：(1)/（2）/[3] → 数字；用于版本打分（序号越大通常越新）
function copyIndex(name) {
  const m = name.match(/[\(（\[【]\s*(\d+)\s*[\)）\]】]/);
  return m ? Number(m[1]) : 0;
}

// 版本打分：final > 学期/日期 > 版本号 > 复制序号 > 修改时间
// content 可选：文档开头片段，捕捉「文件名没写定稿、但内容里写了最终定稿」的情况
function versionScore(name, mtimeMs, content = '') {
  let score = 0;
  if (/final|最终|定稿|完稿|最新版|终版/i.test(name)) score += 10000000;
  else if (/final|最终版|定稿|完稿|最终定稿/i.test(String(content || '').slice(0, 64))) score += 9000000;

  const term = name.match(/(20\d{2})\s*([春夏秋冬])/);
  const date = name.match(/(20\d{2})[-年.](\d{1,2})/);
  if (term) score += ((Number(term[1]) - 2000) * 100 + SEASON[term[2]]) * 1000;
  else if (date) score += ((Number(date[1]) - 2000) * 100 + Number(date[2])) * 1000;

  const ver = name.match(/(?:^|[^a-z0-9])v\s*(\d+)/i) || name.match(/第\s*(\d+)\s*版/);
  if (ver) score += Math.min(99, Number(ver[1])) * 10000;

  // 复制序号仅作很弱的次级信号（同内容时序号大者略新），不盖过修改时间
  score += Math.min(999, copyIndex(name)) / 1000000;

  // 修改时间为主：用相对 epoch 的分钟数保留整数位，毫秒补足小数，
  // 保证「最后修改的那份」总是最新版（无后缀定稿通常最后保存）。
  score += mtimeMs / 1000 / 1000;
  return score;
}

function versionReason(name) {
  if (/final|最终|定稿|完稿|最新版|终版/i.test(name)) return '带定稿标记';
  const ver = name.match(/(?:^|[^a-z0-9])v\s*(\d+)/i) || name.match(/第\s*(\d+)\s*版/);
  if (ver) return `版本号 v${ver[1]}`;
  const term = name.match(/(20\d{2})\s*([春夏秋冬])/);
  if (term) return `${term[1]} ${term[2]}学期`;
  if (copyIndex(name) > 0) return `更新的一份（序号 ${copyIndex(name)}）`;
  return '修改时间更新';
}

function uniqueDst(dir, name) {
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}(${i})${ext}`);
    i += 1;
  }
  return candidate;
}

/**
 * 生成「按课程归档 + 重复只留最新版」计划。
 * @returns {{plan:Array, summary:string, reasons:string[], decisions:object,
 *            parsed:object, archive:object}}
 */
function buildArchivePlan(instruction, rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  // 排除 macOS / 系统隐藏文件（.DS_Store、._* 等）：它们不是待整理文件，
  // 纳入方案会导致「归入整理结果」或点击打开时报「无法打开 .DS_Store」。
  const metas = entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => {
    const full = path.join(rootDir, e.name);
    const stat = fs.statSync(full);
    const content = readSnippet(full);
    const { key, ext } = canonicalKey(e.name);
    return {
      name: e.name, full, ext, key,
      course: courseOf(e.name, content),
      hash: sha256(full),
      score: versionScore(e.name, stat.mtimeMs, content),
      mtimeMs: stat.mtimeMs
    };
  });

  const keep = new Set();
  const drop = new Map();

  // 在一组候选里选出最新版保留，其余判定为旧版/副本
  function resolve(items, reasonOf) {
    const candidates = items.filter((m) => !drop.has(m.full));
    if (candidates.length < 2) return;
    const sorted = candidates.slice().sort((a, b) =>
      b.score - a.score || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name)
    );
    const keeper = sorted[0];
    keep.add(keeper.full);
    for (const item of sorted.slice(1)) {
      if (!keep.has(item.full)) drop.set(item.full, reasonOf(keeper, item));
    }
  }

  // 第一层：同一课程 + 同一归一化名 → 同课件的不同版本
  const byVersion = new Map();
  for (const m of metas) {
    if (!m.key || m.key.length < 2) continue;
    const k = `${m.course || '未分类'}|${m.key}|${m.ext}`;
    if (!byVersion.has(k)) byVersion.set(k, []);
    byVersion.get(k).push(m);
  }
  for (const items of byVersion.values()) {
    if (items.length < 2) continue;
    // 无课程名时更保守：要么内容哈希一致，要么归一化名足够长，避免误判
    const sameHash = items.every((m) => m.hash === items[0].hash);
    if (!items[0].course && !sameHash && items[0].key.length < 4) continue;
    resolve(items, (keeper, item) =>
      sameHash
        ? `与「${keeper.name}」内容完全相同`
        : `与「${keeper.name}」是同一份课件的不同版本，保留${versionReason(keeper.name)}的版本`
    );
  }

  // 第二层：跨组的内容完全副本（哈希相同即为重复）
  const byHash = new Map();
  for (const m of metas) {
    if (!byHash.has(m.hash)) byHash.set(m.hash, []);
    byHash.get(m.hash).push(m);
  }
  for (const items of byHash.values()) {
    resolve(items, (keeper) => `与「${keeper.name}」内容完全相同`);
  }

  // ---------------- 生成计划 ----------------
  // 两种模式：
  //  A) 纯去重（"删除重复保留最新"等，未提到归档/按课程）：最新版留在原位，
  //     不新建课程文件夹、不移动任何非重复文件；只把旧版/副本移入「待清理」。
  //  B) 按课程归档（提到"归档/按课程"）：识别出课程的文件归入对应课程文件夹，
  //     旧版/副本移入「待清理」，未识别出课程的文件留在原位。
  // 展示顺序：保留结论 → 课程目录/归档（仅模式 B）→ 待清理目录 → 旧版移入待清理（永远在最后）
  const dedupOnly = !/归档|按课程|课程分类|按科目|整理课件/.test(String(instruction || ''));
  const plan = [];
  const reasons = [];
  const keepers = metas.filter((m) => keep.has(m.full));
  const duplicates = metas.filter((m) => drop.has(m.full));
  const droppedSet = new Set(duplicates.map((m) => m.full));
  // 需要归入课程文件夹：仅模式 B 下，所有识别出课程、且不是旧版/副本的文件
  const toArchive = dedupOnly ? [] : metas.filter((m) => m.course && !droppedSet.has(m.full));
  const courseDirs = [...new Set(toArchive.map((m) => m.course))];

  // 1) 每组先给出「保留最新版」结论：纯展示步骤，前端不勾选、不参与执行
  for (const m of keepers) {
    plan.push({
      action: 'keep', src: m.full, fileName: m.name,
      reason: `判定为最新版，保留在原位置${!dedupOnly && m.course ? '，随后归入「' + m.course + '」' : '，文件名与位置都不变'}`
    });
  }

  // 2) 课程目录与归档移动
  for (const course of courseDirs) {
    const dir = path.join(rootDir, course);
    if (!fs.existsSync(dir)) {
      plan.push({ action: 'create_dir', path: dir, reason: `新建「${course}」课程文件夹` });
      reasons.push(`按课程归档：新建「${course}」文件夹`);
    }
  }
  for (const m of toArchive) {
    const isKeeper = keep.has(m.full);
    plan.push({
      action: 'move', src: m.full, fileName: m.name,
      dst: uniqueDst(path.join(rootDir, m.course), m.name),
      reason: isKeeper ? `最新版归入「${m.course}」` : `归入「${m.course}」课程文件夹`
    });
  }

  // 3) 待清理目录 + 旧版移入待清理——始终排在方案最后
  if (duplicates.length) {
    const pending = path.join(rootDir, PENDING_DIR);
    if (!fs.existsSync(pending)) {
      plan.push({ action: 'create_dir', path: pending, reason: `新建「${PENDING_DIR}」文件夹` });
      reasons.push(`为旧版本建立「${PENDING_DIR}」区（不删除，随时可撤销）`);
    }
  }
  for (const m of duplicates) {
    const why = drop.get(m.full) || '';
    plan.push({
      action: 'move', src: m.full,
      dst: uniqueDst(path.join(rootDir, PENDING_DIR), m.name),
      fileName: m.name, toPending: true, why,
      reason: /内容完全相同/.test(why) ? '内容完全相同，移入待清理' : '旧版本，移入待清理'
    });
  }

  // 供界面展示的分组明细
  const groups = [...byVersion.entries()].map(([k, items]) => {
    const keeper = items.find((m) => keep.has(m.full));
    const dups = items.filter((m) => drop.has(m.full));
    if (!keeper && !dups.length) return null;
    return {
      course: items[0].course || '未分类',
      title: items[0].key || items[0].name,
      keeper: keeper ? keeper.name : null,
      duplicates: dups.map((m) => ({ name: m.name, reason: drop.get(m.full) }))
    };
  }).filter(Boolean);

  const summary = !metas.length
    ? '沙箱内没有文件，计划为空'
    : dedupOnly
      ? `扫描到 ${metas.length} 个文件，判定 ${keepers.length} 份为最新版保留在原位置${duplicates.length ? '；' + duplicates.length + ' 个旧版/重复文件移入「' + PENDING_DIR + '」（不删除，可撤销）' : '，没有发现重复文件'}`
      : `扫描到 ${metas.length} 个文件，按 ${courseDirs.length} 门课程归档${toArchive.length ? '，' + toArchive.length + ' 个文件归入对应课程文件夹' : ''}${duplicates.length ? '；' + duplicates.length + ' 个旧版/重复文件移入「' + PENDING_DIR + '」（不删除，可撤销）' : ''}`;

  const decisions = {
    codeDecides: [
      dedupOnly
        ? '纯去重模式：最新版留在原位，只移动旧版/副本，不新建课程文件夹'
        : '文件名与内容关键词识别课程并按课程建文件夹',
      'SHA-256 内容哈希判定真重复，版本号/final/学期/修改时间判定最新版',
      '旧版本一律移入「待清理」而非物理删除，全部步骤可逆序撤销'
    ],
    modelDecides: [
      '归档场景强制使用本地规则，不调用模型，避免幻觉导致误判版本'
    ],
    stopWhen: [
      '所有归档步骤执行完毕即结束；单步失败不中断后续步骤',
      '用户可随时点击「撤销上一次整理」把文件恢复到原位置'
    ]
  };

  return {
    plan,
    summary,
    reasons,
    decisions,
    parsed: {
      text: String(instruction || ''), archiveMode: true,
      target: null, filter: null, renameByContent: false, deleteRequested: false
    },
    archive: {
      groups,
      pendingDir: PENDING_DIR,
      kept: keepers.length,
      movedToPending: duplicates.length,
      courseCount: courseDirs.length
    }
  };
}

module.exports = {
  buildArchivePlan, courseOf, sha256, canonicalKey,
  versionScore, versionReason, PENDING_DIR
};
