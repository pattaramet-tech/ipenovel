import { useState } from "react";

const EMPTY: ReadonlySet<number> = new Set();

export function selectPage(
  current: ReadonlySet<number>, ids: readonly number[], checked: boolean
): Set<number> {
  const next = new Set(current);
  for (const id of ids) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

// A changed filter invalidates selection before an effect or network response.
export function useScopedPageSelection(scope: string) {
  const [state, setState] = useState<{ scope: string; ids: ReadonlySet<number> }>({ scope, ids: EMPTY });
  if (state.scope !== scope) setState({ scope, ids: EMPTY });
  const selected = state.scope === scope ? state.ids : EMPTY;
  const update = (ids: readonly number[], checked: boolean) =>
    setState(previous => ({
      scope,
      ids: selectPage(previous.scope === scope ? previous.ids : EMPTY, ids, checked),
    }));
  const clear = () => setState({ scope, ids: EMPTY });
  return { selected, update, clear };
}
