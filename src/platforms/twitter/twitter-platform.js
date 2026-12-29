import { BasePlatform } from '../base-platform.js';
import {
  findTweetContainer,
  extractTweetMetadata,
  extractTweetImages,
  extractTweetVideoComponents,
  resolveTweetImageUrl,
  normalizeMediaPath
} from './twitter-detector.js';
import { fetchVideosFromTwitterAPI } from './twitter-api.js';
import { ConfigManager, DEFAULT_TWITTER_ZIP_MODE, normalizeTwitterZipMode } from '../../core/config.js';
import { FilenameGenerator } from '../../core/filename-generator.js';
import { mapLimit } from '../../utils/concurrency.js';
import { resolveExtension } from '../../utils/file-type.js';
import { createZipStore, sanitizeEntryName, bytesToBase64 } from '../../utils/zip-store.js';
import { t } from '../../utils/i18n.js';

const DOWNLOAD_CONCURRENCY = 3;
const VIDEO_CACHE_TTL_MS = 3600000;
const MAX_MEDIA_CACHE_ENTRIES = 1000;
const MAX_DATA_URL_ZIP_BYTES = 16 * 1024 * 1024;
const BLOB_REVOKE_FALLBACK_MS = 60000;
const DEFAULT_TWITTER_FORMATS = ['account', 'tweetId'];

// 模块级媒体缓存：跨平台实例共享，按 tweetId 存储去重后的视频与图片数组
const tweetVideoCache = new Map();
const tweetPhotoCache = new Map();
const pendingBlobUrls = new Map();
const inFlightZipTweets = new Set();
let blobChannelUnsupported = false;
let registeredWindow = null;
let runtimeListenerRegistered = false;

export function resetTwitterPlatformState() {
  tweetVideoCache.clear();
  tweetPhotoCache.clear();
  inFlightZipTweets.clear();
  for (const timer of pendingBlobUrls.values()) {
    clearTimeout(timer);
  }
  pendingBlobUrls.clear();
  blobChannelUnsupported = false;
}

function isBlobChannelUnsupportedError(resultOrError) {
  if (resultOrError?.blobUnsupported === true) return true;
  const message = String(resultOrError?.error || resultOrError?.message || '');
  if (!message) return false;
  return /invalid[ _]url|invalid zip url|url protocol|url scheme|unsupported url|unsupported protocol|scheme.*not supported|blob.*(?:unsupported|invalid|not allowed|blocked|rejected)|cannot.*blob/i.test(message);
}

export function shouldZipTwitterImages(count, mode) {
  const normalized = normalizeTwitterZipMode(mode);
  if (normalized === 'off') return false;
  if (normalized === 'multi') return count >= 2;
  return count >= 5;
}

function normalizeResolution(resolution) {
  if (!resolution || resolution === 'unknown') return null;
  return resolution;
}

function isValidTweetId(tweetId) {
  return typeof tweetId === 'string' && /^\d+$/.test(tweetId);
}

function isAllowedVideoUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:'
      && url.hostname === 'video.twimg.com'
      && !url.pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

function isAllowedPhotoUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.hostname === 'pbs.twimg.com'
      && url.pathname.startsWith('/media/');
  } catch {
    return false;
  }
}

function getMediaKey(rawUrl) {
  try {
    return normalizeMediaPath(rawUrl);
  } catch {
    return rawUrl;
  }
}

