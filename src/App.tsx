import { useCallback, useEffect, useState } from 'react';

type Dir = { id: number; path: string; alias: string; enabled: number; created_at: string };
type Log = { id: number; step_index: number; action: string; src_path: string | null; dst_path: string | null; status: string; error_message: string | null; executed_at: string | null };
type Task = { id: number; user_instruction: string; status: string; created_at: string };
type PlanStep = { action: string; src?: string; dst?: string; path?: string; new?: string; old?: string };
type View = 'workbench' | 'history' | 'settings';

interface TidyApi {
  platform: string;
  ping: () => Promise<{ ok: boolean }>;
  dirList: () => Promise<Dir[]>;
  dirAdd: () => Promise<Dir | null>;
  dirToggle: (id: number, enabled: boolean) => Promise<boolean>;
  dirRemove: (id: number) => Promise<boolean>;
  dirRead: (p: string) => Promise<{ name: string; isDir: boolean; size: number }[]>;
  taskCreate: (instruction: string, plan: PlanStep[]) => Promise<Task>;
  taskList: () => Promise<Task[]>;
  taskExecute: (id: number) => Promise<{ ok: boolean; error?: string }[]>;
  taskRollback: (id: number) => Promise<{ ok: boolean; error?: string }[]>;
  logList: (id?: number) => Promise<Log[]>;
}
declare global { interface Window { tidyai: TidyApi } }

const api = () => window.tidyai;

function EmptyState({ title, hint, action, onAction }: { title: string; hint: string; action?: string; onAction?: () => void }) {
  return (
    <div className="empty">
      <div className="empty-glyph" aria-hidden="true" />
      <p className="empty-title">{title}</p>
      <p className="empty-hint">{hint}</p>
      {action && onAction && <button className="btn btn-primary" type="button" onClick={onAction}>{action}</button>}
    </div>
  );
}

function Toast({ text, kind }: { text: string; kind: 'ok' | 'err' }) {
  return <div className={`toast ${kind}`}>{text}</div>;
}

