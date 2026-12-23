const fs = require('node:fs');
const path = require('node:path');
const { buildArchivePlan } = require('./archive.cjs');
const { buildAutoNamePlan } = require('./folder-namer.cjs');
const { buildImageClassifyPlan } = require('./image-classifier.cjs');
const docCache = require('./doc-cache.cjs');

// 归档场景：按课程分组 + 内容去重 + 只留最新版（全程 move，不删除）
// 覆盖常见口语：删掉/去掉/清掉重复、保留最新版、保留最新的、只留一份 等。
// 注意「重复/最新版」这类去重信号必须存在，避免把普通删除误判为归档。
function wantsArchive(text) {
  const t = String(text || '');
  if (/归档|去重|按课程/.test(t)) return true;
  const dupSignal = /重复|多份|一样的|相同的|副本|同一份/.test(t);
  const latestSignal = /最新|新版|新的|最终版?|定稿|一份|一个/.test(t);
  const keepWord = /保留|只留|留下|留着|留一份|留最新|留一个/.test(t);
  const removeWord = /删除|删掉|删去|清理|清掉|清除|移除|去掉|去除/.test(t);
  // 「删掉/清理...重复」「重复...删掉/保留」
  if (dupSignal && (removeWord || keepWord)) return true;
  // 「保留最新版 / 留最新的 / 只留一份」——保留动作 + 最新信号
  if (keepWord && latestSignal) return true;
  return false;
}

// 自动命名文件夹：读内容起文件夹名，但绝不改文件名
function wantsAutoNaming(text) {
  return /自动命名|自动起名|根据内容.{0,6}(建|命名|起).{0,4}文件夹|按内容.{0,6}(建|命名|起).{0,4}文件夹|读内容.{0,6}(建|命名|起).{0,4}文件夹|智能分组|自动分组/.test(String(text || ''));
}

// 图片内容分类：按画面内容把图片分到 风景 / 动物 / 食物 / 其他图片。
// 必须出现「分类/归类/识别/按内容」等信号，且与「把图片放进某文件夹」这种按类型归类区分开。
function wantsImageClassify(text) {
  const t = String(text || '');
  const hasImage = /图片|照片|图像|相片|image|photo|pic/i.test(t);
  if (!hasImage) return false;
  // 明确说了识别画面/按内容分类 → 走内容识别
  if (/识别|按内容|按画面|看图|内容分类|内容归类|画面/.test(t)) return true;
  // 「把图片分类/归类」也算；但「把图片放进照片文件夹」这种指定了目标文件夹的是按类型汇总，不算
  const explicitTarget = /(?:放进|放入|移到|移动到|归入|整理到|存到|建个|建一个|新建)\s*[^，。]{0,12}(?:文件夹|目录)/.test(t)
    || /[「"『]([^」"』]{1,20})[」"』]\s*(?:文件夹|目录)/.test(t);
  if (/分类|归类|分门别类|分开|分成|分组/.test(t) && !explicitTarget) return true;
  return false;
}

// 改名必须显式声明：区分「命名文件夹」与「重命名文件」，两者不可混淆
function wantsRename(text) {
  const t = String(text || '');
  // 明确的改文件名措辞（即使同一句里也提到文件夹，也算授权）
  if (/按内容重命名|重命名文件|给文件.{0,4}改名|修改文件名|文件名.{0,6}(改|重命名)|重新命名文件/.test(t)) return true;
  // 只说「命名/改名文件夹」，是在说文件夹，不涉及文件名
  if (/(命名|起名|改名|重命名).{0,4}文件夹|文件夹.{0,4}(命名|起名|改名)/.test(t)) return false;
  // 其余「重命名/改名」泛指文件改名
  return /重命名|改名|重新命名|给文件起.{0,4}名/.test(t);
}

