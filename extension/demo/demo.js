import { CARDS } from './cards.js';
import {REFERENCE_EXAMPLE,RUBRIC_EXAMPLES} from '../lib/grading-examples.js';
globalThis.__yueI18n?.observe(document.documentElement);

const STATE_KEY = 'yue-demo-v1';
const MAX_SCORE = 6, STEP = .5;
const QUESTION_NUMBER = '37';
const TEST_CARD_SRC = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="820"><rect width="100%" height="100%" fill="#fff"/><text x="50%" y="50%" fill="#111" font-size="150" font-family="Microsoft YaHei, Arial, sans-serif" text-anchor="middle" dominant-baseline="middle">换题测试</text></svg>');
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
const image = $('#answer-image'), submit = $('#submit-button');
let input = $('#score-input');

// —— 模拟测试 ——
let activeTest = null, testNotice = '', hiddenQuestion = null;
function questionNodes() { return [$('.task-info > span:first-child'), $('.score-board-title')].filter(Boolean); }
function setQuestionLabel(label) {
  const info = $('.task-info > span:first-child'), title = $('.score-board-title');
  if (info) info.textContent = label === '' ? '' : `题块:${label}`;
  if (title) title.textContent = label === '' ? '' : `题号：${label}`;
}
function hideQuestion() {
  if (hiddenQuestion) return;
  hiddenQuestion = questionNodes().map(node => ({ node, parent: node.parentNode, next: node.nextSibling }));
  for (const item of hiddenQuestion) item.node.remove();
}
function restoreQuestion() {
  if (hiddenQuestion) {
    for (const item of [...hiddenQuestion].reverse()) item.parent.insertBefore(item.node, item.next);
    hiddenQuestion = null;
  }
  setQuestionLabel(QUESTION_NUMBER);
}
function activeTestDef() {
  return activeTest?.started && index >= activeTest.from && index < activeTest.from + activeTest.def.cards ? activeTest.def : null;
}
const TEST_DEFS = [
  { id: 'question-change', title: '换题测试', cards: 2, question: '换题测试', placeholder: true,
    desc: '从点击后的下一份开始，连续两份题号变成「换题测试」，答题卡图片换成写着「换题测试」的图；两份之后恢复正常。' },
  { id: 'question-empty', title: '题号为空测试', cards: 1, question: '',
    desc: '从下一份开始，题号区域文字变为空（持续一份），之后恢复。' },
  { id: 'question-disappear', title: '题号控件消失测试', cards: 1, question: 'hide',
    desc: '从下一份开始，题号区域从页面移除（持续一份），之后恢复。' },
  { id: 'page-crash', title: '页面崩溃测试', cards: 1,
    desc: '从下一份开始，页面先显示「页面已崩溃」遮罩，随后主线程卡死约 45 秒，模拟页面瞬间卡顿崩溃；之后页面恢复。',
    onReady(t) {
      const overlay = document.createElement('div');
      overlay.className = 'test-crash-overlay';
      overlay.innerHTML = '<strong>页面已崩溃</strong><span>页面无响应约 45 秒</span>';
      document.body.append(overlay);
      t.overlay = overlay;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const end = Date.now() + 45000;
        while (Date.now() < end) { /* 阻塞主线程，模拟页面崩溃 */ }
        finishTest();
      }));
    },
    cleanup(t) { t.overlay?.remove(); } },
  { id: 'page-refresh', title: '页面刷新测试', cards: 1,
    desc: '下一份答题卡就绪后立即刷新整个页面。',
    onReady() { setTimeout(() => location.reload(), 150); } },
  { id: 'image-load-fail', title: '答题图片加载失败测试', cards: 1, src: 'cards/__missing__.jpg',
    desc: '下一份的答题图片地址指向不存在的文件，页面显示「原图加载失败」。' },
  { id: 'image-hidden', title: '答题图片不可见测试', cards: 1,
    desc: '下一份答题图片加载完成后被设为不可见，模拟答题区域被隐藏。',
    onReady() { image.style.visibility = 'hidden'; },
    cleanup() { image.style.visibility = ''; } },
  { id: 'image-change', title: '图片中途变化测试', cards: 1,
    desc: '下一份答题图片就绪约 2 秒后自动换成另一张图，模拟读取或评分期间图片发生变化。',
    onReady(t) {
      t.timer = setTimeout(() => {
        image.src = CARDS[(index + 1) % CARDS.length].file;
        image.alt = `第 37 题 · 第 ${index + 1} 份学生答题卡原图（已变化）`;
      }, 2000);
    },
    cleanup(t) { clearTimeout(t.timer); } },
  { id: 'duplicate-image', title: '重复答题图片测试', cards: 1,
    src: cardIndex => { const last = records.at(-1); return last && CARDS[last.index] ? CARDS[last.index].file : CARDS[Math.max(0, cardIndex - 1)].file; },
    desc: '下一份继续使用上一份已提交答卷的图片（相同图片），模拟平台不换卷。' },
  { id: 'no-next', title: '不换卷等待超时测试', cards: 1,
    desc: '下一份提交后页面一直停留在「正在获取下一份答卷…」，不会出现新的答题卡，直到「等待下一题」超时。' },
  { id: 'fill-cleared', title: '分数框不接受填分测试', cards: 1,
    desc: '下一份第一次被填入分数后，页面立即把分数清空。',
    onInput(t) { if (t.fired) return; t.fired = true; setTimeout(() => { input.value = ''; displayScore(); }, 50); } },
  { id: 'fill-changed', title: '填分后被改分测试', cards: 1,
    desc: '下一份第一次填分后，页面把分数改成另一个值（6 或 5），模拟提交前分数被改或页面不接受填入的分数。',
    onInput(t) {
      if (t.fired) return; t.fired = true;
      setTimeout(() => {
        const next = Number(input.value) === MAX_SCORE ? 5 : MAX_SCORE;
        input.focus(); input.select?.();
        let typed = false;
        try { typed = document.execCommand && document.execCommand('insertText', false, String(next)); } catch {}
        if (!typed || Number(input.value) !== next) { input.value = String(next); input.dispatchEvent(new Event('input', { bubbles: true })); }
        displayScore();
      }, 50);
    } },
  { id: 'score-replaced', title: '分数框被替换测试', cards: 1,
    desc: '下一份填分后，分数输入框节点被一个同 id 的克隆节点替换，模拟页面重新渲染控件。',
    onInput(t) {
      if (t.fired) return; t.fired = true;
      setTimeout(() => {
        const old = input, replacement = old.cloneNode(false);
        replacement.value = old.value;
        old.replaceWith(replacement); input = replacement; bindInput(input); displayScore();
      }, 50);
    } },
  { id: 'score-disabled', title: '分数框不可用测试', cards: 1,
    desc: '下一份开始时分数输入框处于禁用状态。',
    onReady() { input.disabled = true; }, cleanup() { input.disabled = false; } },
  { id: 'score-type', title: '分数框类型变化测试', cards: 1,
    desc: '下一份开始时分数输入框的 type 从 number 改为 text。',
    onReady() { input.type = 'text'; }, cleanup() { input.type = 'number'; } },
  { id: 'submit-disabled', title: '提交按钮不可用测试', cards: 1,
    desc: '下一份开始时提交按钮处于禁用状态。',
    onReady() { submit.disabled = true; }, cleanup() { submit.disabled = false; } },
  { id: 'dom-duplicate', title: '控件定位不唯一测试', cards: 1,
    desc: '下一份开始时在分数框旁边插入一个同 id 的隐藏克隆节点，使 DOM 定位不唯一。',
    onReady(t) {
      const decoy = input.cloneNode(true);
      decoy.hidden = true; decoy.tabIndex = -1; decoy.setAttribute('aria-hidden', 'true');
      input.after(decoy); t.decoy = decoy;
    },
    cleanup(t) { t.decoy?.remove(); } },
  { id: 'leave-page', title: '离开原阅卷页面测试', cards: 1,
    desc: '下一份答题卡就绪后把页面跳转到 about:blank，离开模拟阅卷页面；需要重新打开模拟页。',
    onReady() { setTimeout(() => { location.href = 'about:blank'; }, 150); } },
];
function renderTests() {
  const box = $('#tests-content'); if (!box) return;
  box.replaceChildren();
  if (activeTest) {
    const status = document.createElement('div'); status.className = 'test-current';
    const info = document.createElement('span');
    info.textContent = activeTest.started ? `正在测试：${activeTest.def.title}` : `已安排测试：${activeTest.def.title}（提交当前答卷后从第 ${activeTest.from + 1} 份开始）`;
    const stop = document.createElement('button'); stop.type = 'button'; stop.dataset.action = 'stop-test'; stop.className = 'test-stop'; stop.textContent = '结束当前测试';
    status.append(info, stop); box.append(status);
  }
  if (testNotice) { const notice = document.createElement('p'); notice.className = 'test-notice'; notice.textContent = testNotice; box.append(notice); }
  for (const def of TEST_DEFS) {
    const item = document.createElement('article'); item.className = 'test-item';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'test-run'; button.dataset.action = 'run-test'; button.dataset.testId = def.id;
    button.textContent = activeTest?.def.id === def.id ? '测试中…' : def.title;
    button.disabled = Boolean(activeTest);
    const desc = document.createElement('p'); desc.className = 'test-desc'; desc.textContent = def.desc;
    item.append(button, desc); box.append(item);
  }
}
function startTest(id) {
  if (activeTest) return;
  const def = TEST_DEFS.find(item => item.id === id); if (!def) return;
  const from = index + 1;
  if (from >= CARDS.length) { testNotice = '当前已经是最后一份，没有下一份可用于测试。请刷新页面重置模拟进度后再试。'; renderTests(); return; }
  testNotice = '';
  activeTest = { def, from, started: false, fired: false };
  renderTests();
}
function enterTestCard() {
  const def = activeTest.def;
  if (def.question === 'hide') hideQuestion();
  else if ('question' in def) setQuestionLabel(def.question);
  def.onEnter?.(activeTest);
  renderTests();
}
function finishTest() {
  if (!activeTest) return;
  const def = activeTest.def;
  try {
    if ('question' in def) restoreQuestion();
    def.cleanup?.(activeTest);
  } catch {}
  activeTest = null;
  renderTests();
}
function bindInput(node) {
  node.addEventListener('input', displayScore);
  node.addEventListener('change', displayScore);
  node.addEventListener('input', () => {
    const def = activeTestDef();
    if (def) def.onInput?.(activeTest);
  });
}
bindInput(input);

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
  if (activeTest) {
    if (!activeTest.started) { if (index === activeTest.from) { activeTest.started = true; enterTestCard(); } }
    else if (index >= activeTest.from + activeTest.def.cards) finishTest();
  }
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
  const testDef = activeTestDef();
  const source = testDef?.placeholder ? TEST_CARD_SRC : typeof testDef?.src === 'function' ? testDef.src(index, activeTest) : testDef?.src || CARDS[index].file;
  image.alt = testDef?.placeholder ? '换题测试' : `第 37 题 · 第 ${index + 1} 份学生答题卡原图`;
  image.src = source;
}
image.addEventListener('load', () => {
  if (phase !== 'loading') return;
  imageReady = true; $('#image-status').hidden = true;
  setPhase('ready'); submit.textContent = '提交';
  input.disabled = submit.disabled = index >= CARDS.length;
  const testDef = activeTestDef();
  testDef?.onReady?.(activeTest);
});
image.addEventListener('error', () => {
  setPhase('error'); submit.textContent = '加载失败';
  imageReady = false; input.disabled = submit.disabled = true;
  $('#image-status').hidden = false; $('#image-status').textContent = '原图加载失败，请刷新页面重试。';
});
submit.addEventListener('click', async () => {
  if (phase !== 'ready' || !imageReady || index >= CARDS.length) return;
  const value = scoreValue();
  if (value === null) { $('#score-error').textContent = '请先输入有效分数（0～6 分，步长 0.5）。'; $('#score-error').hidden = false; input.focus(); return; }
  const testDef = activeTestDef();
  imageReady = false; setPhase('submitting');
  input.disabled = submit.disabled = true; submit.textContent = '提交中…';
  $('#page-message').textContent = '正在提交本份评分…';
  // Submission acceptance and fetching the following answer are separate stages.
  await wait(networkDelay(600, 1400));
  records.push({ id: crypto.randomUUID(), index, cardId: CARDS[index].id, score: value, at: Date.now() });
  index++; save();
  if (testDef?.id === 'no-next') {
    setPhase('loading'); submit.textContent = '加载中…';
    $('#image-status').hidden = false; $('#image-status').textContent = '正在获取下一份答卷…';
    $('#page-message').textContent = '上一份已提交。正在获取下一份答卷…';
    return;
  }
  await renderCard(`上一份已提交：${value} 分。当前第 ${Math.min(index + 1, CARDS.length)} / ${CARDS.length} 份。`, networkDelay(800, 2000));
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
  if (action === 'tests') { renderTests(); $('#tests-dialog').showModal(); }
  if (action === 'run-test') startTest(target.dataset.testId);
  if (action === 'stop-test') location.reload();
});
renderTests();
renderCard();
