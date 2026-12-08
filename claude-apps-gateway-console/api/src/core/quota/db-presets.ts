// The database's pause window, as the admin chooses it. Aurora Serverless v2
// pauses after SecondsUntilAutoPause (300 to 86,400) idle with a minimum of 0 ACU; "never" keeps the minimum at 0.5 ACU.
// Shared by the settings function (which applies a preset) and the API (which shows them with a cost estimate).
export const PAUSE_PRESETS = ['5m', '15m', '1h', '4h', '24h', 'never'] as const;
export type PausePreset = (typeof PAUSE_PRESETS)[number];
export const PRESET_SECONDS: Record<Exclude<PausePreset, 'never'>, number> = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '24h': 86_400 };
export const NEVER_MIN_ACU = 0.5;

/** The scaling configuration for a preset, keeping the cluster's maximum. */
export function scalingFor(preset: PausePreset, maxCapacity: number): { MinCapacity: number; MaxCapacity: number; SecondsUntilAutoPause?: number } {
  return preset === 'never' ? { MinCapacity: NEVER_MIN_ACU, MaxCapacity: maxCapacity } : { MinCapacity: 0, MaxCapacity: maxCapacity, SecondsUntilAutoPause: PRESET_SECONDS[preset] };
}

/** The preset a live configuration matches, or null when it was set to something else outside the console. */
export function presetOf(cfg: { MinCapacity?: number; SecondsUntilAutoPause?: number } | undefined): PausePreset | null {
  if (!cfg) return null;
  if ((cfg.MinCapacity ?? 0) > 0) return cfg.MinCapacity === NEVER_MIN_ACU ? 'never' : null;
  const hit = (Object.entries(PRESET_SECONDS) as Array<[Exclude<PausePreset, 'never'>, number]>).find(([, s]) => s === (cfg.SecondsUntilAutoPause ?? 300));
  return hit ? hit[0] : null;
}

/**
 * A rough monthly compute estimate for a preset, in USD, for the settings page. Assumes the console is used 10 hours a
 * weekday at the minimum active capacity (0.5 ACU) and is otherwise idle; ACU-hour price passed in (us-east-1 about
 * $0.12; the page says it's approximate). Storage, I/O and Data API requests come on top and are a few dollars.
 */
export function estimateMonthlyUsd(preset: PausePreset, acuHourUsd: number): number {
  const hoursMonth = 730, busy = 10 * 22;                       // weekday working hours a month
  const idleTail = preset === 'never' ? hoursMonth - busy : Math.min(PRESET_SECONDS[preset] / 3600, 24) * 22;   // after each working day
  const awake = preset === 'never' ? hoursMonth : Math.min(hoursMonth, busy + idleTail);
  return Math.round(awake * NEVER_MIN_ACU * acuHourUsd * 100) / 100;
}