// 纯重命名：只改文件名，不新建文件夹、不移动文件。
// 用户明确说「按内容重命名 / 给文件改名」且没有要求归档、分类、移动到某文件夹时成立。
function wantsRenameOnly(text) {
  const t = String(text || '');
  if (!wantsRename(t)) return false;
  if (wantsArchive(t) || wantsAutoNaming(t) || wantsImageClassify(t)) return false;
  if (/归档|按课程|按类别|分类|归类|移到|移动到|挪到|放进|放入|归入|整理到|存到|新建.{0,6}文件夹|建个.{0,6}文件夹|建一个.{0,6}文件夹|按内容.{0,6}(建|起).{0,4}文件夹/.test(t)) return false;
  return true;
}

// ---------------------------------------------------------------
// 本地规则引擎：不调用任何 LLM，用「扩展名 + 文件名关键词 + 内容关键词」
// 把自然语言指令翻译成结构化执行计划。
// 这是产品的核心能力点——去掉它，软件就只剩一个文件对话框，不成立。
// ---------------------------------------------------------------

const CATEGORY_BY_EXT = {
  '.doc': 'Word 文档', '.docx': 'Word 文档',
  '.xls': '表格', '.xlsx': '表格', '.csv': '表格',
  '.ppt': '演示文稿', '.pptx': '演示文稿',
  '.pdf': 'PDF 文档',
  '.txt': '文本笔记', '.md': '文本笔记',
  '.jpg': '图片', '.jpeg': '图片', '.png': '图片', '.gif': '图片', '.webp': '图片',
  '.mp4': '视频', '.mov': '视频', '.avi': '视频',
  '.mp3': '音频', '.wav': '音频',
  '.zip': '压缩包', '.rar': '压缩包', '.7z': '压缩包'
};

const CATEGORY_KEYWORDS = [
  { re: /论文|毕业|thesis|paper/i, category: '论文' },
  { re: /复习|提纲|笔记|考研|期末|习题/, category: '学习资料' },
  { re: /会议|纪要|周报|日报|汇报|方案/, category: '工作文档' },
  { re: /发票|报销|账单|合同|收据/, category: '财务票据' },
  { re: /照片|截图|IMG|DSC|图片/i, category: '图片' }
];

const RENAME_KEYWORDS = [
  '数据结构', '高等数学', '线性代数', '英语', '操作系统', '计算机网络',
  '期末', '复习', '论文', '实验', '总结', '周报', '会议', '项目', '发票', '报销'
];

const FILTER_PATTERNS = [
  { re: /word|文档|docx/i, category: 'Word 文档' },
  { re: /pdf/, category: 'PDF 文档' },
  { re: /表格|excel|xlsx/i, category: '表格' },
  { re: /ppt|演示/i, category: '演示文稿' },
  { re: /图片|照片|image/i, category: '图片' },
  { re: /视频|video/i, category: '视频' },
  { re: /文本|笔记|txt/i, category: '文本笔记' }
];

function categoryOf(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (CATEGORY_BY_EXT[ext]) return CATEGORY_BY_EXT[ext];
  for (const rule of CATEGORY_KEYWORDS) {
    if (rule.re.test(fileName)) return rule.category;
  }
  return '其他';
}

// 从指令里抽出：目标文件夹、筛选类别、是否要求按内容重命名
function parseInstruction(instruction) {
  const text = String(instruction || '').trim();
  const quoted = text.match(/["'“‘『「]([^"'”’』」]{1,30})["'”’』」]/);
  let target = quoted ? quoted[1].trim() : null;

  if (!target) {
    const m = text.match(/(?:建个|建一个|创建|放到|放进|移到|移动到|归入|放入|整理到|存到)\s*([\u4e00-\u9fa5A-Za-z0-9_-]{2,12})(?:文件夹|目录)?/);
    if (m && !/文件夹|目录/.test(m[1])) target = m[1];
  }

  let filter = null;
  for (const f of FILTER_PATTERNS) {
    if (f.re.test(text)) { filter = f.category; break; }
  }

  const renameByContent = wantsRename(text);
  const deleteRequested = /删除|清掉|移除掉/.test(text);

  return { text, target, filter, renameByContent, deleteRequested };
}

