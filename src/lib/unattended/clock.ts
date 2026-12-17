/**
 * Controllable clock for unattended sourcing. Tests may fix the clock to a
 * simulated date; production always uses the real system time.
 */
let simulatedNow: Date | null = null;

export function setSourcingClock(date: Date | string | null | undefined): void {
  simulatedNow = date ? new Date(date) : null;
}

export function sourcingNow(): Date {
  return simulatedNow ? new Date(simulatedNow.getTime()) : new Date();
}

export function advanceSourcingClock(ms: number): Date {
  const base = sourcingNow();
  simulatedNow = new Date(base.getTime() + ms);
  return sourcingNow();
}

export function isSimulatedClock(): boolean {
  return simulatedNow !== null;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

export function startOfLocalDay(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function weekdayToLeadDays(from: Date, weekday: string): number | null {
  const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const target = names.indexOf(weekday.trim().toLowerCase());
  if (target < 0) return null;
  const current = from.getUTCDay();
  let diff = (target - current + 7) % 7;
  if (diff === 0) diff = 7;
  return diff;
}
