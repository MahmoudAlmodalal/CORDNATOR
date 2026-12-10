const jerusalem = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const DAY = 86_400_000;

function shiftDay(day, offset) {
  return new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY).toISOString().slice(0, 10);
}

// Test both sides of a clock change. A local minute can occur zero, one, or two times.
function instants(day, hour, minute) {
  const local = day + 'T' + String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  const wall = Date.parse(local + ':00Z');
  const matches = new Set();
  for (const sample of [wall - DAY, wall + DAY]) {
    const asLocal = jerusalem.format(sample).replace(' ', 'T');
    const offset = Date.parse(asLocal + ':00Z') - sample;
    const candidate = wall - offset;
    if (jerusalem.format(candidate).replace(' ', 'T') === local) {
      matches.add(new Date(candidate).toISOString());
    }
  }
  return [...matches].sort();
}

function normalize(text) {
  return text.replace(/[٠-٩]/g, n => String(n.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, n => String(n.charCodeAt(0) - 0x6f0))
    .replace(/[\u064b-\u065f\u0670ـ]/g, '').replace(/[أإآ]/g, 'ا');
}

function calendarDay(text, anchor) {
  const iso = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  const arabic = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (iso || arabic) {
    const [, year, month, day] = iso || [null, arabic[3], arabic[2], arabic[1]];
    const value = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
    const stamp = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(value) ? value : null;
  }
  if (/بعد\s+(?:بكرا|بكرة|غد)/.test(text)) return shiftDay(anchor, 2);
  if (/بكرا|بكرة|غدا/.test(text)) return shiftDay(anchor, 1);
  if (/اليوم/.test(text)) return anchor;
  const weekdays = ['الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعة', 'السبت'];
  const weekday = weekdays.findIndex(word => text.includes(word));
  if (weekday < 0) return null;
  const currentDay = new Date(anchor + 'T00:00:00Z').getUTCDay();
  return shiftDay(anchor, (weekday + 7 - currentDay) % 7);
}

function finish(draft) {
  if (draft.day && draft.period && draft.hour !== null) {
    let hour = draft.hour;
    if (draft.period === 'am') hour %= 12;
    if (draft.period === 'pm') hour = hour % 12 + 12;
    const matches = instants(draft.day, hour, draft.minute);
    if (matches.length === 1) return { dueAt: matches[0], draft: null };
    // A repeated local hour needs an explicit choice. For a skipped hour,
    // offer the same minute in the adjacent valid hours.
    const alternatives = matches.length ? matches : [
      ...instants(draft.day, hour - 1, draft.minute),
      ...instants(draft.day, hour + 1, draft.minute),
    ];
    return { dueAt: null, draft: { ...draft, alternatives, repeated: matches.length > 1 } };
  }
  return { dueAt: null, draft };
}

function startDue(anchorIso) {
  const anchor = Date.parse(anchorIso);
  if (!Number.isFinite(anchor)) return { dueAt: null, draft: null };
  const page = jerusalem.format(anchor).slice(0, 10);
  return { dueAt: null, draft: { page, day: null, hour: null, minute: 0, period: null } };
}

function enterDueTime(draft, text) {
  if (!draft?.day || draft.alternatives || draft.hour !== null || typeof text !== 'string') return null;
  const clock = normalize(text.trim()).match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!clock) return null;
  return finish({ ...draft, hour: Number(clock[1]), minute: Number(clock[2]), period: '24h' });
}

function parseDue(text, anchorIso) {
  const anchorTime = Date.parse(anchorIso);
  if (!Number.isFinite(anchorTime)) return { dueAt: null, draft: null };
  const anchor = jerusalem.format(anchorTime).slice(0, 10);
  const normalized = normalize(text);
  const day = calendarDay(normalized, anchor);
  const clock = normalized.match(/الساع[ةه]\s*(\d{1,2})(?::(\d{2}))?(?![\d:])/) ||
    normalized.match(/\b(\d{1,2}):(\d{2})\b/);
  let period = null;
  if (/صباح|فجرا/.test(normalized)) period = 'am';
  else if (/مساء|عصرا|ظهرا|ليلا/.test(normalized)) period = 'pm';
  if (!clock) {
    if (period) return finish({ page: anchor, day, hour: null, minute: 0, period });
    if (day) return finish({ page: anchor, day, hour: 23, minute: 59, period: '24h' });
    return { dueAt: null, draft: null };
  }
  const hour = Number(clock[1]);
  const minute = Number(clock[2] || 0);
  if (hour > 23 || minute > 59) return { dueAt: null, draft: null };
  if (hour === 0 || hour > 12) period = '24h';
  return finish({ page: anchor, day, hour, minute, period });
}

function duePrompt(draft) {
  if (!draft) return { text: '', options: [] };
  if (draft.alternatives) {
    const options = draft.alternatives.map((iso, i) => ({
      label: jerusalem.format(new Date(iso)) + (draft.repeated ? (i ? ' (الثانية)' : ' (الأولى)') : ''),
      value: 'dst' + i,
    }));
    return { text: 'تتغير الساعة في هذا اليوم. اختر التوقيت المقصود', options };
  }
  if (!draft.day) {
    const options = Array.from({ length: 7 }, (_, i) => {
      const day = shiftDay(draft.page, i);
      return { label: day, value: day };
    });
    options.push({ label: 'الأسبوع التالي', value: 'w' + shiftDay(draft.page, 7) });
    return { text: 'في أي يوم يحين الموعد؟', options };
  }
  if (draft.hour === null && draft.period) {
    const options = Array.from({ length: 12 }, (_, i) => {
      const hour = draft.period === 'pm' ? i + 12 : i;
      return { label: String(hour).padStart(2, '0') + ':00', value: 'h' + hour };
    });
    return { text: 'في أي ساعة يحين الموعد؟ يمكنك الرد على البطاقة بوقت دقيق مثل 17:30.', options };
  }
  return {
    text: draft.hour === null ? 'اختر الفترة أو ردّ على البطاقة بوقت دقيق مثل 17:30.' : 'في أي فترة يحين الموعد؟',
    options: [{ label: 'صباحًا', value: 'am' }, { label: 'مساءً', value: 'pm' }],
  };
}

function clarifyDue(draft, value) {
  if (!draft || !duePrompt(draft).options.some(option => option.value === value)) {
    return { dueAt: null, draft };
  }
  if (draft.alternatives) return { dueAt: draft.alternatives[Number(value.slice(3))], draft: null };
  if (value.startsWith('w')) return { dueAt: null, draft: { ...draft, page: value.slice(1) } };
  if (!draft.day) return finish({ ...draft, day: value });
  if (value.startsWith('h')) return finish({ ...draft, hour: Number(value.slice(1)), period: '24h' });
  return finish({ ...draft, period: value });
}

module.exports = { parseDue, duePrompt, clarifyDue, startDue, enterDueTime };
