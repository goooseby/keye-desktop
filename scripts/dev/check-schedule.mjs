// Run manually against a connected development workbench. Keep course data inside the WebView.
import { evaluate } from './cdp.mjs';

async function compare(start, weeks) {
  const call = (command, data = {}) => window.__TAURI_INTERNALS__.invoke('request', { command, data });
  const before = await call('snapshot');
  if (!before.loggedIn || before.scanning) throw Error('请登录并等待自动扫描结束。');
  const original = { start: ui.scanStart, end: ui.scanEnd };
  const date = n => new Date(Date.parse(start) + n * 86400000).toISOString().slice(0, 10);
  const report = [];
  const keys = rows => rows.map(r => r.day + '/' + r.id).sort();
  const same = (a, b) => JSON.stringify(keys(a)) === JSON.stringify(keys(b));
  async function scan(first, last, main = false) {
    const range = { start: date(first), end: date(last) };
    let rows;
    if (main) {
      await call('scan', range);
      rows = (await call('snapshot')).courses;
    } else rows = await call('scanTranscriptSchedule', range);
    report.push([main ? '课件' : '转写', range.start, range.end, rows.length]);
    if (rows.some(r => !r.id || !r.course_id || !r.sub_id) || new Set(rows.map(r => r.id)).size !== rows.length ||
        rows.some((r, i) => !r.day || r.day < range.start || r.day > range.end || (i && r.day < rows[i-1].day))) {
      throw Error('课次重复、越界或顺序异常');
    }
    return rows;
  }
  try {
    const split = [];
    let empty = null;
    for (let i = 0; i < weeks; i++) {
      const rows = await scan(i*7, i*7+6);
      if (!rows.length) empty ??= i*7;
      split.push(...rows);
    }
    if (empty !== null && weeks > 1 && (await scan(empty, empty+6, true)).length) {
      throw Error('空周结果不一致');
    }
    const all = await scan(0, weeks*7-1, true);
    if (!same(split, all)) throw Error('分周与整段结果不一致');
    if (all.length) {
      const day = all[0].day;
      const offset = (Date.parse(day) - Date.parse(start)) / 86400000;
      if (!same(await scan(offset, offset), all.filter(r => r.day === day))) throw Error('单日结果不一致');
      if (!same(await scan(offset, offset+7), await scan(offset, offset+7, true))) throw Error('跨段结果不一致');
    }
    report.push('通过');
  } catch (error) {
    report.push('失败', String(error).split('http')[0].slice(0, 60));
  } finally {
    if (ui.scanStart === original.start && ui.scanEnd === original.end && ui.connected) {
      try { await call('scan', original); } catch { report.push('原范围恢复失败'); }
    }
  }
  return JSON.stringify(report);
}

const [start, count] = process.argv.slice(2);
const weeks = Number(count);
if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isFinite(Date.parse(start)) ||
    new Date(start).toISOString().slice(0,10) !== start || !Number.isInteger(weeks) || weeks < 1 || weeks > 8) {
  throw Error('请输入起始日期 YYYY-MM-DD 和周数 1–8');
}
const result = await evaluate(`(${compare})(${JSON.stringify(start)}, ${weeks})`);
console.log(result);
if (result.at(-1) !== '通过') process.exitCode = 1;
