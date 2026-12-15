// ---------------------------------------------------------------
// 文档内容缓存：异步预读层与同步规则层之间的桥。
// 规则引擎（rules/archive/folder-namer）都是同步的，而真正解析 docx/pptx/pdf
// 需要异步（yauzl 流 / pdf-parse）。因此在生成方案前，由 AI 网关异步把所有
// 文档内容抽好注入本缓存，同步层直接命中；未命中时回退到旧的字节读取，
// 保证已有单测（往 .docx 里写纯文本）与离线降级路径行为不变。
// ---------------------------------------------------------------
const { extractTextAsync } = require('./doc-text.cjs');

const store = new Map(); // fullPath -> text

function set(file, text) { store.set(file, String(text || '')); }
function get(file) { return store.has(file) ? store.get(file) : null; }
function clear() { store.clear(); }

// 批量预读一个目录下的所有文件（只处理可解析类型），注入缓存
async function prefetch(rootDir, fs, path) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  await Promise.all(files.map(async (name) => {
    const full = path.join(rootDir, name);
    try {
      const text = await extractTextAsync(full);
      set(full, text);
    } catch {
      set(full, '');
    }
  }));
  return store;
}

module.exports = { set, get, clear, prefetch };
