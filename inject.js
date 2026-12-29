// inject.js - 在 MAIN world 中运行，拦截 Twitter 的 GraphQL 请求
// 这是必要的，因为只有 MAIN world 才能真正拦截页面的 fetch 和 XMLHttpRequest

(function() {
    'use strict';

    console.log('[MAIN World] 正在设置 GraphQL 拦截器...');

    // tweetId -> { videos, photos } 的本地缓存。
    // 1. CustomEvent.detail 无法跨 MAIN/ISOLATED world，使用 window.postMessage 通信
    // 2. content script 启动后会发送 mh:request-videos 拉取这份缓存补齐
    const mediaCache = new Map();
    const MAX_MEDIA_CACHE = 1000;

    function postToContentScript(type, payload) {
        window.postMessage({ source: 'mh-inject', type, payload }, window.location.origin);
    }

    function normalizePhotoKey(rawUrl) {
        if (!rawUrl || typeof rawUrl !== 'string') return '';
        try {
            const parsed = new URL(rawUrl, window.location.origin);
            const cleanPath = parsed.pathname.split(':')[0];
            return cleanPath.replace(/\.(jpg|jpeg|png|webp|gif)$/i, '');
        } catch {
            return rawUrl;
        }
    }

    function mergeTweetVideos(existing, incomingVideos) {
        const merged = existing.slice();
        for (const videoData of incomingVideos) {
            const idx = merged.findIndex(item => item.videoUrl === videoData.videoUrl);
            if (idx >= 0) {
                merged[idx] = { ...merged[idx], ...videoData };
            } else {
                merged.push(videoData);
            }
        }
        return merged;
    }

    function mergeTweetPhotos(existing, incomingPhotos) {
        const merged = existing.slice();
        for (const photoData of incomingPhotos) {
            const key = normalizePhotoKey(photoData.url);
            const idx = merged.findIndex(item => normalizePhotoKey(item.url) === key);
            if (idx >= 0) {
                const prev = merged[idx];
                merged[idx] = {
                    ...prev,
                    ...photoData,
                    mediaIndex: typeof prev.mediaIndex === 'number' ? prev.mediaIndex : photoData.mediaIndex,
                    width: photoData.width ?? prev.width ?? null,
                    height: photoData.height ?? prev.height ?? null
                };
            } else {
                merged.push(photoData);
            }
        }
        merged.sort((a, b) => {
            const ai = typeof a.mediaIndex === 'number' ? a.mediaIndex : Number.MAX_SAFE_INTEGER;
            const bi = typeof b.mediaIndex === 'number' ? b.mediaIndex : Number.MAX_SAFE_INTEGER;
            return ai - bi;
        });
        return merged;
    }

    function rememberAndEmitBatch(tweetId, incoming) {
        const incomingVideos = incoming?.videos || [];
        const incomingPhotos = incoming?.photos || [];
        if (!incomingVideos.length && !incomingPhotos.length) return;

        const prev = mediaCache.get(tweetId) || { videos: [], photos: [] };
        const mergedVideos = mergeTweetVideos(prev.videos, incomingVideos);
        const mergedPhotos = mergeTweetPhotos(prev.photos, incomingPhotos);

        mediaCache.set(tweetId, { videos: mergedVideos, photos: mergedPhotos });
        if (mediaCache.size > MAX_MEDIA_CACHE) {
            mediaCache.delete(mediaCache.keys().next().value);
        }

        if (mergedVideos.length > 0) {
            const primary = incomingVideos[0] || mergedVideos[0];
            postToContentScript('mh:video-captured', {
                ...primary,
                videos: mergedVideos,
                photos: mergedPhotos
            });
            console.log('[MAIN World] 捕获到视频:', tweetId, mergedVideos.length);
            return;
        }

        postToContentScript('mh:video-captured', {
            tweetId,
            videos: [],
            photos: mergedPhotos
        });
        console.log('[MAIN World] 捕获到图片:', tweetId, mergedPhotos.length);
    }

    // 响应 content script 的快照拉取请求
    window.addEventListener('message', function(event) {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== 'mh-content' || data.type !== 'mh:request-videos') return;
        const snapshot = [];
        for (const [tweetId, entry] of mediaCache.entries()) {
            if (entry.videos.length > 0) {
                entry.videos.forEach((video, index) => {
                    if (index === 0 && entry.photos.length > 0) {
                        snapshot.push({ ...video, photos: entry.photos });
                    } else {
                        snapshot.push(video);
                    }
                });
            } else if (entry.photos.length > 0) {
                snapshot.push({ tweetId, videos: [], photos: entry.photos });
            }
        }
        postToContentScript('mh:video-snapshot', snapshot);
    });

    function isMediaObject(item) {
        return Boolean(item && typeof item === 'object' && (typeof item.type === 'string' || item.video_info));
    }

    // 双 schema 媒体解析：优先 2026 x-web 的 media_entities2，回退旧版 legacy.extended_entities.media
    function getMediaList(node) {
        if (Array.isArray(node.media_entities2) && node.media_entities2.some(isMediaObject)) {
            return node.media_entities2;
        }
        const legacyMedia = node.legacy?.extended_entities?.media;
        if (Array.isArray(legacyMedia)) {
            return legacyMedia;
        }
        return null;
    }

    // 从 GraphQL 响应中递归提取视频与图片数据，兼容各 Timeline / Detail 端点
    function extractMediaDataFromResponse(response) {
        const grouped = new Map();

        try {
            collectTweetMedia(response, grouped, 0);
        } catch (e) {
            console.error('[MAIN World] 提取媒体数据失败:', e);
        }

        return grouped;
    }

    function collectTweetMedia(node, grouped, depth) {
        if (!node || typeof node !== 'object' || depth > 40) return;
        if (Array.isArray(node)) {
            for (const item of node) collectTweetMedia(item, grouped, depth + 1);
            return;
        }

        const media = getMediaList(node);
        if (media) {
            const rawTweetId = node.rest_id || node.legacy?.id_str || node.details?.id_str;
            const tweetId = rawTweetId != null ? String(rawTweetId) : null;
            if (tweetId) {
                const tweetVideos = findBestVideos(media, tweetId);
                const tweetPhotos = findPhotos(media, tweetId);
                if (tweetVideos.length > 0 || tweetPhotos.length > 0) {
                    const existing = grouped.get(tweetId) || { videos: [], photos: [] };
                    const videos = mergeTweetVideos(existing.videos, tweetVideos);
                    const photos = mergeTweetPhotos(existing.photos, tweetPhotos);
                    grouped.set(tweetId, { videos, photos });
                }
            }
        }

        for (const key of Object.keys(node)) {
            const value = node[key];
            if (value && typeof value === 'object') {
                collectTweetMedia(value, grouped, depth + 1);
            }
        }
    }

    function findPhotos(media, tweetId) {
        if (!Array.isArray(media)) return [];

        const results = [];
        for (let i = 0; i < media.length; i += 1) {
            const item = media[i];
            if (!item || item.type !== 'photo') continue;
            const rawUrl = item.media_url_https || item.media_url;
            if (typeof rawUrl !== 'string' || !rawUrl) continue;

            const width = typeof item.original_info?.width === 'number' ? item.original_info.width : null;
            const height = typeof item.original_info?.height === 'number' ? item.original_info.height : null;
            results.push({
                tweetId,
                type: 'photo',
                mediaIndex: i,
                url: rawUrl,
                width,
                height,
                timestamp: Date.now()
            });
        }

        return results;
    }

    // 从 media 数组中提取全部视频/动图的最佳 mp4 变体
    function findBestVideos(media, tweetId) {
        if (!Array.isArray(media)) return [];

        const results = [];
        let videoIndex = 0;

        for (const item of media) {
            if (!item || (item.type !== 'video' && item.type !== 'animated_gif')) continue;
            const currentIndex = videoIndex;
            videoIndex += 1;

            const variants = item.video_info?.variants;
            if (!Array.isArray(variants) || variants.length === 0) continue;

            // 注意：GIF (animated_gif) 的变体 bitrate 通常为 0，必须用 >= 比较，否则永远选不中
            let bestVariant = null;
            let maxBitrate = -1;

            for (const variant of variants) {
                if (variant && variant.content_type === 'video/mp4' && typeof variant.url === 'string') {
                    const bitrate = variant.bitrate || 0;
                    if (!bestVariant || bitrate >= maxBitrate) {
                        bestVariant = variant;
                        maxBitrate = bitrate;
                    }
                }
            }

            if (bestVariant) {
                const url = bestVariant.url;
                const resolution = extractResolution(url);
                results.push({
                    tweetId,
                    videoUrl: url,
                    resolution: resolution || null,
                    mediaIndex: currentIndex,
                    poster: item.media_url_https || item.media_url || null,
                    timestamp: Date.now()
                });
            }
        }

        return results;
    }

    // 从视频 URL 中提取分辨率信息
    function extractResolution(url) {
        const match = url.match(/(\d+)x(\d+)\//);
        return match ? `${match[1]}x${match[2]}` : null;
    }

    function resolveRequestUrl(input) {
        if (typeof input === 'string') return input;
        if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
        if (input && typeof input.href === 'string') return input.href;
        if (input && typeof input.url === 'string') return input.url;
        return null;
    }

    function emitFromResponse(data) {
        const grouped = extractMediaDataFromResponse(data);
        for (const [tweetId, tweetMedia] of grouped.entries()) {
            rememberAndEmitBatch(tweetId, tweetMedia);
        }
    }

    // 拦截 XMLHttpRequest
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function(method, url, ...args) {
        this._url = url;
        return originalOpen.apply(this, [method, url, ...args]);
    };

    XMLHttpRequest.prototype.send = function(...args) {
        const requestUrl = resolveRequestUrl(this._url);
        if (requestUrl && requestUrl.includes('/graphql/')) {
            this.addEventListener('load', function() {
                if (this.status === 200) {
                    try {
                        // responseType 为 'json' 时读 responseText 会抛 DOMException，
                        // 必须直接读 this.response
                        let response = null;
                        const responseType = this.responseType;
                        if (responseType === '' || responseType === 'text') {
                            response = JSON.parse(this.responseText);
                        } else if (responseType === 'json') {
                            response = this.response;
                        }

                        if (response && typeof response === 'object') {
                            emitFromResponse(response);
                        }
                    } catch (e) {
                        // 部分 GraphQL 端点返回流式/非 JSON 内容，跳过即可
                        console.log('[MAIN World] 跳过无法解析的 XHR 响应:', e && e.message);
                    }
                }
            });
        }
        return originalSend.apply(this, args);
    };

    // 拦截 fetch API
    const originalFetch = window.fetch;
    window.fetch = function(...args) {
        const url = resolveRequestUrl(args[0]);

        if (url && url.includes('/graphql/')) {
            return originalFetch.apply(this, args).then(async response => {
                try {
                    // 只解析 JSON 响应，跳过错误页/流式/空响应体
                    const contentType = response.headers.get('content-type') || '';
                    if (response.ok && contentType.includes('json')) {
                        const data = await response.clone().json();
                        emitFromResponse(data);
                    }
                } catch (e) {
                    console.log('[MAIN World] 跳过无法解析的 fetch 响应:', e && e.message);
                }

                return response;
            });
        }

        return originalFetch.apply(this, args);
    };

    console.log('[MAIN World] GraphQL 拦截器设置完成 (XHR + fetch)');
})();
