// Joining what a terminal printed so far (the backend's copy, a snapshot) with the live events that follow it. Offsets count UTF-16
// units, the unit of a JavaScript string, and every event says where its chunk ends in everything the terminal ever printed.

/**
 * The part of the chunk `data` (which ends at `end`) that a terminal that already has everything up to `have` still needs:
 * all of it, the end of it, or `null` when it has all of it already.
 */
export function newPart(data: string, end: number, have: number): string | null {
  if (end <= have) return null;
  const start = end - data.length;
  return start < have ? data.slice(have - start) : data;
}