function setBoundedCache(cache, key, value) {
  cache.set(key, value);
  if (cache.size > MAX_MEDIA_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function cacheSingleVideo(rawItem, fallbackTweetId) {
  if (!rawItem || typeof rawItem !== 'object') return;
  const tweetId = rawItem.tweetId ?? fallbackTweetId;
  // 只接受纯数字 tweetId 与 Twitter 视频 CDN 的非 HLS 地址
  if (!isValidTweetId(tweetId) || !isAllowedVideoUrl(rawItem.videoUrl)) return;

  const now = Date.now();
  const entry = tweetVideoCache.get(tweetId);
  const videos = entry && (now - entry.timestamp < VIDEO_CACHE_TTL_MS)
    ? entry.videos.slice()
    : [];

  const normalized = {
    tweetId,
    videoUrl: rawItem.videoUrl,
    resolution: normalizeResolution(rawItem.resolution),
    mediaIndex: typeof rawItem.mediaIndex === 'number' ? rawItem.mediaIndex : null,
    poster: typeof rawItem.poster === 'string' ? rawItem.poster : null,
    timestamp: now
  };

  const existingIndex = videos.findIndex(item => item.videoUrl === normalized.videoUrl);
  if (existingIndex >= 0) {
    const existing = videos[existingIndex];
    videos[existingIndex] = {
      ...existing,
      ...normalized,
      resolution: normalized.resolution ?? existing.resolution ?? null,
      mediaIndex: normalized.mediaIndex ?? existing.mediaIndex ?? null,
      poster: normalized.poster ?? existing.poster ?? null
    };
  } else {
    videos.push(normalized);
  }

  setBoundedCache(tweetVideoCache, tweetId, { videos, timestamp: now });
}

function cacheSinglePhoto(rawItem, fallbackTweetId) {
  if (!rawItem || typeof rawItem !== 'object') return;
  const tweetId = rawItem.tweetId ?? fallbackTweetId;
  if (!isValidTweetId(tweetId) || !isAllowedPhotoUrl(rawItem.url)) return;

  const now = Date.now();
  const entry = tweetPhotoCache.get(tweetId);
  const photos = entry && (now - entry.timestamp < VIDEO_CACHE_TTL_MS)
    ? entry.photos.slice()
    : [];

  const normalized = {
    tweetId,
    type: 'photo',
    url: rawItem.url,
    mediaIndex: typeof rawItem.mediaIndex === 'number' ? rawItem.mediaIndex : null,
    width: typeof rawItem.width === 'number' ? rawItem.width : null,
    height: typeof rawItem.height === 'number' ? rawItem.height : null,
    timestamp: now
  };

  const key = getMediaKey(normalized.url);
  const existingIndex = photos.findIndex(item => getMediaKey(item.url) === key);
  if (existingIndex >= 0) {
    const existing = photos[existingIndex];
    photos[existingIndex] = {
      ...existing,
      ...normalized,
      mediaIndex: existing.mediaIndex ?? normalized.mediaIndex ?? null,
      width: normalized.width ?? existing.width ?? null,
      height: normalized.height ?? existing.height ?? null
    };
  } else {
    photos.push(normalized);
  }

  photos.sort((a, b) => {
    const ai = typeof a.mediaIndex === 'number' ? a.mediaIndex : Number.MAX_SAFE_INTEGER;
    const bi = typeof b.mediaIndex === 'number' ? b.mediaIndex : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });

  setBoundedCache(tweetPhotoCache, tweetId, { photos, timestamp: now });
}

function cacheVideoData(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload.photos)) {
    for (const photo of payload.photos) {
      cacheSinglePhoto(photo, payload.tweetId);
    }
  }
  if (Array.isArray(payload.videos)) {
    for (const item of payload.videos) {
      cacheSingleVideo(item, payload.tweetId);
    }
    return;
  }
  cacheSingleVideo(payload);
}

function trackBlobUrl(blobUrl) {
  if (pendingBlobUrls.has(blobUrl)) return;
  const timer = setTimeout(() => {
    revokeTrackedBlobUrl(blobUrl);
  }, BLOB_REVOKE_FALLBACK_MS);
  if (typeof timer.unref === 'function') timer.unref();
  pendingBlobUrls.set(blobUrl, timer);
}

function revokeTrackedBlobUrl(blobUrl) {
  if (!blobUrl) return;
  const timer = pendingBlobUrls.get(blobUrl);
  if (timer) {
    clearTimeout(timer);
    pendingBlobUrls.delete(blobUrl);
  }
  if (typeof URL?.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // Ignore revoke errors if URL is already invalid
    }
  }
}

