import {
  SAME_DAY_MIN_LEAD_MINUTES,
  STANDARD_SLOTS,
  type TimeSlot,
} from '../config/catalog.js';

export const BELEM_TIMEZONE = 'America/Belem';

export interface BelemNowParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  isoDate: string; // AAAA-MM-DD
  monthKey: string; // AAAA-MM
  isoDateTime: string; // AAAA-MM-DD HH:mm:ss
  minutesOfDay: number;
}

/**
 * Extracts calendar and clock components in America/Belem (UTC-3),
 * completely independent of host server timezone.
 */
export function getBelemNow(referenceDate: Date = new Date()): BelemNowParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: BELEM_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(referenceDate);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);

  const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthKey = isoDate.slice(0, 7);
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    isoDate,
    monthKey,
    isoDateTime: `${isoDate} ${timeStr}`,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Validates whether year/month/day is a real Gregorian calendar date.
 */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Adds N days to an ISO AAAA-MM-DD date safely in UTC calendar arithmetic.
 */
export function addDaysToIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Normalizes any accepted date string or Date into strict ISO AAAA-MM-DD (America/Belem).
 * Supports:
 * - "AAAA-MM-DD" or "AAAA/MM/DD" or ISO datetime "AAAA-MM-DDTHH:mm..."
 * - "DD/MM/AAAA" or "DD-MM-AAAA" (Brazilian format from desktop/WhatsApp)
 * - "DD/MM" (resolves to current year in Belém, or next year if already passed)
 * - "hoje", "amanha", "amanhã", "depois de amanha"
 * Throws Error on invalid date.
 */
export function normalizeDateToISO(
  input: string | Date,
  referenceDate: Date = new Date()
): string {
  const nowBelem = getBelemNow(referenceDate);

  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new Error('Data inválida fornecida.');
    }
    return getBelemNow(input).isoDate;
  }

  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new Error('Data não informada.');
  }

  const lower = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (lower === 'hoje' || lower === 'today') {
    return nowBelem.isoDate;
  }
  if (lower === 'amanha' || lower === 'tomorrow') {
    return addDaysToIsoDate(nowBelem.isoDate, 1);
  }
  if (lower === 'depois de amanha') {
    return addDaysToIsoDate(nowBelem.isoDate, 2);
  }

  // ISO format: AAAA-MM-DD or AAAA/MM/DD (optionally followed by T... or space...)
  const isoMatch = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new Error(`Data calendário inválida: "${raw}"`);
    }
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Brazilian format: DD/MM/AAAA or DD-MM-AAAA
  const brFullMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (brFullMatch) {
    const day = Number(brFullMatch[1]);
    const month = Number(brFullMatch[2]);
    let year = Number(brFullMatch[3]);
    if (year < 100) year += 2000;
    if (!isValidCalendarDate(year, month, day)) {
      throw new Error(`Data calendário inválida: "${raw}"`);
    }
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Short Brazilian format: DD/MM
  const brShortMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})$/);
  if (brShortMatch) {
    const day = Number(brShortMatch[1]);
    const month = Number(brShortMatch[2]);
    let year = nowBelem.year;
    if (!isValidCalendarDate(year, month, day)) {
      throw new Error(`Data calendário inválida: "${raw}"`);
    }
    let candidate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (candidate < nowBelem.isoDate) {
      year += 1;
      if (isValidCalendarDate(year, month, day)) {
        candidate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
    return candidate;
  }

  throw new Error(`Formato de data não reconhecido: "${raw}". Use AAAA-MM-DD ou DD/MM/AAAA.`);
}

export function formatISOToBR(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  if (!y || !m || !d) return isoDate;
  return `${d}/${m}/${y}`;
}

export function getMonthKey(isoDate: string): string {
  return normalizeDateToISO(isoDate).slice(0, 7);
}

/**
 * Normalizes a time slot string (e.g. "8:00", "08h00", "08:00") to canonical "HH:mm".
 */
export function normalizeSlot(input: string): TimeSlot | null {
  const cleaned = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/h/g, ':')
    .replace(/\s+/g, '');

  const match = cleaned.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return null;

  const hh = String(Number(match[1])).padStart(2, '0');
  const mm = match[2] ? match[2] : '00';
  const formatted = `${hh}:${mm}`;

  return (STANDARD_SLOTS as readonly string[]).includes(formatted)
    ? (formatted as TimeSlot)
    : null;
}

