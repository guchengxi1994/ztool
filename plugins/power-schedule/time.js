// 时间表达 -> 秒数 / 触发时刻。
// 把用户随口说的时间（“两小时后”“晚上 10 点”“22:00”“明天早上 8 点”）换算成
// shutdown /t 需要的秒数。纯函数、不碰系统，供工具与测试共用。

export const MAX_SECONDS = 315360000; // shutdown /t 的上限（10 年）
export const DEFAULT_SECONDS = 60; // 没说时间时的默认倒计时（/t 0 没有撤销窗口）

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_NUMBER = '[零一二两三四五六七八九十百]+';
const NUMBER = `(\\d+(?:\\.\\d+)?|${CN_NUMBER}|半)`;

/** “2”“两”“二十四”“半” -> 数值 */
function toNumber(text) {
  if (/^\d/.test(text)) return parseFloat(text);
  if (text === '半') return 0.5;
  let total = 0;
  let digit = 0;
  for (const ch of text) {
    if (CN_DIGITS[ch] === undefined) {
      total += (digit || 1) * (ch === '十' ? 10 : 100);
      digit = 0;
    } else {
      digit = CN_DIGITS[ch];
    }
  }
  return total + digit;
}

// 时长：“两小时”“1.5小时”“90分钟”“一刻钟”“2h 30m”“3天”
const DURATION_TOKEN = new RegExp(
  `(${NUMBER})\\s*(天|日|个小时|小时|钟头|时|刻钟|分钟|分|hours?|hrs?|h|days?|d|minutes?|mins?|min|m|seconds?|secs?|s)`,
  'gi'
);

function unitSeconds(unit) {
  const u = unit.toLowerCase();
  if (/^[天日]$/.test(u) || /^d/.test(u)) return 86400;
  if (/小时$|^钟头$|^时$|^h/.test(u)) return 3600;
  if (u === '刻钟') return 900;
  if (/^分/.test(u) || /^m/.test(u)) return 60;
  return 1; // 秒 / s / sec
}

function parseDuration(text) {
  // “一个半小时” -> “1.5小时”
  const normalized = text.replace(/(\d+|[零一二两三四五六七八九十百]+)个半/g, (_, n) => String(toNumber(n) + 0.5));
  let seconds = 0;
  let found = false;
  for (const match of normalized.matchAll(DURATION_TOKEN)) {
    found = true;
    seconds += toNumber(match[1]) * unitSeconds(match[2]);
  }
  return found ? Math.round(seconds) : null;
}

// 时刻：“22:00”“22:30:15”“晚上10点半”“八点一刻”“凌晨1点”
const MORNING = new Set(['凌晨', '早晨', '早上', '上午']);
const NOON = new Set(['中午', '下午']); // 这两个时段的 12 点仍是白天
const PERIODS = ['凌晨', '早晨', '早上', '上午', '中午', '下午', '傍晚', '晚上', '晚间', '夜晚', '夜里', '夜', '晚'];
const CLOCK = new RegExp(
  `(${PERIODS.join('|')})?\\s*(${NUMBER})\\s*[点:：]\\s*([一二三1-3]?刻|半|${NUMBER})?(?:\\s*[点:：分]\\s*(\\d{1,2}|${CN_NUMBER}))?`
);
const MINUTES = new Map([['半', 30], ['一刻', 15], ['二刻', 30], ['三刻', 45], ['1刻', 15], ['2刻', 30], ['3刻', 45]]);

// “明晚”“今早”自带时段，其余只给相对天数
const DAY_WORDS = [
  ['大后天', 3, null], ['后天', 2, null], ['明天', 1, null], ['明日', 1, null],
  ['明晚', 1, '晚上'], ['明早', 1, '早上'], ['今晚', 0, '晚上'], ['今早', 0, '早上'],
  ['今天', 0, null], ['今日', 0, null],
];
const FULL_DATE = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/; // 2026-12-25 / 2026年12月25日
const MONTH_DAY = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/; // 12月25日