function ensureRuntimeListener() {
  if (runtimeListenerRegistered) return;
  if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage?.addListener) return;
  runtimeListenerRegistered = true;
  chrome.runtime.onMessage.addListener(message => {
    if (message?.action === 'revokeBlobUrl' && message.url) {
      revokeTrackedBlobUrl(message.url);
    }
  });
}

// inject.js 运行在 MAIN world：按需在实例化 TwitterPlatform 时注册一次，避免 Pixiv 页面挂载无用监听
function ensureMessageListener() {
  if (typeof window === 'undefined' || registeredWindow === window) return;
  registeredWindow = window;

  window.addEventListener('message', event => {
    // Vitest happy-dom 下 window 为 Proxy 而 event.source 为底层 GlobalWindow，二者均等于 currentTarget
    const isSameWindow = Boolean(event.source)
      && (event.source === window || (event.currentTarget && event.source === event.currentTarget));
    if (!isSameWindow) return;
    if (event.origin && window.location?.origin && event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== 'mh-inject') return;

    if (data.type === 'mh:video-captured') {
      cacheVideoData(data.payload);
    } else if (data.type === 'mh:video-snapshot') {
      (Array.isArray(data.payload) ? data.payload : []).forEach(item => cacheVideoData(item));
    }
  });
}

function toOrigUrl(rawUrl) {
  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'https://x.com';
  const imgUrl = new URL(rawUrl, origin);
  if (imgUrl.protocol === 'http:') {
    imgUrl.protocol = 'https:';
  }
  imgUrl.searchParams.set('name', 'orig');
  return imgUrl.toString();
}

export function mergeTweetImages(l1Photos = [], l2DomImages = []) {
  const sortedL1 = l1Photos.slice().sort((a, b) => {
    const ai = typeof a.mediaIndex === 'number' ? a.mediaIndex : Number.MAX_SAFE_INTEGER;
    const bi = typeof b.mediaIndex === 'number' ? b.mediaIndex : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });

  const merged = [];
  const seenKeys = new Set();

  for (const photo of sortedL1) {
    if (!photo?.url || !isAllowedPhotoUrl(photo.url)) continue;
    const key = getMediaKey(photo.url);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push({
      url: toOrigUrl(photo.url),
      mediaIndex: typeof photo.mediaIndex === 'number' ? photo.mediaIndex : null,
      source: 'l1'
    });
  }

  for (const img of l2DomImages) {
    const rawUrl = typeof img === 'string' ? img : resolveTweetImageUrl(img);
    if (!rawUrl) continue;
    const key = getMediaKey(rawUrl);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push({
      url: toOrigUrl(rawUrl),
      mediaIndex: null,
      source: 'l2'
    });
  }

  const hasL1Index = merged.some(item => item.mediaIndex !== null);
  if (hasL1Index) {
    let maxPageIndex = 0;
    for (const item of merged) {
      if (item.mediaIndex !== null) {
        maxPageIndex = Math.max(maxPageIndex, item.mediaIndex + 1);
      }
    }
    const indexed = merged.map(item => {
      if (item.mediaIndex !== null) {
        return { ...item, pageIndex: item.mediaIndex + 1 };
      }
      maxPageIndex += 1;
      return { ...item, pageIndex: maxPageIndex };
    });
    const pageTotal = Math.max(indexed.length, maxPageIndex);
    return indexed.map(item => ({ ...item, pageTotal }));
  }

  return merged.map((item, i) => ({
    ...item,
    pageIndex: i + 1,
    pageTotal: merged.length
  }));
}

function extensionFromMime(mime) {
  if (!mime) return null;
  const clean = mime.split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpeg' || clean === 'image/jpg') return 'jpg';
  if (clean === 'image/png') return 'png';
  if (clean === 'image/webp') return 'webp';
  if (clean === 'image/gif') return 'gif';
  return null;
}

