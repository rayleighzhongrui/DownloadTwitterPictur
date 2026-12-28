import { BasePlatform } from '../base-platform.js';
import {
  findTweetContainer,
  extractTweetMetadata,
  extractTweetImages,
  extractTweetVideoComponents,
  resolveTweetImageUrl
} from './twitter-detector.js';
import { fetchVideosFromTwitterAPI } from './twitter-api.js';
import { mapLimit } from '../../utils/concurrency.js';
import { t } from '../../utils/i18n.js';

const DOWNLOAD_CONCURRENCY = 3;
const VIDEO_CACHE_TTL_MS = 3600000;

// 模块级视频缓存：跨平台实例共享，按 tweetId 存储去重后的视频数组
const tweetVideoCache = new Map();
let registeredWindow = null;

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

  tweetVideoCache.set(tweetId, { videos, timestamp: now });
}

function cacheVideoData(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload.videos)) {
    for (const item of payload.videos) {
      cacheSingleVideo(item, payload.tweetId);
    }
    return;
  }
  cacheSingleVideo(payload);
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
  constructor({ downloader, retryManager }) {
    super({ name: 'twitter', downloader, retryManager });
    ensureMessageListener();

    // 拉取 inject.js 在 content script 启动前捕获的视频快照，弥补初始化时序竞争
    if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
      window.postMessage({ source: 'mh-content', type: 'mh:request-videos' }, window.location.origin);
    }
  }

  detectAction(event) {
    return Boolean(findTweetContainer(event.target));
  }

  async handleAction(event) {
    const tweetContainer = findTweetContainer(event.target);
    if (!tweetContainer) return false;

    const { authorId, tweetId, tweetTime } = extractTweetMetadata(tweetContainer);
    const images = extractTweetImages(tweetContainer);

    // 多图限流并发：单图失败不中断整批，进度按完成数上报
    let completedImages = 0;
    await mapLimit(images, DOWNLOAD_CONCURRENCY, async (img, i) => {
      const rawUrl = resolveTweetImageUrl(img);
      if (!rawUrl) {
        completedImages += 1;
        this.sendBatchProgress(`twitter:${tweetId}`, completedImages, images.length);
        return;
      }
      const imgUrl = new URL(rawUrl, window.location.origin);
      imgUrl.searchParams.set('name', 'orig');
      try {
        await this.downloadImage(imgUrl.toString(), {
          authorId,
          tweetId,
          tweetTime,
          pageIndex: i + 1,
          pageTotal: images.length
        });
      } catch (error) {
        await this.handleError(error, { action: 'downloadImage', url: imgUrl.toString() });
      } finally {
        completedImages += 1;
        this.sendBatchProgress(`twitter:${tweetId}`, completedImages, images.length);
      }
    });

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
