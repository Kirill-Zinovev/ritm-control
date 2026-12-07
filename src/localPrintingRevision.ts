type DisplayedSnapshot = { revision: string | null; fresh: boolean } | null;

/** Associate a probe with a report only after the matching response was displayed. */
export async function syncLocalPrintingRevision(
  revision: string,
  observed: string | null,
  displayed: () => DisplayedSnapshot,
  reload: () => Promise<void>,
): Promise<string | null> {
  const before = displayed();
  if (before?.revision === revision) return revision;
  // Previous local servers did not put a revision on the report. Require one
  // successful read after observing a new revision before remembering it.
  if (before?.fresh && before.revision === null && observed === revision) return observed;
  await reload();
  const after = displayed();
  if (after?.revision === revision || (after?.fresh && after !== before && after.revision === null))
    return revision;
  return observed;
}
