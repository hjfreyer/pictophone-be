import type { DeltaId } from "./types";

/** Puts items after everything they depend on. Dependencies not among the items are ignored. */
export function inOrder<T>(
  items: Map<DeltaId, T>, dependenciesOf: (item: T) => Iterable<DeltaId>,
): T[] {
  const waitingFor = new Map<DeltaId, number>();
  const dependents = new Map<DeltaId, DeltaId[]>();
  for (const [id, item] of items) {
    const known = [...new Set(dependenciesOf(item))].filter((dependency) => items.has(dependency));
    waitingFor.set(id, known.length);
    for (const dependency of known) {
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), id]);
    }
  }
  const ready = [...items.keys()].filter((id) => waitingFor.get(id) === 0);
  for (const id of ready) {
    for (const dependent of dependents.get(id) ?? []) {
      const left = waitingFor.get(dependent)! - 1;
      waitingFor.set(dependent, left);
      if (left === 0) ready.push(dependent);
    }
  }
  return ready.map((id) => items.get(id)!);
}
