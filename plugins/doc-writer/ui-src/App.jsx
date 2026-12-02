import React, { useEffect, useState } from 'react';
import {
  Alert, Button, Card, Input, Select, Space, Steps, Tag, Typography, Spin, Divider,
} from 'antd';
import {
  FileTextOutlined, FolderOpenOutlined, PlayCircleOutlined,
  ExportOutlined, CheckCircleOutlined, EditOutlined,
} from '@ant-design/icons';

const { Title, Text, Paragraph } = Typography;
const call = (tool, args) => window.ztoolPlugin.callTool(tool, args || {});

// 执行层在插件 server 内的 deepagents agent；UI 只做宏观编排与 interrupt

export default function App() {
  const [topic, setTopic] = useState(new URLSearchParams(location.search).get('topic') || '');
  const [templates, setTemplates] = useState([]);
  const [tplId, setTplId] = useState('');
  const [folder, setFolder] = useState('');
  const [materials, setMaterials] = useState([]);
  const [stage, setStage] = useState(-1); // -1 表单 0 大纲 1 生成 2 审查 3 完成
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  const [outline, setOutline] = useState('');
  const [review, setReview] = useState('');
  const [assembled, setAssembled] = useState('');
  const [outPath, setOutPath] = useState('');
  const [required, setRequired] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState({ done: 0, total: 0, title: '' });

  const say = (s) => setLog((l) => [...l.slice(-60), s]);

  useEffect(() => {
    (async () => {
      const r = await call('list_templates');
      if (r.ok) {
        const list = JSON.parse(r.text);
        setTemplates(list);
        setTplId(list[0]?.id || '');
      }
    })();
  }, []);

  const materialList = () => materials.length
    ? materials.map((m, i) => `[${i + 1}] ${m.name}`).join('\n')
    : '（无素材：基于通用知识推演，具体数据标注"实施阶段确定"）';

  async function loadMaterials() {
    if (!folder.trim()) { setMaterials([]); return; }
    let r = await call('list_materials', { folder: folder.trim() });
    if (!r.ok && /未授权/.test(r.text)) {
      const g = await window.ztoolPlugin.requestFolder('read');
      if (g.ok) { setFolder(g.path); r = await call('list_materials', { folder: g.path }); }
    }
    if (!r.ok) { setError(r.text); return; }
    setMaterials(JSON.parse(r.text));
    setError('');
  }

  async function start() {
    if (!topic.trim()) return;
    setBusy(true); setError(''); setLog([]); setOutPath('');
    try {
      const template = JSON.parse((await call('get_template', { id: tplId })).text);
      setRequired((template.materialFolders || []).filter((f) => f.name.includes('必需')).map((f) => f.name).join('、'));
      await loadMaterials();
      say('生成大纲（agent）…');
      const m = await call('draft_outline', { topic, templateId: tplId, folder: folder.trim() });
      if (!m.ok) throw new Error(m.text);
      setOutline(m.text.trim());
      setStage(0);
      say('大纲已产出，等待确认');
    } catch (err) { setError(err.message); }
    setBusy(false);
  }

  async function confirmOutline() {
    setBusy(true); setError('');
    const refs = [];
    try {
      const template = JSON.parse((await call('get_template', { id: tplId })).text);
      // 章节序/依赖来自 workspace.modules（原模板结构）；3 路并发但尊重 depends_on
      const chapters = template.modules;
      setStage(1);
      const parts = new Array(chapters.length);
      const ready = {};
      const pending = chapters.map((m, i) => ({ ...m, i }));
      let done = 0;
      const workers = Array.from({ length: Math.min(3, chapters.length) }, async () => {
        while (pending.length) {
          const idx = pending.findIndex((m) => (m.dependsOn || []).every((d) => ready[d] !== undefined));
          if (idx < 0) { await new Promise((r) => setTimeout(r, 250)); continue; }
          const [mod] = pending.splice(idx, 1);
          say(`生成章节 ${mod.i + 1}/${chapters.length}：${mod.name}`);
          const upstream = Object.fromEntries((mod.dependsOn || []).map((d) => [d, ready[d]]));
          const r = await call('draft_chapter', {
            topic, templateId: tplId, folder: folder.trim(), outline, title: mod.name, upstream,
          });
          if (!r.ok) throw new Error(r.text);
          parts[mod.i] = r.text.trim();
          ready[mod.id] = parts[mod.i];
          for (const p of r.structured?.refs || []) {
            const idx2 = materials.findIndex((x) => x.path === p);
            if (idx2 >= 0 && !refs.includes(idx2 + 1)) refs.push(idx2 + 1);
          }
          done += 1;
          setProgress({ done, total: chapters.length, title: mod.name });
        }
      });
      await Promise.all(workers);
      setProgress({ done: chapters.length, total: chapters.length, title: '' });
      setStage(2);
      say('reviewer 一致性检查…');
      const doc = `# ${topic}\n\n` + parts.join('\n\n')
        + (refs.length ? '\n\n## 引用素材\n' + refs.map((n) => `[${n}] ${materials[n - 1]?.name}`).join('\n') : '');
      setAssembled(doc);
      const rv = await call('review_doc', { markdown: doc, folder: folder.trim() });
      if (!rv.ok) throw new Error(rv.text);
      setReview(rv.text || '(无输出)');
      setStage(3);
      say('生成完成');
    } catch (err) { setError(err.message); }
    setBusy(false);
  }

  async function exportDocx() {
    setBusy(true);
    const r = await call('export_docx', { markdown: assembled, title: topic.trim() });
    if (r.ok) { setOutPath(r.text); say('导出 DOCX: ' + r.text); } else setError(r.text);
    setBusy(false);
  }

  return (
    <div style={{ maxWidth: 960, margin: '0 auto', padding: '24px 28px 48px' }}>
      <Space align="center" style={{ marginBottom: 16 }}>
        <FileTextOutlined style={{ fontSize: 22, color: '#4f8cff' }} />
        <Title level={3} style={{ margin: 0 }}>文档工作台</Title>
        <Tag color="blue">项目建议书主干</Tag>
      </Space>

      <Steps
        size="small"
        current={stage < 0 ? 0 : stage + 1}
        style={{ marginBottom: 20 }}
        items={[{ title: '素材与主题' }, { title: '大纲确认' }, { title: '逐章生成' }, { title: '审查' }, { title: '导出' }]}
      />

      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} closable onClose={() => setError('')} />}

      {stage <= 0 && (
        <Card size="small" style={{ marginBottom: 16 }}>
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Input size="large" prefix={<EditOutlined />} placeholder="文档主题，例如：某市政务快审备案管理系统项目建议书" value={topic} onChange={(e) => setTopic(e.target.value)} disabled={busy} />
            <Space wrap style={{ width: '100%' }}>
              <Select style={{ minWidth: 240 }} value={tplId} onChange={setTplId} disabled={busy}
                options={templates.map((t) => ({ value: t.id, label: `${t.name}（${t.sections} 章）` }))} />
              <Input style={{ minWidth: 320 }} prefix={<FolderOpenOutlined />} placeholder="素材文件夹（留空 = 无素材模式）" value={folder} onChange={(e) => setFolder(e.target.value)} disabled={busy} />
              <Button onClick={loadMaterials} disabled={busy}>加载素材</Button>
            </Space>
            {required && <Typography.Text type="warning" style={{ fontSize: 12 }}>必需素材：{required}</Typography.Text>}
            {materials.length > 0 && (
              <Space wrap size={4}>
                {materials.map((m, i) => <Tag key={m.path} color="geekblue">[{i + 1}] {m.name}</Tag>)}
              </Space>
            )}
            <Button type="primary" size="large" icon={<PlayCircleOutlined />} loading={busy && stage < 0} onClick={start} disabled={!topic.trim()}>
              开始生成
            </Button>
          </Space>
        </Card>
      )}

      {stage === 0 && (
        <Card size="small" title="大纲确认（可编辑）" style={{ marginBottom: 16 }}>
          <Input.TextArea rows={12} value={outline} onChange={(e) => setOutline(e.target.value)} style={{ fontFamily: 'Consolas, monospace', marginBottom: 12 }} />
          <Button type="primary" icon={<CheckCircleOutlined />} loading={busy} onClick={confirmOutline}>确认大纲，逐章生成</Button>
        </Card>
      )}

      {stage >= 1 && (
        <Card size="small" style={{ marginBottom: 16 }}>
          <Space direction="vertical" style={{ width: '100%' }}>
            {stage === 1 && (
              <Space>
                <Spin />
                <Text>正在生成：{progress.title}（{progress.done}/{progress.total}）</Text>
              </Space>
            )}
            {stage >= 2 && <Alert type={review.trim() === '通过' ? 'success' : 'warning'} showIcon message="Reviewer 一致性检查" description={<pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>{review}</pre>} />}
            {stage === 3 && (
              <>
                <Divider style={{ margin: '8px 0' }} />
                <Paragraph style={{ maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 13, background: '#fafafa', padding: 12, borderRadius: 8 }}>
                  {assembled}
                </Paragraph>
                <Space>
                  <Button type="primary" icon={<ExportOutlined />} loading={busy} onClick={exportDocx}>导出 DOCX</Button>
                  {outPath && <Text type="success" copyable style={{ fontSize: 12 }}>{outPath}</Text>}
                </Space>
              </>
            )}
          </Space>
        </Card>
      )}

      <Card size="small" title="进度日志">
        <div style={{ maxHeight: 160, overflow: 'auto', fontSize: 12, color: '#6b7280' }}>
          {log.length ? log.map((l, i) => <div key={i}>· {l}</div>) : <Text type="secondary">等待开始</Text>}
        </div>
      </Card>
    </div>
  );
}
