export interface LoopDeadline {
  /** Absolute instant; independent of the Bridge host's timezone. */
  until: string;
  timeZone: string;
}

const USAGE = '用法：/loop-until YYYY.MM.DD-HH:mm:ss[±时差] [prompt]；例如 2026.12.06-00:00:00+0。+0 为 UTC，+8 为北京时间；省略时差按北京时间。';

export function parseLoopDeadline(args: string): LoopDeadline & { prompt: string } {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})-(\d{2}):(\d{2}):(\d{2})([+-]\d{1,2}(?::\d{2})?)?(?:\s+([\s\S]*))?$/.exec(args.trim());
  if (!match) throw new Error(USAGE);
  const [, year, month, day, hour, minute, second, attachedOffset, rest = ''] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const local = Date.parse(iso);
  if (!Number(year) || !Number.isFinite(local) || new Date(local).toISOString() !== iso) {
    throw new Error(`日期或时间无效。${USAGE}`);
  }
  let prompt = rest.trim();
  let timeZone = 'Asia/Shanghai';
  const token = prompt.split(/\s/, 1)[0];
  // Prefer the adjacent +0/+8 suffix; retain older separate timezone syntax.
  if (attachedOffset) {
    const [hours, minutes = '00'] = attachedOffset.slice(1).split(':');
    timeZone = `UTC${attachedOffset[0]}${hours.padStart(2, '0')}:${minutes}`;
  } else if (token === '--tz') {
    const parts = /^--tz\s+(\S+)(?:\s+([\s\S]*))?$/.exec(prompt);
    if (!parts) throw new Error(USAGE);
    timeZone = parts[1]; prompt = (parts[2] || '').trim();
  } else if (/^UTC(?:[+-].*)?$/i.test(token) || /^[A-Z][A-Za-z_]*\//.test(token)
    || /^(?:africa|america|antarctica|arctic|asia|atlantic|australia|europe|indian|pacific|etc|us|canada|brazil|chile|mexico)\//i.test(token)) {
    timeZone = token; prompt = prompt.slice(token.length).trim();
  }
  const offset = /^UTC(?:([+-])(\d{2}):(\d{2}))?$/i.exec(timeZone);
  let instant: number;
  if (offset) {
    const hours = Number(offset[2] || 0), minutes = Number(offset[3] || 0);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) throw new Error('时区偏移必须在 UTC-14:00 到 UTC+14:00 之间。');
    const delta = (hours * 60 + minutes) * 60_000 * (offset[1] === '-' ? -1 : 1);
    instant = local - delta;
    timeZone = timeZone.toUpperCase();
  } else {
    let formatter: Intl.DateTimeFormat;
    try {
      formatter = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'gregory', numberingSystem: 'latn',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    } catch { throw new Error(`未知时区：${timeZone}。${USAGE}`); }
    const wallTime = (value: number): number => {
      const p = Object.fromEntries(formatter.formatToParts(value).map(part => [part.type, part.value]));
      return Date.parse(`${p.year.padStart(4, '0')}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000Z`);
    };
    // Both sides of a daylight-saving transition must be considered. Reject
    // nonexistent or repeated local times instead of silently changing a budget.
    const offsets = new Set([-36, -12, 0, 12, 36].map(h => {
      const sample = local + h * 3_600_000;
      return wallTime(sample) - sample;
    }));
    const candidates = [...offsets].map(delta => local - delta).filter(value => wallTime(value) === local);
    if (candidates.length !== 1) throw new Error('该当地时间因时区切换不存在或重复，请改用明确的 UTC±HH:mm 偏移。');
    instant = candidates[0];
    timeZone = formatter.resolvedOptions().timeZone;
  }
  return { until: new Date(instant).toISOString(), timeZone, prompt };
}

export function formatLoopDeadline(deadline: LoopDeadline): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(Date.parse(deadline.until)).map(part => [part.type, part.value]));
  return `${parts.year}年${parts.month}月${parts.day}日 ${parts.hour}:${parts.minute}${parts.second === '00' ? '' : `:${parts.second}`}（北京时间）`;
}
