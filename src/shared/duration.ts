export const DURATION_PATTERN = /^(?:\d+ms|\d+(?:\.\d+)?[smhd])$/;

const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDuration(value: string): number {
  if (!DURATION_PATTERN.test(value)) throw new Error('Use a duration such as 30m or 2h.');
  const unit = value.endsWith('ms') ? 'ms' : (value.slice(-1) as 's' | 'm' | 'h' | 'd');
  const duration = Number(value.slice(0, -unit.length)) * units[unit];
  if (
    !Number.isFinite(duration) ||
    (duration === 0 && unit !== 'ms') ||
    duration > Number.MAX_SAFE_INTEGER
  )
    throw new Error('Use a positive duration such as 30m or 2h.');
  return duration;
}
