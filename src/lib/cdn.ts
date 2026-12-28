import { db, saveGameData, getGameDataEntry, type GameDataEntry } from './db';

const CDN_ROOT = 'https://cdn.projectgorgon.com';

/**
 * Last version known to work with this app. Used when the published version
 * can't be read or its files don't load. The game retires old versions: their
 * URLs then answer 200 with an HTML page instead of JSON.
 */
const PINNED_VERSION = 494;

/** Version the loaded data came from, so icons match it. */
let activeVersion = PINNED_VERSION;

/** Get the CDN icon URL for a given IconId. */
export function getIconUrl(iconId: number): string {
  return `${CDN_ROOT}/v${activeVersion}/icons/icon_${iconId}.png`;
}

/** Read the version the game currently publishes, or null if unavailable. */
async function fetchPublishedVersion(): Promise<number | null> {
  try {
    const res = await fetch(`${CDN_ROOT}/fileversion.txt`, {
      cache: 'no-cache',
      signal: AbortSignal.timeout(5000),
    });
    const text = (await res.text()).trim();
    return res.ok && /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

export const CDN_FILES = [
  'items',
  'recipes',
  'quests',
  'skills',
  'npcs',
  'sources_items',
  'storagevaults',
  'tsysclientinfo',
  'abilities',
] as const;

export type CdnFileName = (typeof CDN_FILES)[number];

/** Max age before we re-fetch from CDN (7 days) */
const CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

export interface FetchProgress {
  total: number;
  loaded: number;
  current: string;
  errors: string[];
}

async function fetchSingleFile(name: CdnFileName, version: number): Promise<unknown> {
  const res = await fetch(`${CDN_ROOT}/v${version}/data/${name}.json`);
  if (!res.ok) throw new Error(`Failed to fetch ${name}: ${res.status}`);
  return res.json();
}

/** Fetch a file at the given version, falling back to the pinned one unless the cache is as new. */
async function fetchWithFallback(
  name: CdnFileName,
  version: number,
  cachedVersion: number,
): Promise<{ data: unknown; version: number }> {
  try {
    return { data: await fetchSingleFile(name, version), version };
  } catch (err) {
    if (version === PINNED_VERSION || cachedVersion >= PINNED_VERSION) throw err;
    return { data: await fetchSingleFile(name, PINNED_VERSION), version: PINNED_VERSION };
  }
}

/**
 * Cached entries are fresh for 7 days, and only while they match the published
 * version. When that version is unknown (e.g. offline), age alone decides.
 */
function isFresh(entry: GameDataEntry, published: number | null): boolean {
  if (Date.now() - entry.fetchedAt >= CACHE_MAX_AGE) return false;
  return published === null || entry.version === published;
}

/**
 * Fetch all CDN game data files. Uses cache when fresh, fetches from CDN otherwise.
 * Reports progress via callback.
 */
export async function fetchAllGameData(
  onProgress?: (progress: FetchProgress) => void,
): Promise<Record<CdnFileName, unknown>> {
  const published = await fetchPublishedVersion();
  const target = published ?? PINNED_VERSION;
  activeVersion = target;

  const result: Partial<Record<CdnFileName, unknown>> = {};
  const errors: string[] = [];
  let loaded = 0;

  // Fetch all files, using cache for still-fresh individual files
  const promises = CDN_FILES.map(async (name) => {
    const entry = await getGameDataEntry(name);
    if (entry && isFresh(entry, published)) {
      result[name] = entry.data;
      if (name === 'items') activeVersion = entry.version ?? target;
      loaded++;
      onProgress?.({ total: CDN_FILES.length, loaded, current: name, errors });
      return;
    }

    try {
      onProgress?.({ total: CDN_FILES.length, loaded, current: name, errors });
      const { data, version } = await fetchWithFallback(name, target, entry?.version ?? 0);
      await saveGameData(name, data, version);
      result[name] = data;
      if (name === 'items') activeVersion = version;
      loaded++;
      onProgress?.({ total: CDN_FILES.length, loaded, current: name, errors });
    } catch (err) {
      // Fall back to stale cache if available
      if (entry) {
        result[name] = entry.data;
        loaded++;
        errors.push(`${name}: using stale cache`);
      } else {
        errors.push(`${name}: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
      onProgress?.({ total: CDN_FILES.length, loaded, current: name, errors });
    }
  });

  await Promise.all(promises);

  // Check that all critical files loaded
  const missing = CDN_FILES.filter((name) => !(name in result));
  if (missing.length > 0) {
    throw new Error(`Failed to load required game data: ${missing.join(', ')}`);
  }

  return result as Record<CdnFileName, unknown>;
}

/** Clear all cached game data */
export async function clearGameDataCache(): Promise<void> {
  await db.gameData.clear();
}
