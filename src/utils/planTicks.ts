/**
 * planTicks.ts
 *
 * When a plan is rewritten (regenerated, or revised after a mid-shift update), the interventions the
 * nurse already ticked as done must not be lost.
 *
 * A ticked item is matched to the new plan only when its TIME and its WORDS are the same. A reworded
 * item (for example a different dose) is NOT treated as the same, because ticking it would claim a
 * different intervention was done. Anything that cannot be matched is kept in "Done earlier", with its
 * time, so a completed intervention is never erased.
 */

export interface PlanItemLike {
  time: string;
  intervention: string;
}

export interface DoneEarlier {
  time: string;
  intervention: string;
}

const words = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const itemKey = (i: PlanItemLike) => `${String(i.time ?? "").trim()}|${words(i.intervention)}`;

export function carryOverTicks(
  oldPlan: { plan: PlanItemLike[]; completedEarlier?: DoneEarlier[] } | null | undefined,
  oldChecked: Set<number> | number[] | null | undefined,
  newItems: PlanItemLike[],
): { checked: Set<number>; completedEarlier: DoneEarlier[] } {
  const done: DoneEarlier[] = [];
  if (oldPlan) {
    for (const i of Array.from(oldChecked ?? [])) {
      const item = oldPlan.plan?.[i];
      if (item) done.push({ time: item.time, intervention: item.intervention });
    }
    for (const e of oldPlan.completedEarlier ?? []) done.push({ time: e.time, intervention: e.intervention });
  }

  const checked = new Set<number>();
  const earlier: DoneEarlier[] = [];
  const seenEarlier = new Set<string>();
  const used = new Set<number>();

  for (const d of done) {
    const key = itemKey(d);
    const index = newItems.findIndex((n, idx) => !used.has(idx) && itemKey(n) === key);
    if (index >= 0) {
      used.add(index);
      checked.add(index);
    } else if (!seenEarlier.has(key)) {
      seenEarlier.add(key);
      earlier.push(d);
    }
  }
  return { checked, completedEarlier: earlier };
}
