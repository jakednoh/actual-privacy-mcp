const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;

export function isValidIsoDate(value: string): boolean {
  return ISO_DATE_RE.test(value);
}

export function isValidIsoMonth(value: string): boolean {
  return ISO_MONTH_RE.test(value);
}

export function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatIsoMonth(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function currentMonthString(now: Date = new Date()): string {
  return formatIsoMonth(now);
}

export function monthBounds(month: string): { startDate: string; endDate: string } {
  if (!isValidIsoMonth(month)) {
    throw new Error(`Invalid month format "${month}". Expected YYYY-MM.`);
  }
  const [yStr, mStr] = month.split('-');
  const year = Number(yStr);
  const monthIdx = Number(mStr) - 1; // 0-based
  const start = new Date(Date.UTC(year, monthIdx, 1));
  const end = new Date(Date.UTC(year, monthIdx + 1, 0));
  return {
    startDate: formatIsoDate(start),
    endDate: formatIsoDate(end),
  };
}

export function shiftMonth(month: string, deltaMonths: number): string {
  if (!isValidIsoMonth(month)) {
    throw new Error(`Invalid month format "${month}". Expected YYYY-MM.`);
  }
  const [yStr, mStr] = month.split('-');
  const date = new Date(Date.UTC(Number(yStr), Number(mStr) - 1 + deltaMonths, 1));
  return formatIsoMonth(date);
}

export function listMonthsEndingAt(endMonth: string, count: number): string[] {
  const months: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    months.push(shiftMonth(endMonth, -i));
  }
  return months;
}

export function daysBetween(isoA: string, isoB: string): number {
  const msA = Date.parse(`${isoA}T00:00:00Z`);
  const msB = Date.parse(`${isoB}T00:00:00Z`);
  return Math.round((msB - msA) / (24 * 60 * 60 * 1000));
}

export function addDays(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  return formatIsoDate(new Date(ms + days * 24 * 60 * 60 * 1000));
}

export function defaultDateRangeDays(daysBack: number, now: Date = new Date()): {
  startDate: string;
  endDate: string;
} {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - daysBack * 24 * 60 * 60 * 1000);
  return {
    startDate: formatIsoDate(start),
    endDate: formatIsoDate(end),
  };
}