function buildImageCandidateUrls(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'pbs.twimg.com' && parsed.searchParams.get('format') === 'webp') {
      const jpgUrl = new URL(parsed.toString());
      jpgUrl.searchParams.set('format', 'jpg');
      jpgUrl.searchParams.set('name', 'orig');

      const pngUrl = new URL(parsed.toString());
      pngUrl.searchParams.set('format', 'png');
      pngUrl.searchParams.set('name', 'orig');

      return [jpgUrl.toString(), pngUrl.toString()];
    }
  } catch {
    return [rawUrl];
  }
  return [rawUrl];
}

function extractPosterStem(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const url = new URL(rawUrl, 'https://x.com');
    const cleanPath = url.pathname.split(':')[0];
    const lastSegment = cleanPath.split('/').pop() || '';
    const stem = lastSegment.replace(/\.(jpg|jpeg|png|webp|gif)$/i, '');
    return stem || null;
  } catch {
    return null;
  }
}

function matchVideosToComponents(availableVideos, videoElements) {
  const assignments = new Array(videoElements.length).fill(null);
  const usedUrls = new Set();

  // 第一轮：优先按 poster 文件名干匹配（区分多视频与 GIF 混合顺序）
  for (let i = 0; i < videoElements.length; i += 1) {
    const posterStem = extractPosterStem(videoElements[i]?.getAttribute?.('poster') || videoElements[i]?.poster);
    if (!posterStem) continue;
    const match = availableVideos.find(v => !usedUrls.has(v.videoUrl) && extractPosterStem(v.poster) === posterStem);
    if (match) {
      assignments[i] = match;
      usedUrls.add(match.videoUrl);
    }
  }

  // 第二轮：按 mediaIndex 精确匹配
  for (let i = 0; i < videoElements.length; i += 1) {
    if (assignments[i]) continue;
    const match = availableVideos.find(v => !usedUrls.has(v.videoUrl) && v.mediaIndex === i);
    if (match) {
      assignments[i] = match;
      usedUrls.add(match.videoUrl);
    }
  }

  // 第三轮：按顺序分配首个未占用视频，避免乱序且缺 poster 时漏配空闲视频
  for (let i = 0; i < videoElements.length; i += 1) {
    if (assignments[i]) continue;
    const candidate = availableVideos.find(v => !usedUrls.has(v.videoUrl));
    if (candidate) {
      assignments[i] = candidate;
      usedUrls.add(candidate.videoUrl);
    }
  }

  return assignments;
}

