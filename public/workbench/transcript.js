'use strict';

function openTranscriptTool(call, rows, connected) {
  const title = '语音识别';
  if (!rows.length) {
    const message = connected ? '请先扫描课表。' : '请先连接学校平台并扫描课表。';
    showDialog(title, `<p>${message}</p>`, button('关闭', 'close-dialog', '', 'button'));
    return;
  }

  const options = rows.slice().reverse().map(row =>
    `<option value="${escapeHtml(row.id)}">${escapeHtml(row.date)} · ${escapeHtml(row.title)} · ${escapeHtml(row.name)}</option>`
  ).join('');
  showDialog(title, `<div class="transcript-tool">
    <label>课次<select id="transcript-lesson"><option value="">选择课次</option>${options}</select></label>
    <p class="transcript-status" role="status"></p>
    <textarea class="transcript-preview" aria-label="语音识别原文" readonly hidden></textarea>
  </div>`, '<button id="transcript-fetch" class="primary" disabled>获取文字</button><button id="transcript-save" class="button" disabled>导出 TXT</button>');

  const lesson = dialog.querySelector('#transcript-lesson');
  const status = dialog.querySelector('.transcript-status');
  const preview = dialog.querySelector('.transcript-preview');
  const fetchButton = dialog.querySelector('#transcript-fetch');
  const saveButton = dialog.querySelector('#transcript-save');
  let transcript = null;
  let busy = false;
  const isCurrent = () => dialog.open && dialog.contains(lesson);

  function updateControls() {
    lesson.disabled = busy;
    fetchButton.disabled = busy || !lesson.value;
    saveButton.disabled = busy || !transcript;
    fetchButton.className = transcript ? 'button' : 'primary';
    saveButton.className = transcript ? 'primary' : 'button';
  }

  function clearPreview() {
    transcript = null;
    preview.value = '';
    preview.hidden = true;
  }

  lesson.addEventListener('change', () => {
    clearPreview();
    status.textContent = '';
    updateControls();
  });
  fetchButton.addEventListener('click', async () => {
    clearPreview();
    busy = true;
    updateControls();
    status.textContent = '正在获取语音识别文字…';
    try {
      const result = await call('fetchTranscript', { id: lesson.value });
      if (!isCurrent()) return;
      transcript = result;
      preview.value = transcript.text;
      preview.hidden = false;
      status.textContent = `已获取 ${transcript.segments} 条原文片段。`;
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      busy = false;
      updateControls();
      if (isCurrent()) (transcript ? saveButton : fetchButton).focus();
    }
  });
  saveButton.addEventListener('click', async () => {
    busy = true;
    updateControls();
    const previousStatus = status.textContent;

    try {
      const saved = await call('saveTranscript', { name: transcript.name, text: transcript.text });
      status.textContent = saved ? 'TXT 已导出。' : previousStatus;
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      busy = false;
      updateControls();
      if (isCurrent()) saveButton.focus();
    }
  });
  dialog.addEventListener('close', () => {
    if (isCurrent()) return;
    clearPreview();
  }, { once: true });
}
