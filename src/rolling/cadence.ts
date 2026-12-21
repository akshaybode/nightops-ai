import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { rollingPassCount } from '../ingestion/capture.ts';

export const pauseMs = 2_000;
export const intervalMs = 65 * 60_000;
export const maxLatenessMs = 5 * 60_000;
export const passWindowMs = 15 * 60_000;
export const clockToleranceMs = 5_000;
export const watchdogMs = (rollingPassCount - 1) * intervalMs + passWindowMs;
const heartbeatMs = 60_000;

export type Profile = 'quick' | 'overnight';
export type Clock = { at: string; observedMs: number; bootId: string; originMonoMs: number };
type CadenceFailure = 'overnight-clock-changed' | 'overnight-clock-unavailable' | 'overnight-start-deadline-missed' |
  'overnight-pass-budget-exhausted' | 'overnight-watchdog-exhausted';

export class CadenceError extends Error {
  readonly code: CadenceFailure;

  constructor(code: CadenceFailure) {
    super(code);
    this.code = code;
  }
}

export const plannedOffset = (pass: number) => (pass - 1) * intervalMs;
export const validBootId = (value: unknown): value is string => typeof value === 'string' && value.length === 36 &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

function bootId() {
  try {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trimEnd();
    if (validBootId(value)) return value;
  } catch { /* A comparable boot clock is mandatory for overnight. */ }
  throw new CadenceError('overnight-clock-unavailable');
}

// On Linux/WSL, hrtime is backed by the same monotonic clock for all processes
// in the boot. It bounds the entire run, but a restart gap never earns credit.
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

export function initialClock(): Clock {
  const boot = bootId();
  return { at: new Date().toISOString(), observedMs: 0, bootId: boot, originMonoMs: monotonicMs() };
}

export class OvernightCadence {
  private readonly baseMono = monotonicMs();
  private readonly epoch: number;
  private readonly saved: Clock;
  private lastWall: number;

  constructor(startedAt: string, saved: Clock) {
    this.epoch = Date.parse(startedAt);
    this.saved = saved;
    this.lastWall = Date.parse(saved.at);
    if (bootId() !== saved.bootId) throw new CadenceError('overnight-clock-changed');
  }

  private read(reserveMs = 0) {
    const wall = Date.now();
    const mono = monotonicMs();
    const delta = mono - this.baseMono;
    const wallElapsed = wall - this.epoch;
    const realElapsed = mono - this.saved.originMonoMs;
    const observedMs = this.saved.observedMs + delta;
    if (wall < this.lastWall || delta < 0 || realElapsed < observedMs ||
        Math.abs(wallElapsed - realElapsed) > clockToleranceMs) throw new CadenceError('overnight-clock-changed');
    this.lastWall = wall;
    if (Math.max(wallElapsed, realElapsed) + reserveMs > watchdogMs) throw new CadenceError('overnight-watchdog-exhausted');
    return { wallElapsed, realElapsed, clock: { ...this.saved, at: new Date(wall).toISOString(), observedMs } };
  }

  async waitForStart(pass: number, checkpoint: (clock: Clock) => void): Promise<Clock> {
    const planned = plannedOffset(pass);
    while (true) {
      const { wallElapsed, realElapsed, clock } = this.read();
      const remaining = Math.max(0, planned - wallElapsed, planned - clock.observedMs);
      if (Math.max(wallElapsed, realElapsed) + remaining > planned + maxLatenessMs) {
        throw new CadenceError('overnight-start-deadline-missed');
      }
      if (!remaining) return clock;
      checkpoint(clock);
      await setTimeout(Math.min(remaining, heartbeatMs));
    }
  }

  checkTotal(reserveMs: number) { this.read(reserveMs); }

  checkWork(pass: number, reserveMs = 0): Clock {
    const { wallElapsed, realElapsed, clock } = this.read(reserveMs);
    if (Math.max(wallElapsed, realElapsed) + reserveMs > plannedOffset(pass) + passWindowMs) {
      throw new CadenceError('overnight-pass-budget-exhausted');
    }
    return clock;
  }
}
