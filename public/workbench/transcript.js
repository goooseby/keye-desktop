'use strict';

function openTranscriptTool(call, { start, end, rows, connected, scan }) {
  const modeOption = (value, label, checked = false) =>
    `<label><input type="radio" name="transcript-mode" value="${value}" ${checked ? 'checked' : ''}><span>${label}</span></label>`;
  showDialog('语音识别', `<div class="transcript-tool">
    <section class="transcript-dates">
      <div class="transcript-date-heading">
        <h3>${icon('range')}<span>日期范围</span></h3>
        <button type="button" class="transcript-reset-dates" hidden>恢复日期</button>
      </div>
      <div class="transcript-date-fields">
        <input id="transcript-start" type="date" value="${escapeHtml(start)}" aria-label="开始日期">
        <span aria-hidden="true">至</span>
        <input id="transcript-end" type="date" value="${escapeHtml(end)}" aria-label="结束日期">
      </div>
    </section>
    <section class="transcript-course-section" hidden>
      <h3 id="transcript-course-label">课程</h3>
      <details class="transcript-courses">
        <summary ${rows?.length ? 'autofocus' : ''} aria-labelledby="transcript-course-label transcript-selection transcript-count">${icon('folder')}<span id="transcript-selection"></span><span id="transcript-count" class="transcript-count"></span>${icon('down')}</summary>
        <div class="transcript-course-list"></div>
      </details>
    </section>
    <fieldset class="transcript-modes" hidden>
      <legend>导出为 Markdown</legend>
      <div class="transcript-mode-options">
        ${modeOption('course', '每门课一份', true)}
        ${modeOption('lesson', '每节课一份')}
        ${modeOption('single', '合为一份')}
      </div>
    </fieldset>
    <div class="transcript-feedback">
      <p class="transcript-status" role="status"></p>
      <p class="transcript-output" hidden></p>
      <progress hidden aria-label="获取进度"></progress>
      <details class="transcript-errors" hidden><summary>查看失败课次</summary><ul></ul></details>
    </div>
  </div>`, `<button id="transcript-fetch" type="button" class="primary"></button>
    <button id="transcript-save" type="button" class="primary" hidden></button>`);

  const tool = dialog.querySelector('.transcript-tool');
  const find = selector => tool.querySelector(selector);
  const startInput = find('#transcript-start');
  const endInput = find('#transcript-end');
  const courseSection = find('.transcript-course-section');
  const picker = find('.transcript-courses');
  const courseList = find('.transcript-course-list');
  const modes = find('.transcript-modes');
  const status = find('.transcript-status');
  const output = find('.transcript-output');
  const progress = find('progress');
  const failures = find('.transcript-errors');
  const fetchButton = dialog.querySelector('#transcript-fetch');
  const saveButton = dialog.querySelector('#transcript-save');
  const results = new Map();
  const courses = new Map();
  const range = () => `${startInput.value}:${endInput.value}`;
  const current = () => dialog.open && dialog.contains(tool);
  let loadedRange = rows ? range() : null;
  let selection = '';
  let busy = false;
  let message = '';
  let tone = '';
  let outputPath = '';

  const chosen = () => selection ? courses.get(selection).rows : rows || [];
  const entries = () => chosen().map(row => results.get(row.id)).filter(Boolean);
  const ready = () => entries().filter(entry => entry.text);
  const matched = () => loadedRange === range();
  function dateError() {
    if (!startInput.value || !endInput.value) return '请填写开始和结束日期。';
    if (startInput.value > endInput.value) return '开始日期不能晚于结束日期。';
    if (endInput.valueAsNumber - startInput.valueAsNumber > 120 * 86400000) return '起止日期最多相差 120 天。';
    return '';
  }

  function groupCourses() {
    courses.clear();
    for (const row of rows || []) {
      const id = String(row.groupId);
      if (!courses.has(id)) courses.set(id, { name: row.name, rows: [] });
      courses.get(id).rows.push(row);
    }
    if (!courses.has(selection)) selection = '';
    courseList.innerHTML = [['', { name: '全部课程', rows }], ...courses].map(([id, course]) =>
      `<button type="button" data-course="${escapeHtml(id)}" aria-pressed="${id === selection}">
        <span>${escapeHtml(course.name)}</span><span class="transcript-count">${course.rows.length} 节</span>${icon('check')}
      </button>`).join('');
  }

  function render() {
    const available = matched() && !!rows?.length;
    const lessonCount = available ? chosen().length : 0;
    const completed = available ? entries() : [];
    const textCount = completed.filter(entry => entry.text).length;
    const problems = completed.filter(entry => entry.error);
    const remaining = lessonCount - completed.length;
    const complete = available && remaining === 0;
    const exportable = complete && textCount > 0;
    const invalidDates = dateError();
    startInput.disabled = endInput.disabled = busy;
    startInput.setAttribute('aria-invalid', String(!startInput.value));
    endInput.setAttribute('aria-invalid', String(!!invalidDates && !!startInput.value));
    find('.transcript-reset-dates').hidden = !loadedRange || matched() || busy;
    courseSection.hidden = !available;
    modes.hidden = !available;
    modes.disabled = busy;
    picker.inert = busy;
    if (busy || !available) picker.open = false;
    if (available) {
      find('#transcript-selection').textContent = courses.get(selection)?.name || '全部课程';
      find('#transcript-count').textContent = `${chosen().length} 节`;
      for (const option of courseList.querySelectorAll('button')) {
        option.setAttribute('aria-pressed', String(option.dataset.course === selection));
      }
    }

    fetchButton.disabled = busy || (connected && !!invalidDates);
    fetchButton.hidden = exportable && !problems.length;
    fetchButton.className = exportable ? 'button' : 'primary';
    const action = !connected ? '连接平台' : !available ? '查找课次' : !complete ? '获取文字' : problems.length ? '重试失败课次' : '重新获取';
    fetchButton.textContent = action;
    saveButton.hidden = !exportable;
    saveButton.disabled = busy;
    saveButton.innerHTML = icon('download') + (problems.length ? '导出已获取文字' : '选择目录并导出');
    failures.hidden = busy || !problems.length;
    failures.querySelector('ul').replaceChildren(...problems.map(({ row, error }) => {
      const item = document.createElement('li');
      item.textContent = `${row.name} · ${row.date} · ${row.title} · ${error}`;
      return item;
    }));
    const empty = completed.length - textCount - problems.length;
    const summary = [textCount && `已获取 ${textCount} 节`, empty && `${empty} 节暂无转写`, problems.length && `${problems.length} 节失败`, remaining && completed.length && `${remaining} 节待获取`].filter(Boolean).join(' · ');
    status.dataset.tone = tone || (problems.length ? 'warning' : textCount ? 'success' : '');
    status.textContent = message || (!connected ? '连接学校平台后即可查找课次。'
      : invalidDates ? invalidDates
      : !matched() ? ''
      : !rows.length ? '这段日期内没有课次。试试调整日期范围。'
      : summary);
    output.hidden = !outputPath;
    output.textContent = outputPath;
  }

  function resetFeedback() {
    message = '';
    tone = '';
    outputPath = '';
    failures.open = false;
  }

  for (const input of [startInput, endInput]) {
    input.addEventListener('input', () => { resetFeedback(); render(); });
  }
  tool.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.matches('input')) event.stopPropagation();
    if (event.key !== 'Escape' || !picker.open) return;
    event.preventDefault();
    event.stopPropagation();
    picker.open = false;
    picker.querySelector('summary').focus();
  });
  find('.transcript-reset-dates').addEventListener('click', () => {
    [startInput.value, endInput.value] = loadedRange.split(':');
    resetFeedback();
    render();
    startInput.focus();
  });
  courseList.addEventListener('click', event => {
    const option = event.target.closest('[data-course]');
    if (!option) return;
    selection = option.dataset.course;
    resetFeedback();
    picker.open = false;
    render();
    picker.querySelector('summary').focus();
  });

  async function findLessons() {
    busy = true;
    message = '正在查找课次…';
    render();
    try {
      const found = await scan({ start: startInput.value, end: endInput.value });
      if (!current()) return;
      rows = found;
      loadedRange = range();
      results.clear();
      groupCourses();
      resetFeedback();
    } catch (error) {
      message = error?.message || String(error);
      tone = 'warning';
    } finally {
      busy = false;
      if (current()) {
        render();
        (rows?.length && matched() ? picker.querySelector('summary') : fetchButton).focus();
      }
    }
  }

  fetchButton.addEventListener('click', async () => {
    if (!connected) {
      dialog.close();
      dispatchAction('connect');
      return;
    }
    if (busy || dateError()) return;
    if (!matched() || !rows.length) {
      await findLessons();
      return;
    }
    const missing = chosen().filter(row => !results.has(row.id));
    const retry = chosen().filter(row => results.get(row.id)?.error);
    const pending = [...missing, ...retry];
    if (!pending.length) pending.push(...chosen());
    let next = 0;
    let completed = 0;
    busy = true;
    resetFeedback();
    progress.max = pending.length;
    progress.hidden = false;
    function report() {
      progress.value = completed;
      message = `正在获取文字… ${completed} / ${pending.length} 节`;
    }
    report();
    render();
    async function worker() {
      while (current() && next < pending.length) {
        const row = pending[next++];
        try {
          const text = await call('fetchTranscript', { id: row.id });
          results.set(row.id, { courseId: String(row.groupId), course: row.name, day: row.date, number: String(row.sub_id), text });
        } catch (error) {
          results.set(row.id, { row, error: error?.message || String(error) });
        }
        if (current()) {
          completed++;
          report();
          status.textContent = message;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
    if (!current()) return;
    busy = false;
    progress.hidden = true;
    resetFeedback();
    render();
    (saveButton.hidden ? fetchButton : saveButton).focus();
  });

  saveButton.addEventListener('click', async () => {
    busy = true;
    resetFeedback();
    message = '等待选择导出目录…';
    render();
    try {
      const result = await call('exportTranscripts', { mode: find('[name="transcript-mode"]:checked').value, lessons: ready() });
      if (result) {
        const written = result.files ? `已导出 ${result.files} 份` : '无需写入新文件';
        const skipped = result.skipped ? ` · 跳过 ${result.skipped} 份相同文件` : '';
        message = written + skipped;
        outputPath = result.path;
        tone = 'success';
      } else {
        resetFeedback();
      }
    } catch (error) {
      message = error?.message || String(error);
      tone = 'warning';
    } finally {
      busy = false;
      if (current()) { render(); saveButton.focus(); }
    }
  });

  if (rows) groupCourses();
  render();
}