function readSnippet(file, maxBytes = 4096) {
  // 优先取异步预读并解析好的真实文档文本（docx/pptx/pdf 等）
  const cached = docCache.get(file);
  if (cached !== null) return cached.slice(0, Math.max(maxBytes, 8192));
  // 未命中时回退到原始字节读取（保持旧行为，兼容已有测试；真实二进制由异步预读缓存覆盖）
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

// 语义化重命名：从内容片段中抽取「学期 / 课程 / 类型 / 署名」，
// 拼成人类可读的规范名，例如 1.pdf → 2023秋_数智编程课_期末大作业_张三.pdf。
// 这是「AI 总结能力」相对传统脚本的核心体现。
function suggestName(fileName, content) {
  if (!content) return null;
  const ext = path.extname(fileName);

  const term = (content.match(/(20\d{2}\s*[春夏秋冬]|20\d{2}[-年]\d{1,2})/) || [])[0];
  const course = (content.match(/数智编程(技术基础(及应用)?)?|数据结构|高等数学|线性代数|操作系统|计算机网络|英语/) || [])[0];
  const kind = (content.match(/期末大作业|期末论文|期末报告|课程论文|复习提纲|实验报告|期末|论文|周报|会议纪要|总结/) || [])[0];
  const who = (content.match(/(?:姓名|署名|作者)[：:\s]+([\u4e00-\u9fa5]{2,4})/) || [])[1];

  const parts = [term, course ? course.replace(/技术基础及应用|技术基础/, '课') : null, kind, who].filter(Boolean);
  // 至少要识别出两个语义要素，避免把无意义内容也强行改名
  if (parts.length < 2) return null;

  const cleaned = parts.map((p) => String(p).replace(/\s|[-年]/g, '').replace(/[：:]/g, ''));
  return `${cleaned.join('_')}${ext}`;
}

// 智能重命名：给出多个候选名（不同详略风格），供用户在方案里挑选。
// 每项含 style(风格)/name(建议名)/reason(依据)，第一项为推荐（与 suggestName 一致）。
function suggestNameOptions(fileName, content) {
  const best = suggestName(fileName, content);
  if (!best) return [];
  const ext = path.extname(fileName);
  const term = (content.match(/(20\d{2}\s*[春夏秋冬]|20\d{2}[-年]\d{1,2})/) || [])[0];
  const course = (content.match(/数智编程(技术基础(及应用)?)?|数据结构|高等数学|线性代数|操作系统|计算机网络|英语/) || [])[0];
  const kind = (content.match(/期末大作业|期末论文|期末报告|课程论文|复习提纲|实验报告|期末|论文|周报|会议纪要|总结/) || [])[0];
  const who = (content.match(/(?:姓名|署名|作者)[：:\s]+([\u4e00-\u9fa5]{2,4})/) || [])[1];
  const clean = (s) => s ? String(s).replace(/\s|[-年]/g, '').replace(/[：:]/g, '') : null;
  const cTerm = clean(term), cCourse = clean(course ? course.replace(/技术基础及应用|技术基础/, '课') : null),
        cKind = clean(kind), cWho = clean(who);

  const options = [{ style: '推荐', name: best, reason: '完整包含学期、课程、类型与署名，检索最清晰' }];
  const brief = [cCourse, cKind].filter(Boolean).join('_');
  if (brief && brief + ext !== best) {
    options.push({ style: '简洁', name: `${brief}${ext}`, reason: '只保留课程与类型，文件名更短' });
  }
  const byTerm = [cTerm, cKind, cWho].filter(Boolean).join('_');
  if (byTerm && byTerm + ext !== best && !options.some((o) => o.name === byTerm + ext)) {
    options.push({ style: '按学期', name: `${byTerm}${ext}`, reason: '突出学期与署名，适合同一课程多学期归档' });
  }
  return options;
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
 * 生成结构化执行计划。
 * @param {string} instruction 用户自然语言
 * @param {string} rootDir 已授权沙箱目录
 * @returns {{plan:Array, summary:string, reasons:string[], decisions:object, parsed:object}}
 */
function buildPlan(instruction, rootDir, options) {
  // 归档意图优先：这是「按课程归档 + 重复只留最新版」的专用通道
  if (wantsArchive(instruction)) return buildArchivePlan(instruction, rootDir);
  // 自动命名文件夹：读内容起文件夹名，文件名保持原样
  if (wantsAutoNaming(instruction)) return buildAutoNamePlan(instruction, rootDir);
  // 图片内容分类：本地视觉模型识别画面，归入 风景 / 动物 / 食物 / 其他图片
  if (wantsImageClassify(instruction)) return buildImageClassifyPlan(instruction, rootDir, options || {});

  const parsed = parseInstruction(instruction);
  const renameOnly = wantsRenameOnly(parsed.text);
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);

  const matched = files.filter((name) => !parsed.filter || categoryOf(name) === parsed.filter);
  const targetName = parsed.target || (parsed.filter ? parsed.filter : '整理结果');
  // 纯重命名只在原目录内改名，绝不新建文件夹或移动文件
  const targetDir = renameOnly ? rootDir : path.join(rootDir, targetName);

  const plan = [];
  const reasons = [];

  if (renameOnly) {
    reasons.push('本次仅按内容重命名文件名，不新建文件夹、不移动文件');
  } else if (!fs.existsSync(targetDir)) {
    plan.push({ action: 'create_dir', path: targetDir });
    reasons.push(`计划建立文件夹「${targetName}」用于收纳本次整理的文件`);
  } else {
    reasons.push(`文件夹「${targetName}」已存在，直接复用`);
  }

  for (const name of matched) {
    const src = path.join(rootDir, name);
    const category = categoryOf(name);

    if (parsed.renameByContent) {
      const content = readSnippet(src);
      const suggested = suggestName(name, content);
      if (suggested) {
        const renamed = uniqueDst(rootDir, suggested);
        // 挂多个候选名供用户在方案里挑选（第一项为推荐）
        const options = suggestNameOptions(name, content).map((o) => ({
          ...o,
          name: path.basename(uniqueDst(rootDir, o.name))
        }));
        plan.push({
          action: 'rename', src, dst: renamed,
          options: options.length ? options : [{ style: '推荐', name: path.basename(renamed), reason: '按内容语义生成' }],
          selected: 0
        });
        reasons.push(`「${name}」内容含关键词，按内容重命名为「${path.basename(renamed)}」`);
        if (!renameOnly) plan.push({ action: 'move', src: renamed, dst: uniqueDst(targetDir, path.basename(renamed)) });
        continue;
      }
    }

    if (renameOnly) {
      reasons.push(`「${name}」内容不足以生成规范文件名，保持原名与位置不变`);
      continue;
    }
    plan.push({ action: 'move', src, dst: uniqueDst(targetDir, name) });
    reasons.push(`「${name}」识别为${category}，移入「${targetName}」`);
  }

  if (parsed.deleteRequested) {
    reasons.push('检测到删除意图：按安全策略，本版本不生成任何删除步骤');
  }

  const summary = matched.length
    ? `识别到 ${matched.length} 个符合条件的文件，生成 ${plan.length} 步操作`
    : '沙箱内没有符合条件的文件，计划为空';

  // 课程文档要求写清：代码决定什么、模型决定什么、什么时候结束
  const decisions = {
    codeDecides: [
      '路径白名单校验与符号链接逃逸拦截',
      '文件枚举、扩展名/文件名/内容关键词分类',
      '重命名建议与执行顺序',
      '执行计划的生成、逐步落库与逆序撤销'
    ],
    modelDecides: [
      '当前版本不调用 LLM，意图理解由本地规则完成',
      '接口预留：配置 LLM 地址后可切换为模型生成计划'
    ],
    stopWhen: [
      '计划中所有步骤执行完毕（成功或失败均已记录）即结束',
      '单步失败不中断后续步骤；用户可随时点击「撤销上一次整理」'
    ]
  };

  return { plan, summary, reasons, decisions, parsed };
}

module.exports = { buildPlan, categoryOf, parseInstruction, suggestName, suggestNameOptions, wantsArchive, wantsAutoNaming, wantsImageClassify, wantsRename, wantsRenameOnly };
