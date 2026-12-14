import type { TrackEvent } from '../core/types.js';

/** Local history wins when an event exists in both stores. */
export function missingLegacyEvents(
  local: TrackEvent[],
  legacy: TrackEvent[],
  project: string,
): TrackEvent[] {
  const known = new Set(local.map((event) => event.eventId));
  const missing: TrackEvent[] = [];
  for (const event of legacy) {
    if (event.project !== project || known.has(event.eventId)) continue;
    known.add(event.eventId);
    missing.push(event);
  }
  return missing;
}
