import * as Application from 'expo-application';
import * as FileSystem from 'expo-file-system/legacy';
import { CachedScreenData, ScreenData } from './api';
import { API_BASE_URL, CACHE_DIR, CDN_URL, IMAGE_FIELD_KEYS, CONCURRENT_IMAGES, getDataFilePath, getImageFilePath } from './api.config';

// --- File System Operations ---
export const ensureCacheDir = async () => {
  const dirInfo = await FileSystem.getInfoAsync(CACHE_DIR);
  if (!dirInfo.exists) {
    await FileSystem.makeDirectoryAsync(CACHE_DIR, { intermediates: true });
  }
};

export const saveToCache = async (cacheKey: string, data: CachedScreenData) => {
  try {
    const filePath = getDataFilePath(cacheKey);
    await FileSystem.writeAsStringAsync(filePath, JSON.stringify(data));
  } catch (error) {
    // Cache save failed - continue without cache
  }
};

export const loadFromCache = async (cacheKey: string): Promise<CachedScreenData | null> => {
  try {
    const filePath = getDataFilePath(cacheKey);
    const fileInfo = await FileSystem.getInfoAsync(filePath);
    if (fileInfo.exists) {
      const cachedData = await FileSystem.readAsStringAsync(filePath);
      return JSON.parse(cachedData) as CachedScreenData;
    }
  } catch (error) {
    // Cache load failed - return null
  }
  return null;
};

export const performCacheIntegrityCheck = async (): Promise<boolean> => {
      try {
        // Check if cache version is valid
        const isVersionValid = await isCacheVersionValid();
        const cacheDirInfo = await FileSystem.getInfoAsync(CACHE_DIR);
        return true ? isVersionValid && cacheDirInfo.exists : false;
      } catch {
        return false;
      }
    };

// --- API & Image Processing ---

// PocketBase returns dates as "2025-08-04 12:34:56.789Z", which Hermes can't
// parse, and stores empty dates as ''. Convert them to ISO strings or null.
const normalizeDates = (record: any) => {
    for (const key of ['date_created', 'date_updated']) {
        if (key in record) {
            record[key] = record[key] ? String(record[key]).replace(' ', 'T') : null;
        }
    }
    return record;
}

