import { addDaysToIsoDate, formatISOToBR, getBelemNow } from './dateNormalizer.js';

/**
 * Feriados nacionais fixos no Brasil (MM-DD) para cálculo do último dia útil do mês.
 */
const BRAZIL_FIXED_HOLIDAYS_MMDD = new Set([
  '01-01', // Confraternização Universal
  '04-21', // Tiradentes
  '05-01', // Dia do Trabalho
  '09-07', // Independência do Brasil
  '10-12', // Nossa Senhora Aparecida
  '11-02', // Finados
  '11-15', // Proclamação da República
  '11-20', // Dia da Consciência Negra
  '12-25', // Natal
]);

const movableHolidaysCache = new Map<number, Set<string>>();

/**
 * Calcula a data da Páscoa (algoritmo gregoriano Meeus/Jones/Butcher)
 * e deriva os feriados bancários móveis nacionais (Carnaval, Sexta-Feira Santa, Corpus Christi).
 */
function getMovableBrazilianHolidays(year: number): Set<string> {
  const cached = movableHolidaysCache.get(year);
  if (cached) return cached;

  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3 = Março, 4 = Abril
  const day = ((h + l - 7 * m + 114) % 31) + 1;

  const easterIso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const set = new Set<string>([
    addDaysToIsoDate(easterIso, -48), // Segunda de Carnaval
    addDaysToIsoDate(easterIso, -47), // Terça de Carnaval
    addDaysToIsoDate(easterIso, -2),  // Sexta-Feira Santa
    addDaysToIsoDate(easterIso, 60),  // Corpus Christi
  ]);

  movableHolidaysCache.set(year, set);
  return set;
}

export interface BillingCycleRange {
  cycleKey: string; // AAAA-MM
  startDate: string; // AAAA-MM-DD (inclusive)
  endDate: string; // AAAA-MM-DD (inclusive — último dia útil do mês)
  closingDateBR: string; // DD/MM/AAAA
  label: string; // ex.: "01/01/2027 a 29/01/2027"
}

export function isBrazilianBusinessDay(isoDate: string): boolean {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = dt.getUTCDay(); // 0 = Sun, 6 = Sat
  if (dow === 0 || dow === 6) return false;
  const mmdd = `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (BRAZIL_FIXED_HOLIDAYS_MMDD.has(mmdd)) return false;
  if (getMovableBrazilianHolidays(y).has(isoDate)) return false;
  return true;
}

/**
 * Retorna a data ISO (AAAA-MM-DD) do último dia útil (segunda a sexta, excluindo feriados nacionais fixos e móveis)
 * para um dado ano/mês (month: 1..12).
 */
export function getLastBusinessDayOfMonth(year: number, month: number): string {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let day = lastDay; day >= 1; day -= 1) {
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (isBrazilianBusinessDay(iso)) {
      return iso;
    }
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const d = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/**
 * Retorna o intervalo exato do ciclo mensal AAAA-MM:
 * - endDate = último dia útil de AAAA-MM
 * - startDate = dia seguinte ao fechamento (último dia útil) do mês anterior
 * Garante que todos os dias do calendário pertençam a exatamente 1 ciclo sem lacunas nem sobreposições.
 */
export function getBillingCycleRange(cycleKeyInput?: string, referenceDate: Date = new Date()): BillingCycleRange {
  const nowBelem = getBelemNow(referenceDate);
  const validKey =
    cycleKeyInput && /^\d{4}-\d{2}$/.test(cycleKeyInput.trim())
      ? cycleKeyInput.trim()
      : getBillingCycleKeyForDate(nowBelem.isoDate);

  const [year, month] = validKey.split('-').map(Number);
  const prev = shiftMonth(year, month, -1);

  const prevClosing = getLastBusinessDayOfMonth(prev.year, prev.month);
  const startDate = addDaysToIsoDate(prevClosing, 1);
  const endDate = getLastBusinessDayOfMonth(year, month);

  return {
    cycleKey: validKey,
    startDate,
    endDate,
    closingDateBR: formatISOToBR(endDate),
    label: `${formatISOToBR(startDate)} a ${formatISOToBR(endDate)}`,
  };
}

/**
 * Determina a qual ciclo (AAAA-MM) uma data AAAA-MM-DD pertence.
 * Se a data for posterior ao último dia útil do seu próprio mês (ex.: sábado 30/01/2027 após sexta 29/01/2027),
 * ela já entra no ciclo do mês seguinte (2027-02).
 */
export function getBillingCycleKeyForDate(isoDate: string): string {
  const match = String(isoDate || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) {
    return getBelemNow().monthKey;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const dateOnly = `${match[1]}-${match[2]}-${match[3]}`;
  const closing = getLastBusinessDayOfMonth(year, month);

  if (dateOnly <= closing) {
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  }

  const next = shiftMonth(year, month, 1);
  return `${String(next.year).padStart(4, '0')}-${String(next.month).padStart(2, '0')}`;
}
