/**
 * Datas no fuso do TIME. O container roda em UTC, então `Date.parse("...T23:59:59")` vencia
 * às 21h de Brasília. Brasil não tem horário de verão desde 2019: -03:00 fixo.
 * Datas de calendário circulam como "YYYY-MM-DD".
 */
const BRT_MS = 3 * 3_600_000;
const DAY_MS = 86_400_000;

export function todayBR(now = Date.now()): string {
  return new Date(now - BRT_MS).toISOString().slice(0, 10);
}

export function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = domingo … 6 = sábado. */
export function weekdayOf(ymd: string): number {
  return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}

export function isBusinessDay(ymd: string): boolean {
  const d = weekdayOf(ymd);
  return d !== 0 && d !== 6;
}

/** Soma n dias ÚTEIS (n >= 1). Não conhece feriado. */
export function addBusinessDays(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < n; ) {
    d = addDays(d, 1);
    if (isBusinessDay(d)) i++;
  }
  return d;
}

/** Último dia útil antes desta data. */
export function prevBusinessDay(ymd: string): string {
  let d = addDays(ymd, -1);
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

export function endOfDayBR(ymd: string): number {
  return Date.parse(`${ymd}T23:59:59-03:00`);
}

/**
 * Até quando a tarefa ainda conta como "no prazo": 10h do próximo dia útil. O time marca o que
 * fez na daily da manhã seguinte; sem a folga, trabalho em dia perdia 40% dos pontos.
 * NaN se a data for inválida (comparar com NaN dá false = não atrasou).
 */
export function onTimeLimit(due: string): number {
  if (Number.isNaN(Date.parse(`${due}T00:00:00Z`))) return NaN;
  return Date.parse(`${addBusinessDays(due, 1)}T10:00:00-03:00`);
}
