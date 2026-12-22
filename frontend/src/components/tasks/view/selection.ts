export const pruneSelection = (
  selectedIds: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>
): Set<string> => new Set([...selectedIds].filter((id) => visibleIds.has(id)));
