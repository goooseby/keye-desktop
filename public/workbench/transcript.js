'use strict';

function openTranscriptTool(call, rows, connected) {
  const title = '语音识别';
  if (!rows.length) {
    const message = connected ? '请先扫描课表。' : '请先连接学校平台并扫描课表。';
    showDialog(title, `<p>${message}</p>`, button('关闭', 'close-dialog', '', 'button'));
    return;
  }

  const courses = new Map();
  for (const row of rows) {
    const id = String(row.groupId);
    if (!courses.has(id)) courses.set(id, { name: row.name, rows: [] });
    courses.get(id).rows.push(row);
  }
  const options = [...courses].map(([id, course]) =>
    `<option value="${escapeHtml(id)}">${escapeHtml(course.name)}（${course.rows.length} 节）</option>`
  ).join('');
  showDialog(title, `<div class="transcript-tool">
    <label>课程<select id="transcript-course"><option value="">全部课程（${rows.length} 节）</option>${options}</select></label>
    <label>导出方式<select id="transcript-mode"><option value="course">每门课一份文件</option><option value="single">全部合成一份文件</option><option value="lesson">每节课一份文件</option></select></label>
    <p class="transcript-status" role="status"></p>
    <details class="transcript-errors" hidden><summary>获取失败的课次</summary><ul></ul></details>
  </div>`, '<button id="transcript-fetch" class="primary">获取文字</button><button id="transcript-save" class="button" disabled>导出 Markdown</button>');

  const course = dialog.querySelector('#transcript-course');
  const mode = dialog.querySelector('#transcript-mode');
  const status = dialog.querySelector('.transcript-status');
  const failures = dialog.querySelector('.transcript-errors');
  const fetchButton = dialog.querySelector('#transcript-fetch');
  const saveButton = dialog.querySelector('#transcript-save');
  const results = new Map();
  const current = () => dialog.open && dialog.contains(course);
  let busy = false;
  const ready = () => [...results.values()].filter(entry => entry.text);

  function updateControls() {
    course.disabled = busy;
    mode.disabled = busy;
    fetchButton.disabled = busy;
    saveButton.disabled = busy || !ready().length;
    fetchButton.className = saveButton.disabled ? 'primary' : 'button';
    saveButton.className = saveButton.disabled ? 'button' : 'primary';
    fetchButton.textContent = [...results.values()].some(entry => entry.error) ? '重试失败课次' : '获取文字';
  }

  course.addEventListener('change', () => {
    results.clear();
    failures.hidden = true;
    status.textContent = '';
    updateControls();
  });

  fetchButton.addEventListener('click', async () => {
    const chosen = course.value ? courses.get(course.value).rows : rows;
    const failed = chosen.filter(row => results.get(row.id)?.error);
    const pending = failed.length ? failed : chosen;
    let next = 0;
    let completed = 0;
    busy = true;
    failures.hidden = true;
    updateControls();
    const progress = () => { status.textContent = `正在获取… ${completed} / ${pending.length} 节`; };
    progress();
    async function worker() {
      while (current() && next < pending.length) {
        const row = pending[next++];
        try {
          const text = await call('fetchTranscript', { id: row.id });
          results.set(row.id, { courseId: String(row.groupId), course: row.name, day: row.date, number: String(row.sub_id), text });
        } catch (error) {
          results.set(row.id, { row, error: error?.message || String(error) });
        }
        if (current()) { completed++; progress(); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
    if (!current()) return;
    busy = false;
    const problems = [...results.values()].filter(entry => entry.error);
    const empty = results.size - ready().length - problems.length;
    status.textContent = [`已获取 ${ready().length} 节`, empty && `${empty} 节暂无转写`, problems.length && `${problems.length} 节失败`].filter(Boolean).join(' · ');
    failures.hidden = !problems.length;
    failures.querySelector('ul').replaceChildren(...problems.map(({ row, error }) => {
      const item = document.createElement('li');
      item.textContent = `${row.name} · ${row.date} · ${row.title} · ${error}`;
      return item;
    }));
    updateControls();
    (saveButton.disabled ? fetchButton : saveButton).focus();
  });

  saveButton.addEventListener('click', async () => {
    busy = true;
    updateControls();
    try {
      const result = await call('exportTranscripts', { mode: mode.value, lessons: ready() });
      if (result && current()) {
        const written = result.files ? `已导出 ${result.files} 份` : '无需写入新文件';
        const skipped = result.skipped ? ` · 跳过 ${result.skipped} 份相同文件` : '';
        status.textContent = `${written}${skipped} · ${result.path}`;
      }
    } catch (error) {
      if (current()) status.textContent = error?.message || String(error);
    } finally {
      busy = false;
      if (current()) { updateControls(); saveButton.focus(); }
    }
  });

  dialog.addEventListener('close', () => results.clear(), { once: true });
}