export default function App() {
  const [view, setView] = useState<View>('workbench');
  const [dirs, setDirs] = useState<Dir[]>([]);
  const [selectedDir, setSelectedDir] = useState<Dir | null>(null);
  const [entries, setEntries] = useState<{ name: string; isDir: boolean; size: number }[]>([]);
  const [instruction, setInstruction] = useState('');
  const [plan, setPlan] = useState<PlanStep[] | null>(null);
  const [logs, setLogs] = useState<Log[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const notify = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setToast({ text, kind });
    setTimeout(() => setToast(null), 3200);
  };

  const loadDirs = useCallback(async () => {
    const list = await api().dirList();
    setDirs(list);
    setSelectedDir((prev) => (prev ? list.find((d) => d.id === prev.id) ?? list[0] ?? null : list[0] ?? null));
  }, []);

  const loadData = useCallback(async () => {
    await loadDirs();
    setTasks(await api().taskList());
    setLogs(await api().logList());
  }, [loadDirs]);

  useEffect(() => { loadData().catch(() => notify('本地服务连接失败', 'err')); }, [loadData]);

  useEffect(() => {
    if (!selectedDir) { setEntries([]); return; }
    api().dirRead(selectedDir.path).then(setEntries).catch(() => setEntries([]));
  }, [selectedDir]);

  const addDir = async () => {
    const d = await api().dirAdd();
    if (d) { await loadDirs(); notify(`已授权：${d.alias}`); }
  };

  const generatePlan = () => {
    if (!instruction.trim()) { notify('请先写下你想让 TidyAI 做什么', 'err'); return; }
    if (!selectedDir) { notify('请先授权一个文件夹', 'err'); return; }
    // V2 将替换为真实 LLM 调用；此处用规则演示，离线也能走通闭环
    const docs = entries.filter((e) => !e.isDir && /\.(docx?|pdf|txt|md)$/i.test(e.name));
    const demo: PlanStep[] = [
      { action: 'create_dir', path: `${selectedDir.path}/学习资料` },
      ...docs.slice(0, 3).map((f) => ({ action: 'move' as const, src: `${selectedDir.path}/${f.name}`, dst: `${selectedDir.path}/学习资料/${f.name}` }))
    ];
    setPlan(demo.length > 1 ? demo : [{ action: 'create_dir', path: `${selectedDir.path}/学习资料` }]);
    setConfirmDelete(false);
  };

  const approve = async () => {
    if (!plan) return;
    setBusy(true);
    try {
      const task = await api().taskCreate(instruction, plan);
      const results = await api().taskExecute(task.id);
      const failed = results.filter((r) => !r.ok);
      await loadData();
      setPlan(null);
      setInstruction('');
      notify(failed.length ? `执行完成，${failed.length} 步失败（详见日志）` : '执行完成，全部成功', failed.length ? 'err' : 'ok');
    } catch (e) {
      notify(`执行失败：${String(e)}`, 'err');
    } finally { setBusy(false); }
  };

  const undo = async (taskId: number) => {
    setBusy(true);
    try {
      await api().taskRollback(taskId);
      await loadData();
      notify('已撤销上一次整理');
    } catch (e) { notify(`撤销失败：${String(e)}`, 'err'); }
    finally { setBusy(false); }
  };

  const hasDelete = plan?.some((s) => s.action === 'delete');

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">T</span><span className="brand-name">TidyAI</span></div>
        <nav className="nav">
          <button className={view === 'workbench' ? 'active' : ''} onClick={() => setView('workbench')}>工作台</button>
          <button className={view === 'history' ? 'active' : ''} onClick={() => setView('history')}>任务历史</button>
          <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>设置</button>
        </nav>
        <div className="sidebar-foot">本地运行 · 数据不出机</div>
      </aside>

      <div className="main">
        <header className="topbar">
          <h1>{view === 'workbench' ? '工作台' : view === 'history' ? '任务历史' : '设置'}</h1>
          <span className="bridge"><span className="dot" />已连接</span>
        </header>

        {view === 'workbench' && (
          <div className="grid3">
            <section className="pane">
              <div className="pane-head"><h2>授权目录</h2><button className="btn btn-ghost btn-sm" onClick={addDir}>+ 添加</button></div>
              <div className="pane-body">
                {dirs.length === 0 ? (
                  <EmptyState title="还没有授权文件夹" hint="TidyAI 只会整理你亲手授权的目录。" action="选择第一个文件夹" onAction={addDir} />
                ) : (
                  <ul className="dir-list">
                    {dirs.map((d) => (
                      <li key={d.id} className={`dir-item ${selectedDir?.id === d.id ? 'sel' : ''}`} onClick={() => setSelectedDir(d)}>
                        <span className="dir-icon" />
                        <span className="dir-meta"><strong>{d.alias}</strong><small>{d.path}</small></span>
                        <button className={`switch ${d.enabled ? 'on' : ''}`} onClick={(e) => { e.stopPropagation(); api().dirToggle(d.id, !d.enabled).then(loadDirs); }}><span /></button>
                      </li>
                    ))}
                  </ul>
                )}
                {dirs.length > 0 && (
                  <div className="file-preview">
                    <div className="subhead">目录内容 · {entries.length} 项</div>
                    {entries.length === 0 ? <p className="muted">该文件夹为空</p> : (
                      <ul className="file-list">{entries.slice(0, 8).map((f) => <li key={f.name}>{f.isDir ? '▸' : '·'} {f.name}</li>)}</ul>
                    )}
                  </div>
                )}
              </div>
            </section>

            <section className="pane center">
              <div className="pane-head"><h2>给 TidyAI 下指令</h2><span className="tag">离线演示模式</span></div>
              <div className="pane-body">
                <textarea className="command-input" value={instruction} onChange={(e) => setInstruction(e.target.value)}
                  placeholder="例如：把 Word 文档挑出来，按内容重命名，放进“学习资料”" />
                <div className="command-foot">
                  <button className="btn btn-primary" onClick={generatePlan}>生成执行计划</button>
                  <button className="btn" onClick={() => setInstruction('把下载文件夹里的 Word 文档挑出来，按内容重命名，并建个“学习资料”文件夹放进去')}>试试示例</button>
                </div>

                {plan && (
                  <div className="plan-card">
                    <div className="plan-head"><strong>执行计划清单</strong><span className="muted">共 {plan.length} 步 · 需要你批准</span></div>
                    <ol className="plan-list">
                      {plan.map((s, i) => (
                        <li key={i}><code>{s.action}</code><span>{s.path ?? `${s.src} → ${s.dst}`}</span></li>
                      ))}
                    </ol>
                    {hasDelete && (
                      <div className="danger-box">
                        {confirmDelete ? (
                          <><span className="danger-title">再次确认：删除不可自动恢复，确定继续？</span>
                            <button className="btn btn-danger" onClick={() => setConfirmDelete(false)}>取消删除</button></>
                        ) : (
                          <><span className="danger-title">⚠ 该计划含删除操作，删除无法自动撤销</span>
                            <button className="btn btn-danger" onClick={() => setConfirmDelete(true)}>我已了解，继续</button></>
                        )}
                      </div>
                    )}
                    <button className="btn btn-primary wide" onClick={approve} disabled={busy || (hasDelete && !confirmDelete)}>
                      {busy ? '执行中…' : '批准执行'}
                    </button>
                    <button className="btn wide" onClick={() => setPlan(null)}>重新规划</button>
                  </div>
                )}
              </div>
            </section>

            <section className="pane">
              <div className="pane-head"><h2>执行日志</h2><span className="tag">{logs.length} 条</span></div>
              <div className="pane-body">
                {logs.length === 0 ? <EmptyState title="暂无执行记录" hint="批准计划后，每一步结果会显示在这里。" /> : (
                  <ul className="timeline">
                    {logs.slice(0, 12).map((l) => (
                      <li key={l.id} className={l.status}>
                        <div className="tl-head"><strong>{l.action}</strong><span>{l.status === 'success' ? '成功' : l.status === 'failed' ? '失败' : '已回滚'}</span></div>
                        <div className="tl-path">{l.error_message ?? (l.dst_path ?? l.src_path)}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </div>
        )}

        {view === 'history' && (
          <div className="pane full">
            <div className="pane-head"><h2>任务历史</h2><span className="muted">{tasks.length} 个任务</span></div>
            <div className="pane-body">
              {tasks.length === 0 ? <EmptyState title="还没有任务记录" hint="从工作台下达第一条指令后，任务会出现在这里。" /> : (
                <ul className="task-list">
                  {tasks.map((t) => (
                    <li key={t.id}>
                      <div className="task-meta"><strong>{t.user_instruction}</strong><small>#{t.id} · {t.created_at} · {t.status}</small></div>
                      <button className="btn btn-sm" disabled={busy || t.status === 'rolled_back'} onClick={() => undo(t.id)}>撤销这一次</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {view === 'settings' && (
          <div className="pane full">
            <div className="pane-head"><h2>设置与控制权说明</h2></div>
            <div className="pane-body settings">
              <div className="card"><h3>控制权说明</h3>
                <p><b>由代码决定：</b>路径白名单校验、执行顺序、失败跳过、撤销逆序、状态落库。</p>
                <p><b>由模型决定：</b>自然语言 → 执行计划 JSON、按内容分类与重命名建议。</p>
                <p><b>什么时候结束：</b>计划全部执行完毕，或出现高危操作等待人工确认；任何写操作前必须人工批准。</p>
              </div>
              <div className="card"><h3>安全说明</h3>
                <p>应用只能读写你授权的目录，且每次操作前都会用真实路径校验，防止符号链接绕过。渲染进程没有文件系统权限。</p>
              </div>
              <div className="card"><h3>AI 接口</h3>
                <p className="muted">当前为离线演示模式。V2 将接入兼容 OpenAI 格式的接口；断网时自动降级为离线基础整理。</p>
              </div>
            </div>
          </div>
        )}
      </div>
      {toast && <Toast text={toast.text} kind={toast.kind} />}
    </div>
  );
}