const fetchRecords = async (collection: string, params: Record<string, string> = {}): Promise<any[]> => {
    const query = Object.entries({ perPage: '1000', skipTotal: '1', ...params })
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join('&');
    const url = `${API_BASE_URL}/collections/${collection}/records?${query}`;

    const response = await fetch(url);

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP error! status: ${response.status}, body: ${errorText}`);
    }

    const result = await response.json();
    return result.items.map(normalizeDates);
}

// Image fields are relations to directus_files; expanding them returns the file's filename_disk.
const EXPAND_IMAGES = { expand: IMAGE_FIELD_KEYS.join(',') };

export const fetchFullData = async <T extends ScreenData>(endpoint: string, isCollection: boolean): Promise<T | null> => {
    const items = await fetchRecords(endpoint, EXPAND_IMAGES);

    if (endpoint === 'rules') {
        // Directus served this screen from a custom endpoint: the `rules` singleton
        // with every `rule` record nested under `rules`.
        const rules = await fetchRecords('rule', EXPAND_IMAGES);
        return items[0] ? { ...items[0], rules } as T : null;
    }

    return (isCollection ? items : items[0] ?? null) as T | null;
}

export const fetchMetadata = async (endpoint: string): Promise<{ id: string; date_updated: string | null }[]> => {
    return await fetchRecords(endpoint, { fields: 'id,date_updated' });
}

export const fetchItemsByIds = async <T>(endpoint: string, ids: string[]): Promise<T[]> => {
    if (ids.length === 0) return [];
    const filter = `(${ids.map(id => `id='${id}'`).join('||')})`;
    return await fetchRecords(endpoint, { ...EXPAND_IMAGES, filter });
}

const downloadImage = async (screenName: string, imageId: string, filename: string): Promise<string | undefined> => {
  try {
    const localPath = getImageFilePath(screenName, imageId);
    const downloadResult = await FileSystem.downloadAsync(`${CDN_URL}/${filename}`, localPath);
    return downloadResult.status === 200 ? localPath : undefined;
  } catch (error) {
    // Image download failed
  }
  return undefined;
};

export const processAndCacheImages = async (screenName: string, data: any[], existingImagePaths: Record<string, string> = {}) => {
  await ensureCacheDir();
  const imagePaths = { ...existingImagePaths };
  const imagesToDownload: { imageId: string, filename: string, screenName: string }[] = [];
  
  const collectImages = (item: any) => {
    if (!item || typeof item !== 'object') return;

    for (const key of IMAGE_FIELD_KEYS) {
      const filename = item.expand?.[key]?.filename_disk;
      if (item[key] && typeof item[key] === 'string' && filename && !imagePaths[item[key]]) {
        imagesToDownload.push({ imageId: item[key], filename, screenName });
      }
    }

    for (const key in item) {
      if (Array.isArray(item[key])) {
        for (const subItem of item[key]) {
          collectImages(subItem);
        }
      }
    }
  };

  // First pass: collect all images that need downloading
  for (const topLevelItem of data) {
    collectImages(topLevelItem);
  }

  // Second pass: download images in batches
  const downloadImageBatch = async (imageBatch: { imageId: string, filename: string, screenName: string }[]) => {
    const downloadPromises = imageBatch.map(async ({ imageId, filename, screenName: imgScreenName }) => {
      const localPath = await downloadImage(imgScreenName, imageId, filename);
      if (localPath) {
        imagePaths[imageId] = localPath;
      }
    });
    
    await Promise.allSettled(downloadPromises);
  };

  await processBatch(imagesToDownload, CONCURRENT_IMAGES, downloadImageBatch);
  
  return imagePaths;
};

// --- Sync Logic ---

export const fetchSingletonMetadata = async (endpoint: string): Promise<{ date_updated: string | null } | null> => {
    const items = await fetchRecords(endpoint, { fields: 'date_updated' });
    return items[0] ?? null;
}

export const determineSyncActions = (localData: any[], remoteItems: any[]) => {
    const localItemMap = new Map(localData.map(item => [item.id, item.date_updated]));
    const remoteItemMap = new Map(remoteItems.map(item => [item.id, item.date_updated]));

    const itemsToFetchIds = remoteItems
        .filter(remoteItem => {
            // If the item isn't in our local cache at all, fetch it.
            if (!localItemMap.has(remoteItem.id)) {
                return true;
            }
            
            const localTimestamp = localItemMap.get(remoteItem.id);
            const remoteTimestamp = remoteItem.date_updated;

            // If the remote timestamp is null, we can't be "more updated". Don't fetch.
            if (remoteTimestamp === null) {
                return false;
            }
            
            // If local is null but remote has a new timestamp, fetch it.
            if (localTimestamp === null) {
                return true;
            }
            
            // Both have timestamps, so compare them directly.
            return new Date(remoteTimestamp) > new Date(localTimestamp);
        })
        .map(item => item.id);

    const itemsToDeleteIds = Array.from(localItemMap.keys()).filter(
        localId => !remoteItemMap.has(localId)
    );

    return { itemsToFetchIds, itemsToDeleteIds, remoteItemMap };
}

export const mergeUpdates = (localData: any[], fetchedItems: any[], itemsToDeleteIds: (string | number)[]) => {
    // 1. Create a map of the newly fetched items for quick lookup.
    const fetchedItemsMap = new Map(fetchedItems.map(item => [item.id, item]));

    // 2. Filter out deleted items and update existing items from the local data.
    const updatedLocalData = localData
        .filter(item => !itemsToDeleteIds.includes(item.id))
        .map(item => fetchedItemsMap.get(item.id) || item); // Replace with fetched item if it exists, otherwise keep local.

    // 3. Identify brand new items that were not in the original local data.
    const localDataMap = new Map(localData.map(item => [item.id, item]));
    const newItems = fetchedItems.filter(item => !localDataMap.has(item.id));

    // 4. Combine the updated list with the brand new items.
    return [...updatedLocalData, ...newItems];
};

// --- Batch Processing Utility ---

export const processBatch = async <T>(
  items: T[],
  batchSize: number,
  processor: (batch: T[]) => Promise<any>
): Promise<any[]> => {
  const results = [];
  
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.allSettled(
      batch.map(item => processor([item]))
    );
    results.push(...batchResults);
  }
  
  return results;
};

// --- App Version & Cache Management ---

const VERSION_FILE_PATH = `${CACHE_DIR}/app_version.json`;

export const getCurrentAppVersion = () => {
    const version = Application.nativeApplicationVersion || '1.0.0';
    const buildNumber = Application.nativeBuildVersion || '1';
    return `${version}-${buildNumber}`;
};

export const getCacheVersion = async (): Promise<string | null> => {
    try {
        const fileInfo = await FileSystem.getInfoAsync(VERSION_FILE_PATH);
        if (fileInfo.exists) {
            const versionData = await FileSystem.readAsStringAsync(VERSION_FILE_PATH);
            const parsed = JSON.parse(versionData);
            return parsed.version || null;
        }
    } catch (error) {
        console.warn('Failed to read cache version:', error);
    }
    return null;
};

export const saveCacheVersion = async (version: string) => {
    try {
        const versionData = {
            version,
            timestamp: new Date().toISOString()
        };
        await FileSystem.writeAsStringAsync(VERSION_FILE_PATH, JSON.stringify(versionData));
    } catch (error) {
        console.warn('Failed to save cache version:', error);
    }
};

export const isCacheVersionValid = async (): Promise<boolean> => {
    try {
        const currentVersion = getCurrentAppVersion();
        const cachedVersion = await getCacheVersion();
        
        if (!cachedVersion) {
            console.log('No cached version found - cache invalid');
            return false;
        }
        
        const isValid = currentVersion === cachedVersion;
        console.log(`Version check: current=${currentVersion}, cached=${cachedVersion}, valid=${isValid}`);
        return isValid;
    } catch (error) {
        console.warn('Failed to validate cache version:', error);
        return false;
    }
};

export const wipeCache = async () => {
    try {
        console.log('🗑️ Wiping entire cache directory...');
        const dirInfo = await FileSystem.getInfoAsync(CACHE_DIR);
        if (dirInfo.exists) {
            await FileSystem.deleteAsync(CACHE_DIR, { idempotent: true });
            console.log('✅ Cache directory wiped successfully');
        }
        // Recreate the cache directory
        await ensureCacheDir();
        console.log('✅ Cache directory recreated');
    } catch (error) {
        console.error('❌ Failed to wipe cache:', error);
        throw error;
    }
};