export function slotToMinutes(slot: string): number {
  const [h, m] = slot.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Returns true if the slot respects the 2-hour same-day lead time rule in America/Belem.
 */
export function isSlotAllowedByLeadTime(
  isoDate: string,
  slot: string,
  referenceDate: Date = new Date()
): boolean {
  const nowBelem = getBelemNow(referenceDate);
  if (isoDate < nowBelem.isoDate) return false;
  if (isoDate > nowBelem.isoDate) return true;

  const slotMinutes = slotToMinutes(slot);
  return slotMinutes >= nowBelem.minutesOfDay + SAME_DAY_MIN_LEAD_MINUTES;
}

/**
 * Builds an RFC3339 timestamp with Belém UTC-03:00 offset for Google Calendar API.
 */
export function buildBelemRFC3339(isoDate: string, hhmm: string, addMinutes = 0): string {
  const totalMinutes = slotToMinutes(hhmm) + addMinutes;
  const dayOffset = Math.floor(totalMinutes / 1440);
  const normalizedMinutes = ((totalMinutes % 1440) + 1440) % 1440;
  const targetDate = dayOffset === 0 ? isoDate : addDaysToIsoDate(isoDate, dayOffset);
  const hh = String(Math.floor(normalizedMinutes / 60)).padStart(2, '0');
  const mm = String(normalizedMinutes % 60).padStart(2, '0');
  return `${targetDate}T${hh}:${mm}:00-03:00`;
}

/**
 * Formats a Date into Mercado Pago Brazil-compatible ISO-8601 string with explicit -03:00 offset
 * (yyyy-MM-dd'T'HH:mm:ss.000-03:00). Avoids trailing 'Z' which Mercado Pago Pix rejects with HTTP 400.
 */
export function formatBelemIsoOffset(date: Date): string {
  const b = getBelemNow(date);
  const hh = String(b.hour).padStart(2, '0');
  const mm = String(b.minute).padStart(2, '0');
  const ss = String(b.second).padStart(2, '0');
  return `${b.isoDate}T${hh}:${mm}:${ss}.000-03:00`;
}

/**
 * Normalizes Brazilian WhatsApp phone numbers to digits-only international format (55 + DDD + number).
 */
export function normalizePhoneBR(raw: string): string {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  // Remove single leading trunk prefix '0' (e.g. 091984076853 -> 91984076853)
  if (digits.startsWith('0') && (digits.length === 11 || digits.length === 12)) {
    digits = digits.slice(1);
  }
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    return digits;
  }
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  if (digits.length === 8 || digits.length === 9) {
    // Default DDD 91 (Belém / Ananindeua, PA)
    return `5591${digits}`;
  }
  return digits;
}

/**
 * Canonical key for Brazilian phone comparison that tolerates the optional 9th digit
 * (e.g. WhatsApp JID 559184076853 vs user input 5591984076853 -> both map to "5591:84076853").
 */
export function getPhoneMatchKeyBR(raw: string): string {
  const norm = normalizePhoneBR(raw);
  if (!norm) return '';
  if (norm.startsWith('55') && (norm.length === 12 || norm.length === 13)) {
    const ddd = norm.slice(2, 4);
    const last8 = norm.slice(-8);
    return `55${ddd}:${last8}`;
  }
  return norm;
}

export function phonesMatchBR(a: string, b: string): boolean {
  const keyA = getPhoneMatchKeyBR(a);
  const keyB = getPhoneMatchKeyBR(b);
  return Boolean(keyA && keyB && keyA === keyB);
}
