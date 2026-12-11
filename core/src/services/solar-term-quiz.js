function toPositiveInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function toOptionIndex(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : Number.NaN;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return Number.NaN;
}

function pickSolarQuizTargets(events) {
  const targets = [];
  const skipped = [];
  for (const event of Array.isArray(events) ? events : []) {
    const id = toPositiveInt(event?.id);
    if (id <= 0) continue;
    const name = String(event?.name || `节令${id}`);
    if (event?.canAnswer !== true) continue;

    const options = Array.isArray(event?.options) ? event.options : [];
    const question = String(event?.question || '');
    if (!question || options.length === 0) {
      skipped.push({ id: String(id), name, reason: '题库缺少题目或选项' });
      continue;
    }

    const rawAnswerIndex = event?.answerIndex;
    const answerIndex = typeof rawAnswerIndex === 'number' ? rawAnswerIndex : Number.NaN;
    if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= options.length) {
      skipped.push({ id: String(id), name, reason: '题库缺少可用答案' });
      continue;
    }

    const wrongOptions = (Array.isArray(event?.wrongOptions) ? event.wrongOptions : [])
      .map(toOptionIndex)
      .filter(value => Number.isInteger(value));
    if (wrongOptions.includes(answerIndex)) {
      skipped.push({ id: String(id), name, reason: '题库答案已被服务端标记为错选项' });
      continue;
    }

    targets.push({ id, name, question, optionIndex: answerIndex });
  }
  return { targets, skipped };
}

function buildSolarQuizView(event) {
  const question = String(event?.question || '').trim();
  const options = (Array.isArray(event?.options) ? event.options : [])
    .map(value => String(value ?? '').trim())
    .filter(value => value.length > 0);
  if (!question || options.length === 0) return null;
  return {
    question,
    options,
    answerable: event?.canAnswer === true,
    answered: event?.quizClaimed === true,
    wrongToday: event?.quizWrongToday === true,
    wrongOptions: (Array.isArray(event?.wrongOptions) ? event.wrongOptions : [])
      .map(toOptionIndex)
      .filter(value => Number.isInteger(value) && value >= 0 && value < options.length),
  };
}

function normalizeSolarAnswerInput(input) {
  const rawTermId = Number(input?.termId);
  const termId = Number.isSafeInteger(rawTermId) && rawTermId > 0 ? rawTermId : 0;
  const optionIndex = typeof input?.optionIndex === 'number' ? input.optionIndex : Number.NaN;
  const expectedQuestion = typeof input?.expectedQuestion === 'string' ? input.expectedQuestion.trim() : '';
  const base = { termId, optionIndex: Number.isFinite(optionIndex) ? optionIndex : -1, expectedQuestion };
  if (termId <= 0) return { ...base, ok: false, reason: '节令编号无效' };
  if (!Number.isInteger(optionIndex) || optionIndex < 0) return { ...base, ok: false, reason: '请选择一个有效答案' };
  if (!expectedQuestion) return { ...base, ok: false, reason: '题目上下文缺失，请刷新后重新答题' };
  return { ...base, ok: true };
}

module.exports = {
  pickSolarQuizTargets,
  buildSolarQuizView,
  normalizeSolarAnswerInput,
};
