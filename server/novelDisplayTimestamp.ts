/** Server-authoritative display time for an already-visible episode.
 * An explicit cutoff is shared by the response; null is intentional.
 * This calculation must never decide episode visibility or entitlement.
 */
export function resolvePublishedEpisodeDisplayUpdatedAt(episode: {
  createdAt?: Date | string | null;
  publishedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}, asOf: Date): Date | null {
  const parse = (value: Date | string | null | undefined) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  };
  const published = parse(episode.publishedAt) ?? parse(episode.createdAt);
  if (published && published > asOf) return null;
  const updated = parse(episode.updatedAt);
  if (!updated || updated > asOf) return published;
  if (!published) return updated;
  return updated > published ? updated : published;
}

/**
 * The public "last updated" time for a novel comes from its published
 * episodes (or novel creation before any published episodes).
 * Draft episode updates must never change a storefront timestamp.
 * Publication filtering happens in the DB query before this comparison.
 */
export function resolveNovelDisplayUpdatedAt(
  novelCreatedAt: Date,
  latestPublishedEpisodeUpdatedAt: Date | string | null | undefined,
  asOf: Date = new Date()
): Date {
  if (!latestPublishedEpisodeUpdatedAt) return novelCreatedAt;
  const episodeTime = new Date(latestPublishedEpisodeUpdatedAt);
  return Number.isFinite(episodeTime.getTime()) && episodeTime <= asOf && episodeTime > novelCreatedAt
    ? episodeTime
    : novelCreatedAt;
}