function clockPlan(match, { dayOffset, forcedPeriod, date }, now, label) {
  const [, periodText, hourText, minuteText, secondText] = match;
  const period = periodText || forcedPeriod;
  let hour = toNumber(hourText);
  if (hour > 24) throw new Error(`小时应在 0–24 之间：${label}`);
  if (period) {
    if (hour === 12 && period !== '凌晨' && !NOON.has(period)) hour = 24; // “晚上 12 点” = 次日 0 点
    else if (hour < 12 && !MORNING.has(period)) hour += 12; // 下午 / 晚上 是 12 小时制
    else if (hour === 12 && period === '凌晨') hour = 0;
  }
  const dayShift = hour === 24 ? 1 : 0;
  hour %= 24;
  const minute = minuteText === undefined ? 0 : MINUTES.get(minuteText) ?? toNumber(minuteText);
  const second = secondText === undefined ? 0 : toNumber(secondText);
  if (minute > 59 || second > 59) throw new Error(`时间格式有误：${label}`);

  const on = (year, month, day, atHour = hour) => new Date(year, month, day, atHour, minute, second);
  let at;
  if (date) {
    const year = date.year ?? now.getFullYear();
    at = on(year, date.month - 1, date.day + dayShift);
    if (at <= now) {
      if (date.year !== null) throw new Error(`这个时间已经过了：${label}`);
      at = on(year + 1, date.month - 1, date.day + dayShift); // 只写了月日：顺延到明年
    }
  } else {
    const base = now.getDate() + dayOffset + dayShift;
    at = on(now.getFullYear(), now.getMonth(), base);
    if (at <= now) {
      // 没写时段又不超过 7 点：“3 点”多半指下午 3 点，而不是凌晨
      const afternoon = on(now.getFullYear(), now.getMonth(), base, hour + 12);
      at = !period && hour >= 1 && hour <= 7 && afternoon > now
        ? afternoon
        : on(now.getFullYear(), now.getMonth(), base + 1);
    }
  }

  const seconds = Math.ceil((at.getTime() - now.getTime()) / 1000);
  if (seconds > MAX_SECONDS) throw new Error(`时间太远：最多 ${MAX_SECONDS} 秒（10 年）`);
  return { kind: 'clock', seconds, at };
}

/**
 * 解析时间描述，返回 { kind: 'duration'|'clock'|'default', seconds, at }。
 * 没给时间（空串、只有“关机”之类的动作词）返回 null；认不出来抛错。
 */
export function parseTime(input, now = new Date()) {
  const label = String(input ?? '').trim();
  let text = label.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (!text) return null;

  // 只说了动作（“关机”“帮我休眠”“定时关机”）：没给时间
  const core = text.replace(/(?:关机|休眠)$/, '');
  // “现在”“马上”也走默认倒计时，留出撤销窗口
  if (/^(?:请|帮我|帮忙|给我|设置|安排|定时|一下|\s)*(?:现在|马上|立刻|立即|now|right ?now)(?:就)?$/i.test(core)) {
    return { kind: 'default', seconds: DEFAULT_SECONDS, at: new Date(now.getTime() + DEFAULT_SECONDS * 1000) };
  }
  if (!core || /^(?:请|帮我|帮忙|给我|设置|安排|定时|一下|\s)+$/.test(core)) return null;

  let dayOffset = 0;
  let forcedPeriod = null;
  let date = null;
  const dated = FULL_DATE.exec(text) || MONTH_DAY.exec(text);
  if (dated) {
    const [whole, a, b, c] = dated;
    date = c === undefined
      ? { year: null, month: Number(a), day: Number(b) }
      : { year: Number(a), month: Number(b), day: Number(c) };
    const probe = new Date(date.year ?? now.getFullYear(), date.month - 1, date.day);
    if (date.month < 1 || date.month > 12 || probe.getMonth() !== date.month - 1 || probe.getDate() !== date.day) {
      throw new Error(`无效日期：${whole}`);
    }
    text = text.replace(whole, ' ');
  } else {
    const word = DAY_WORDS.find(([name]) => text.includes(name));
    if (word) {
      dayOffset = word[1];
      forcedPeriod = word[2];
      text = text.replace(word[0], ' ');
    }
  }

  const clock = CLOCK.exec(text);
  if (clock) return clockPlan(clock, { dayOffset, forcedPeriod, date }, now, label);

  const seconds = parseDuration(text);
  if (seconds === null) {
    throw new Error(`无法识别时间「${label}」：可以写时长（“30 分钟”“两小时后”）或时刻（“22:00”“晚上 10 点”“明天早上 8 点”）`);
  }
  if (seconds < 1) throw new Error('时长需要大于 0');
  if (seconds > MAX_SECONDS) throw new Error(`时间太远：最多 ${MAX_SECONDS} 秒（10 年）`);
  return { kind: 'duration', seconds, at: new Date(now.getTime() + seconds * 1000) };
}

const pad = (n) => String(n).padStart(2, '0');

/** “今天 22:00”“明天 08:00”“12-25 08:00” */
export function formatWhen(at, now = new Date()) {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}${at.getSeconds() ? `:${pad(at.getSeconds())}` : ''}`;
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startOfDay(at) - startOfDay(now)) / 86400000);
  if (diff === 0) return `今天 ${time}`;
  if (diff === 1) return `明天 ${time}`;
  if (diff === 2) return `后天 ${time}`;
  const day = `${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return at.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${at.getFullYear()}-${day} ${time}`;
}

/** 7200 -> “2 小时”，5400 -> “1 小时 30 分钟” */
export function humanSeconds(total) {
  const parts = [];
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days) parts.push(`${days} 天`);
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分钟`);
  if (seconds || !parts.length) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}
