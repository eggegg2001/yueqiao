import { CARDS } from './cards.js';
import {REFERENCE_EXAMPLE,RUBRIC_EXAMPLES} from '../lib/grading-examples.js';

const STATE_KEY = 'yue-demo-v1';
const MAX_SCORE = 6, STEP = .5;
const $ = selector => document.querySelector(selector);
for(const [title,text] of [['参考答案',REFERENCE_EXAMPLE],...RUBRIC_EXAMPLES.map(example=>[example.title,example.text])]){
  const section=document.createElement('section'),heading=document.createElement('h3'),body=document.createElement('p');
  section.className='answer-section';heading.textContent=title;body.textContent=text;section.append(heading,body);$('#answer-content').append(section);
}
let records = [], index = 0, imageReady = false, phase = 'loading';
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const networkDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
try {
  const saved = JSON.parse(sessionStorage.getItem(STATE_KEY) || 'null');
  if (saved && Array.isArray(saved.records)) {
    records = saved.records.filter(record => Number.isInteger(record.index) && record.index >= 0 && record.index < CARDS.length && typeof record.score === 'number' && record.score >= 0 && record.score <= MAX_SCORE && Number.isFinite(record.at));
    index = Math.max(0, Math.min(CARDS.length, Number.isInteger(saved.index) ? saved.index : records.length));
  }
} catch { /* Corrupt demo-only state starts a new session. */ }
const image = $('#answer-image'), input = $('#score-input'), submit = $('#submit-button');
function setPhase(value) {
  phase = value;
  $('#grading-workspace').dataset.phase = value;
  $('#paper-stage').setAttribute('aria-busy', String(value === 'loading'));
  submit.setAttribute('aria-busy', String(value === 'submitting'));
}
function save() {
  try { sessionStorage.setItem(STATE_KEY, JSON.stringify({ index, records })); }
  catch { $('#page-message').textContent = '浏览器未能保存模拟记录，请保持本标签页打开。'; }
}
function scoreValue() {
  if (!input.value.trim() || input.validity.badInput) return null;
  const value = Number(input.value);
  return Number.isFinite(value) && value >= 0 && value <= MAX_SCORE && Math.abs(value / STEP - Math.round(value / STEP)) < 1e-7 ? value : null;
}
function displayScore() {
  const value = scoreValue();
  $('#score-overlay').textContent = value === null ? '' : String(value);
  $('#total-score').textContent = value === null ? '0' : String(value);
  const invalid = input.validity.badInput || (input.value !== '' && value === null);
  $('#score-error').hidden = !invalid;
  $('#score-error').textContent = invalid ? '请输入 0～6 分，步长为 0.5 分。' : '';
}
async function renderCard(message = '', delayMs = 0) {
  $('#graded-count').textContent = records.length;
  $('#total-count').textContent = CARDS.length;
  input.value = ''; displayScore();
  if (index >= CARDS.length) {
    imageReady = false; setPhase('completed'); submit.textContent = '已完成';
    $('#image-status').hidden = true;
    input.disabled = submit.disabled = true;
    $('#page-message').textContent = `本轮模拟阅卷已完成，共 ${records.length} 份。可点击“阅卷历史”查看记录。`;
    return;
  }
  imageReady = false; setPhase('loading'); input.disabled = submit.disabled = true;
  submit.textContent = '加载中…';
  $('#image-status').hidden = false; $('#image-status').textContent = delayMs ? '正在获取下一份答卷…' : '原图正在加载…';
  $('#page-message').textContent = message;
  // Delay the next source change even when Chrome already cached the image.
  if (delayMs) await wait(delayMs);
  image.src = CARDS[index].file; image.alt = `第 37 题 · 第 ${index + 1} 份学生答题卡原图`;
}
image.addEventListener('load', () => {
  if (phase !== 'loading') return;
  imageReady = true; $('#image-status').hidden = true;
  setPhase('ready'); submit.textContent = '提交';
  input.disabled = submit.disabled = index >= CARDS.length;
});
image.addEventListener('error', () => {
  setPhase('error'); submit.textContent = '加载失败';
  imageReady = false; input.disabled = submit.disabled = true;
  $('#image-status').hidden = false; $('#image-status').textContent = '原图加载失败，请刷新页面重试。';
});
input.addEventListener('input', displayScore);
input.addEventListener('change', displayScore);
submit.addEventListener('click', async () => {
  if (phase !== 'ready' || !imageReady || index >= CARDS.length) return;
  const value = scoreValue();
  if (value === null) { $('#score-error').textContent = '请先输入有效分数（0～6 分，步长 0.5）。'; $('#score-error').hidden = false; input.focus(); return; }
  imageReady = false; setPhase('submitting');
  input.disabled = submit.disabled = true; submit.textContent = '提交中…';
  $('#page-message').textContent = '正在提交本份评分…';
  // Submission acceptance and fetching the following answer are separate stages.
  await wait(networkDelay(600, 1400));
  records.push({ id: crypto.randomUUID(), index, cardId: CARDS[index].id, score: value, at: Date.now() });
  index++; save(); await renderCard(`上一份已提交：${value} 分。当前第 ${Math.min(index + 1, CARDS.length)} / ${CARDS.length} 份。`, networkDelay(800, 2000));
});
function showHistory() {
  const content = $('#history-content'); content.replaceChildren();
  if (!records.length) { const empty = document.createElement('p'); empty.className = 'history-empty'; empty.textContent = '暂无阅卷记录'; content.append(empty); }
  else {
    const table = document.createElement('table'); table.className = 'history-table';
    const heading = table.createTHead().insertRow();
    for (const name of ['答卷','原图','得分','提交时间']) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = name; heading.append(th); }
    const body = table.createTBody();
    for (const record of [...records].reverse()) {
      const row = body.insertRow(); row.insertCell().textContent = `第 ${record.index + 1} 份`;
      const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'history-image-button'; preview.dataset.action = 'history-image'; preview.dataset.cardIndex = record.index; preview.setAttribute('aria-label', `查看第 ${record.index + 1} 份答卷原图`);
      const thumb = document.createElement('img'); thumb.src = CARDS[record.index].file; thumb.alt = `第 ${record.index + 1} 份原图`; thumb.className = 'history-thumb'; preview.append(thumb); row.insertCell().append(preview);
      const score = row.insertCell(); score.className = 'history-score'; score.textContent = `${record.score} 分`;
      row.insertCell().textContent = new Date(record.at).toLocaleString();
    }
    content.append(table);
  }
  $('#history-dialog').showModal();
}
function showHistoryImage(cardIndex) {
  if (!Number.isInteger(cardIndex) || !CARDS[cardIndex]) return;
  const title = `第 ${cardIndex + 1} 份答卷原图`;
  $('#history-image-title').textContent = title;
  const original = $('#history-original'); original.alt = title; original.src = CARDS[cardIndex].file;
  $('#history-image-dialog').showModal();
}
$('#history-image-dialog').addEventListener('close', () => $('#history-original').removeAttribute('src'));

document.addEventListener('click', event => {
  const close = event.target.closest('[data-close]');
  if (close) { document.getElementById(close.dataset.close).close(); return; }
  const target = event.target.closest('[data-action]');
  const action = target?.dataset.action;
  if (action === 'answer') $('#answer-dialog').showModal();
  if (action === 'history') showHistory();
  if (action === 'history-image') showHistoryImage(Number(target.dataset.cardIndex));
});
renderCard();