export class TwitterPlatform extends BasePlatform {
  constructor({ downloader, retryManager, configManager, filenameGenerator } = {}) {
    super({ name: 'twitter', downloader, retryManager });
    this.configManager = configManager || new ConfigManager();
    this.filenameGenerator = filenameGenerator || new FilenameGenerator();
    ensureMessageListener();
    ensureRuntimeListener();

    // 拉取 inject.js 在 content script 启动前捕获的视频/图片快照，弥补初始化时序竞争
    if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
      window.postMessage({ source: 'mh-content', type: 'mh:request-videos' }, window.location.origin);
    }
  }

  detectAction(event) {
    return Boolean(findTweetContainer(event.target));
  }

  sendRuntimeMessage(payload) {
    try {
      chrome?.runtime?.sendMessage?.(payload);
    } catch {
      // Extension context may be invalidated during navigation
    }
  }

  async getZipModeSafe() {
    try {
      if (typeof this.configManager?.getTwitterZipMode === 'function') {
        return normalizeTwitterZipMode(await this.configManager.getTwitterZipMode());
      }
    } catch {
      // Fallback in tests without storage stub
    }
    return DEFAULT_TWITTER_ZIP_MODE;
  }

  async getTwitterFormatsSafe() {
    try {
      if (typeof this.configManager?.getFilenameFormats === 'function') {
        const formats = await this.configManager.getFilenameFormats();
        if (Array.isArray(formats?.twitterFilenameFormat)) {
          return formats.twitterFilenameFormat;
        }
      }
    } catch {
      // Fallback in tests without storage stub
    }
    return [...DEFAULT_TWITTER_FORMATS];
  }

  getPhotosFromCache(tweetId) {
    const cached = tweetPhotoCache.get(tweetId);
    if (!cached) return [];
    if (Date.now() - cached.timestamp < VIDEO_CACHE_TTL_MS) {
      return cached.photos;
    }
    tweetPhotoCache.delete(tweetId);
    return [];
  }

  async downloadImagesIndividually(resolvedImages, metadata) {
    let completedImages = 0;
    const total = resolvedImages.length;
    await mapLimit(resolvedImages, DOWNLOAD_CONCURRENCY, async item => {
      try {
        await this.downloadImage(item.url, {
          ...metadata,
          pageIndex: item.pageIndex,
          pageTotal: item.pageTotal
        });
      } catch (error) {
        await this.handleError(error, { action: 'downloadImage', url: item.url });
      } finally {
        completedImages += 1;
        this.sendBatchProgress(`twitter:${metadata.tweetId}`, completedImages, total);
      }
    });
  }

  async fetchImageBytesForZip(item, signal) {
    const candidates = buildImageCandidateUrls(item.url);
    let lastError = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const targetUrl = candidates[i];
      const response = await fetch(targetUrl, signal ? { signal } : undefined);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        lastError = error;
        if (response.status === 404 && i < candidates.length - 1) {
          continue;
        }
        throw error;
      }

      const contentType = (response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('image/')) {
        throw new Error(`Invalid content-type: ${contentType || 'unknown'}`);
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      const ext = extensionFromMime(contentType) || resolveExtension(targetUrl, 'image');
      return { bytes, ext, url: targetUrl };
    }

    throw lastError || new Error('Failed to fetch image');
  }

  async downloadImagesAsZip(resolvedImages, metadata, filenameFormats) {
    const total = resolvedImages.length;
    let completed = 0;
    let accumulatedBytes = 0;
    let abortedForSize = false;
    const abortController = typeof AbortController === 'function' ? new AbortController() : null;

    this.sendRuntimeMessage({ action: 'zipStatus', stage: 'progress', current: 0, total });

    const fetched = await mapLimit(resolvedImages, DOWNLOAD_CONCURRENCY, async item => {
      if (abortedForSize) return null;
      try {
        const result = await this.fetchImageBytesForZip(item, abortController?.signal);
        accumulatedBytes += result.bytes.byteLength;
        if (blobChannelUnsupported && accumulatedBytes > MAX_DATA_URL_ZIP_BYTES) {
          abortedForSize = true;
          abortController?.abort();
          return null;
        }

        const rawName = this.filenameGenerator.generate({
          platform: 'twitter',
          formats: filenameFormats,
          metadata: {
            ...metadata,
            pageIndex: item.pageIndex,
            pageTotal: item.pageTotal
          },
          type: 'image',
          extension: result.ext,
          url: result.url
        });

        return {
          name: sanitizeEntryName(rawName, `image_p${String(item.pageIndex).padStart(2, '0')}.${result.ext}`),
          data: result.bytes,
          item
        };
      } catch (error) {
        if (abortedForSize || error?.name === 'AbortError') return null;
        await this.handleError(error, { action: 'fetchImageForZip', url: item.url });
        return null;
      } finally {
        completed += 1;
        if (!abortedForSize) {
          this.sendRuntimeMessage({ action: 'zipStatus', stage: 'progress', current: completed, total });
        }
      }
    });

    if (abortedForSize) {
      this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
      this.sendRuntimeMessage({
        action: 'notify',
        level: 'warning',
        title: t('notifZipFallbackSizeTitle', [], 'ZIP too large'),
        message: t('notifZipFallbackSizeMessage', [], 'Total image size exceeds 16MB. Falling back to individual downloads.')
      });
      await this.downloadImagesIndividually(resolvedImages, metadata);
      return;
    }

    const succeeded = fetched.filter(Boolean);
    const missingCount = total - succeeded.length;

    if (succeeded.length === 0) {
      this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
      this.sendRuntimeMessage({
        action: 'notify',
        level: 'error',
        title: t('notifFailedTitle', [], 'Download failed'),
        message: t('notifZipAllFailed', [], 'All images failed to fetch; ZIP was not created.')
      });
      return;
    }

    // Only one image succeeded: save it directly instead of wrapping a single file in a ZIP
    if (succeeded.length === 1) {
      const only = succeeded[0];
      this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
      let singleSucceeded = false;
      try {
        await this.downloadImage(only.item.url, {
          ...metadata,
          pageIndex: only.item.pageIndex,
          pageTotal: only.item.pageTotal
        });
        singleSucceeded = true;
      } catch (error) {
        await this.handleError(error, { action: 'downloadImage', url: only.item.url });
      }
      if (!singleSucceeded) {
        this.sendRuntimeMessage({
          action: 'notify',
          level: 'error',
          title: t('notifFailedTitle', [], 'Download failed'),
          message: t('notifZipAllFailed', [], 'All images failed to fetch; ZIP was not created.')
        });
      } else if (missingCount > 0) {
        this.sendRuntimeMessage({
          action: 'notify',
          level: 'warning',
          title: t('notifZipDoneTitle', [], 'ZIP download'),
          message: t('notifZipSinglePartialMessage', [String(missingCount)], `Only 1 image downloaded (${missingCount} failed)`)
        });
      }
      return;
    }

    this.sendRuntimeMessage({ action: 'zipStatus', stage: 'packing', current: total, total });
    const zipBytes = createZipStore(succeeded);
    const zipFilename = this.filenameGenerator.generate({
      platform: 'twitter',
      formats: filenameFormats,
      metadata: { ...metadata, pageTotal: 1, pageIndex: 1 },
      type: 'image',
      extension: 'zip'
    });

    const baseZipMeta = {
      ...metadata,
      platform: 'twitter',
      successCount: succeeded.length,
      missingCount,
      totalCount: total
    };

    // Channel A: page-origin Blob URL -> SW chrome.downloads (zero manifest change)
    if (!blobChannelUnsupported && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
      const blob = new Blob([zipBytes], { type: 'application/zip' });
      const blobUrl = URL.createObjectURL(blob);
      trackBlobUrl(blobUrl);
      let channelAResponse = null;
      let channelAError = null;
      try {
        channelAResponse = await this.downloader.downloadZip({
          url: blobUrl,
          filename: zipFilename,
          metadata: { ...baseZipMeta, allowFallback: true }
        });
        if (channelAResponse?.success) return;
      } catch (error) {
        channelAError = error;
      }

      revokeTrackedBlobUrl(blobUrl);
      const failure = channelAError || channelAResponse;
      if (!isBlobChannelUnsupportedError(failure)) {
        this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
        if (channelAError) {
          throw channelAError;
        }
        return;
      }

      console.debug('[TwitterPlatform] Channel A ZIP download unsupported, falling back:', failure?.error || failure?.message || 'unknown error');
      blobChannelUnsupported = true;
    }

    // Channel B: chunked base64 data: URL (<= 16MB guard)
    if (zipBytes.byteLength <= MAX_DATA_URL_ZIP_BYTES) {
      const dataUrl = `data:application/zip;base64,${bytesToBase64(zipBytes)}`;
      await this.downloader.downloadZip({
        url: dataUrl,
        filename: zipFilename,
        metadata: { ...baseZipMeta, allowFallback: false }
      });
      return;
    }

    // > 16MB circuit breaker: fall back to individual URL downloads
    this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
    this.sendRuntimeMessage({
      action: 'notify',
      level: 'warning',
      title: t('notifZipFallbackSizeTitle', [], 'ZIP too large'),
      message: t('notifZipFallbackSizeMessage', [], 'Total image size exceeds 16MB. Falling back to individual downloads.')
    });
    await this.downloadImagesIndividually(resolvedImages, metadata);
  }

  async handleAction(event) {
    const tweetContainer = findTweetContainer(event.target);
    if (!tweetContainer) return false;

    const { authorId, tweetId, tweetTime } = extractTweetMetadata(tweetContainer);
    const metadata = { authorId, tweetId, tweetTime };
    const domImages = extractTweetImages(tweetContainer);
    const cachedPhotos = this.getPhotosFromCache(tweetId);
    const resolvedImages = mergeTweetImages(cachedPhotos, domImages);

    if (resolvedImages.length > 0) {
      const zipMode = await this.getZipModeSafe();
      const useZip = shouldZipTwitterImages(resolvedImages.length, zipMode)
        && typeof this.downloader?.downloadZip === 'function';

      if (useZip) {
        const zipLockKey = tweetId || tweetContainer || resolvedImages[0]?.url;
        if (inFlightZipTweets.has(zipLockKey)) {
          return true;
        }
        inFlightZipTweets.add(zipLockKey);
        try {
          const filenameFormats = await this.getTwitterFormatsSafe();
          await this.downloadImagesAsZip(resolvedImages, metadata, filenameFormats);
        } catch (error) {
          this.sendRuntimeMessage({ action: 'zipStatus', stage: 'clear' });
          await this.handleError(error, { action: 'downloadZip', url: `twitter:${tweetId}` });
        } finally {
          inFlightZipTweets.delete(zipLockKey);
        }
      } else {
        await this.downloadImagesIndividually(resolvedImages, metadata);
      }
    }

    const videoComponents = extractTweetVideoComponents(tweetContainer);
    const videoElements = videoComponents.map(videoComponent => (
      videoComponent.tagName === 'VIDEO'
        ? videoComponent
        : videoComponent.querySelector('video')
    ));
    const activeVideos = videoElements.filter(Boolean);
    if (activeVideos.length === 0) return true;

    const cachedVideos = this.getVideosFromCache(tweetId);
    const cachedAssignments = cachedVideos.length > 0
      ? matchVideosToComponents(cachedVideos, activeVideos)
      : new Array(activeVideos.length).fill(null);

    let apiVideos = null;
    let apiAssignments = null;
    const downloadedUrls = new Set();

    for (let i = 0; i < activeVideos.length; i += 1) {
      const video = activeVideos[i];
      const cachedVideo = cachedAssignments[i];
      if (cachedVideo) {
        downloadedUrls.add(cachedVideo.videoUrl);
        try {
          await this.downloadVideo(cachedVideo.videoUrl, {
            resolution: normalizeResolution(cachedVideo.resolution),
            authorId,
            tweetId,
            tweetTime
          });
        } catch (error) {
          await this.handleError(error, { action: 'downloadVideo', url: cachedVideo.videoUrl });
        }
        continue;
      }

      // 未播放时 videoWidth 可能为 0，此时不上分辨率后缀
      const resolution = video.videoWidth
        ? `${video.videoWidth}x${video.videoHeight}`
        : null;
      try {
        if (apiVideos === null) {
          apiVideos = await this.fetchApiVideos(tweetId);
          apiAssignments = apiVideos.length > 0
            ? matchVideosToComponents(apiVideos, activeVideos)
            : new Array(activeVideos.length).fill(null);
        }
        const matchedApi = apiAssignments[i];
        if (matchedApi && !downloadedUrls.has(matchedApi.videoUrl)) {
          downloadedUrls.add(matchedApi.videoUrl);
          await this.downloadVideo(matchedApi.videoUrl, {
            resolution: normalizeResolution(matchedApi.resolution) || resolution,
            authorId,
            tweetId,
            tweetTime
          });
          continue;
        }
        const src = video.currentSrc || video.src || '';
        if (isAllowedVideoUrl(src) && !downloadedUrls.has(src)) {
          downloadedUrls.add(src);
          await this.downloadVideo(src, { resolution, authorId, tweetId, tweetTime });
        }
      } catch (error) {
        await this.handleError(error, { action: 'downloadVideo', url: video.poster || video.src || '' });
      }
    }

    return true;
  }

  getVideosFromCache(tweetId) {
    const cached = tweetVideoCache.get(tweetId);
    if (!cached) return [];
    if (Date.now() - cached.timestamp < VIDEO_CACHE_TTL_MS) {
      return cached.videos;
    }
    tweetVideoCache.delete(tweetId);
    return [];
  }

  getVideoUrlFromCache(tweetId) {
    const videos = this.getVideosFromCache(tweetId);
    return videos[0] || null;
  }

  async fetchApiVideos(tweetId) {
    try {
      const videos = await fetchVideosFromTwitterAPI(tweetId);
      return Array.isArray(videos) ? videos : [];
    } catch (error) {
      console.log('Twitter API 方法失败:', error.message);
      return [];
    }
  }

  async downloadImage(url, metadata) {
    const candidates = buildImageCandidateUrls(url);
    if (!this.retryManager) {
      await this.downloader.downloadImage({ url: candidates[0], metadata: { ...metadata, platform: 'twitter' } });
      return;
    }

    await this.retryManager.retry(async () => {
      const primaryUrl = candidates[0];
      const response = await fetch(primaryUrl, { method: 'HEAD' });
      let targetUrl = primaryUrl;

      if (!response.ok) {
        const primaryError = new Error(`HTTP ${response.status}`);
        primaryError.status = response.status;

        if (response.status === 404 && candidates.length > 1) {
          const fallbackResponse = await fetch(candidates[1], { method: 'HEAD' });
          if (fallbackResponse.ok) {
            targetUrl = candidates[1];
          } else {
            throw primaryError;
          }
        } else {
          throw primaryError;
        }
      }

      await this.downloader.downloadImage({ url: targetUrl, metadata: { ...metadata, platform: 'twitter' } });
    }, {
      name: 'Twitter图片下载',
      onRetry: ({ attempt }) => {
        if (attempt === 1) {
          chrome.runtime.sendMessage({
            action: 'notify',
            level: 'warning',
            title: t('notifRetryTitle', [], '下载重试中'),
            message: t('notifRetryTwitter', [], 'Twitter 图片正在重试…')
          });
        }
      }
    });
  }

  async downloadVideo(url, metadata) {
    await this.downloader.downloadVideo({
      url,
      metadata: {
        ...metadata,
        resolution: normalizeResolution(metadata?.resolution),
        platform: 'twitter'
      }
    });
  }

  async attemptVideoDownload(metadata, resolution = null, videoEl = null) {
    const cachedVideo = this.getVideoUrlFromCache(metadata.tweetId);
    if (cachedVideo) {
      await this.downloadVideo(cachedVideo.videoUrl, {
        resolution: normalizeResolution(cachedVideo.resolution),
        ...metadata
      });
      return;
    }

    const videos = await this.fetchApiVideos(metadata.tweetId);
    if (videos.length > 0 && videos[0]?.videoUrl) {
      await this.downloadVideo(videos[0].videoUrl, {
        resolution: normalizeResolution(videos[0].resolution) || resolution,
        ...metadata
      });
      return;
    }

    // 最后兜底：GIF 等场景下 video 元素本身就是可直连的 mp4 地址（严格校验非 m3u8 的视频 CDN）
    const src = videoEl?.currentSrc || videoEl?.src || '';
    if (isAllowedVideoUrl(src)) {
      await this.downloadVideo(src, { resolution, ...metadata });
    }
  }
}
