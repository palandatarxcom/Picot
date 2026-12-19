// An incomplete or changed projection must never replace the session's index.
export async function readSessionNavigationIndex(read, isCurrent) {
  const turns = [];
  const entryIds = new Set();
  let offset = 0;
  let version = null;
  do {
    const { tree } = (await read(offset ? { offset, version } : {})) ?? {};
    if (!isCurrent()) return null;
    if (
      !Array.isArray(tree?.turns) ||
      tree.damage ||
      typeof tree.version !== "string" ||
      (version !== null && tree.version !== version)
    ) {
      throw new Error("Navigation index is incomplete or changed");
    }
    version = tree.version;
    for (const turn of tree.turns) {
      const id = turn?.entryId;
      if (typeof id !== "string" || !id || entryIds.has(id)) {
        throw new Error("Invalid navigation entry");
      }
      entryIds.add(id);
      turns.push(turn);
    }
    if (
      tree.nextOffset !== null &&
      (tree.nextOffset !== turns.length || tree.nextOffset <= offset)
    ) {
      throw new Error("Navigation index did not advance");
    }
    offset = tree.nextOffset;
  } while (offset !== null);
  return turns;
}
