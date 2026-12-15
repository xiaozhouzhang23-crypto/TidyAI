const fs = require('node:fs');
const path = require('node:path');
const docCache = require('./doc-cache.cjs');

// ---------------------------------------------------------------
// 自动命名文件夹：读一批文件的内容，提炼共同语义（学期/课程/类型/主题），
// 聚类后为每一组生成一个贴切的人类可读文件夹名。
//
// 与「智能重命名」的边界（重要）：
//   - 本模块只决定「放进哪个文件夹」，生成 create_dir + move
//   - 绝不生成 rename 步骤，绝不改动用户的文件名
//   - 文件名是否改动，由用户显式选择，规则引擎负责把关
// ---------------------------------------------------------------

const COURSE_RE = /数智编程(技术基础(及应用)?)?|数据结构|高等数学|高数|线性代数|操作系统|计算机网络|英语|数据库系统|编译原理/;
const TERM_RE = /(20\d{2})\s*([春夏秋冬])|(20\d{2})[-年](\d{1,2})/;
const KIND_RE = /期末大作业|期末论文|期末报告|课程论文|复习提纲|实验报告|期末|论文|周报|会议纪要|总结|课件|笔记|习题|讲义/;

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

// 从单个文件提炼语义要素；返回 null 表示内容不足以参与自动命名
function extractSemantics(fileName, content) {
  const text = `${fileName}\n${String(content || '').slice(0, 1024)}`;
  const term = TERM_RE.exec(text);
  const termLabel = term
    ? (term[2] ? `${term[1]}${term[2]}` : `${term[3]}-${String(term[4]).padStart(2, '0')}`)
    : null;
  const course = COURSE_RE.exec(text);
  const courseLabel = course ? course[0].replace(/技术基础及应用|技术基础/, '课') : null;
  const kind = KIND_RE.exec(text);
  const kindLabel = kind ? kind[0] : null;

  const parts = [termLabel, courseLabel, kindLabel].filter(Boolean);
  if (parts.length < 2) return null;
  return { term: termLabel, course: courseLabel, kind: kindLabel, file: fileName };
}

// 聚类键：语义要素完全一致（或仅缺一个）的文件归为一组
function clusterKey(s) {
  return `${s.term || '*'}|${s.course || '*'}|${s.kind || '*'}`;
}

// 由一组语义要素生成文件夹名，例如「2023秋_数智编程课_期末大作业」
function nameOf(semantics) {
  const sample = semantics[0];
  // 逐项取组内多数意见：某项在一半以上文件中出现才写入文件夹名
  const majority = (field) => {
    const hits = semantics.filter((s) => s[field]).length;
    return hits >= Math.ceil(semantics.length / 2) ? sample[field] : null;
  };
  const parts = [majority('term'), majority('course'), majority('kind')].filter(Boolean);
  if (!parts.length) return '自动整理';
  return parts.join('_').replace(/[\/\\:*?"<>|]/g, '_');
}

// 文件夹命名的多个候选（不同详略风格），供用户在方案里挑选
function nameOptions(semantics) {
  const sample = semantics[0];
  const majority = (field) => {
    const hits = semantics.filter((s) => s[field]).length;
    return hits >= Math.ceil(semantics.length / 2) ? sample[field] : null;
  };
  const term = majority('term'), course = majority('course'), kind = majority('kind');
  const join = (...xs) => xs.filter(Boolean).join('_').replace(/[\/\\:*?"<>|]/g, '_');
  const options = [{
    style: '推荐', name: nameOf(semantics),
    reason: '完整包含学期、课程与类型，便于按学期检索'
  }];
  const brief = join(course, kind);
  if (brief && brief !== options[0].name) options.push({ style: '简洁', name: brief, reason: '只保留课程与类型，更短易读' });
  const byTerm = join(term, course);
  if (byTerm && byTerm !== options[0].name && !options.some((o) => o.name === byTerm)) {
    options.push({ style: '按学期', name: byTerm, reason: '突出学期与课程，适合同一课程多学期归档' });
  }
  return options;
}

/**
 * 生成「读内容自动命名文件夹」计划。
 * @returns {{plan:Array, summary:string, reasons:string[], decisions:object,
 *            parsed:object, autoNaming:object}}
 */
function buildAutoNamePlan(instruction, rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  const semantics = files.map((name) => extractSemantics(name, readSnippet(path.join(rootDir, name)))).filter(Boolean);

  const groups = new Map();
  for (const s of semantics) {
    const key = clusterKey(s);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const plan = [];
  const reasons = [];
  const namedGroups = [];

  for (const [, items] of groups) {
    const folderName = nameOf(items);
    const dir = path.join(rootDir, folderName);
    if (!fs.existsSync(dir)) {
      plan.push({
        action: 'create_dir', path: dir,
        reason: `根据文件内容自动命名文件夹「${folderName}」`,
        options: nameOptions(items), selected: 0
      });
      reasons.push(`读取 ${items.length} 个文件的开头内容，自动命名文件夹「${folderName}」`);
    }
    for (const s of items) {
      const src = path.join(rootDir, s.file);
      const dst = path.join(dir, s.file); // 文件名原样保留，不改名
      plan.push({ action: 'move', src, dst, reason: `归入自动命名的文件夹「${folderName}」，文件名保持不变` });
    }
    namedGroups.push({ name: folderName, files: items.map((s) => s.file) });
  }

  const summary = namedGroups.length
    ? `读取文件内容后自动命名 ${namedGroups.length} 个文件夹：${namedGroups.map((g) => `「${g.name}」`).join('、')}；文件名保持原样`
    : '文件内容不足以提炼共同主题，未生成自动命名方案';

  const decisions = {
    codeDecides: [
      '读取文件开头内容，抽取学期/课程/类型三类语义要素',
      '按共同语义聚类并多数表决生成文件夹名',
      '只生成 create_dir 与 move，文件名一律保持原样'
    ],
    modelDecides: [
      '本能力由本地规则完成，不调用模型，避免为文件夹编造不存在的内容'
    ],
    stopWhen: [
      '所有自动命名与移动步骤执行完毕即结束',
      '用户未明确要求改文件名时，计划中不会出现任何 rename 步骤；可一键撤销'
    ]
  };

  return {
    plan,
    summary,
    reasons,
    decisions,
    parsed: {
      text: String(instruction || ''), autoNaming: true,
      target: null, filter: null, renameByContent: false, deleteRequested: false
    },
    autoNaming: { groups: namedGroups, fileCount: semantics.length }
  };
}

module.exports = { buildAutoNamePlan, extractSemantics, nameOf, nameOptions, clusterKey };
