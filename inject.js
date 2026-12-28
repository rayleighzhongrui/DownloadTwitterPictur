// inject.js - 在 MAIN world 中运行，拦截 Twitter 的 GraphQL 请求
// 这是必要的，因为只有 MAIN world 才能真正拦截页面的 fetch 和 XMLHttpRequest

(function() {
    'use strict';

    console.log('[MAIN World] 正在设置 GraphQL 拦截器...');

    // tweetId -> 视频数据 的本地缓存。
    // 作用：
    // 1. CustomEvent.detail 无法从 MAIN world 传递到 ISOLATED world（扩展隔离环境），
    //    必须改用 window.postMessage 通信
    // 2. GraphQL 响应可能早于 content script 初始化完成，
    //    content script 启动后会发送 mh:request-videos 拉取这份缓存补齐
    const videoCache = new Map();
    const MAX_VIDEO_CACHE = 1000;

    function postToContentScript(type, payload) {
        window.postMessage({ source: 'mh-inject', type, payload }, window.location.origin);
    }

    function mergeTweetVideos(tweetId, incomingVideos) {
        const existing = videoCache.get(tweetId) || [];
        const merged = existing.slice();
        for (const videoData of incomingVideos) {
            const idx = merged.findIndex(item => item.videoUrl === videoData.videoUrl);
            if (idx >= 0) {
                merged[idx] = { ...merged[idx], ...videoData };
            } else {
                merged.push(videoData);
            }
        }
        videoCache.set(tweetId, merged);
        if (videoCache.size > MAX_VIDEO_CACHE) {
            // Map 按插入序遍历，淘汰最旧条目
            videoCache.delete(videoCache.keys().next().value);
        }
        return merged;
    }

    function rememberAndEmitBatch(tweetId, tweetVideos) {
        if (!tweetVideos.length) return;
        const merged = mergeTweetVideos(tweetId, tweetVideos);
        const primary = tweetVideos[0];
        postToContentScript('mh:video-captured', {
            ...primary,
            videos: merged
        });
        console.log('[MAIN World] 捕获到视频:', tweetId, merged.length);
    }

    // 响应 content script 的快照拉取请求
    window.addEventListener('message', function(event) {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== 'mh-content' || data.type !== 'mh:request-videos') return;
        const snapshot = [];
        for (const list of videoCache.values()) {
            snapshot.push(...list);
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

    // 从 GraphQL 响应中提取视频数据
    // 采用递归遍历，兼容 TweetDetail / TweetResultByRestId / HomeTimeline / UserTweets 等任意端点的响应结构
    function extractVideoDataFromResponse(response) {
        const grouped = new Map();

        try {
            collectTweetVideos(response, grouped, 0);
        } catch (e) {
            console.error('[MAIN World] 提取视频数据失败:', e);
        }

        return grouped;
    }

    // 递归遍历响应树，找出所有带视频/动图媒体的推文
    function collectTweetVideos(node, grouped, depth) {
        if (!node || typeof node !== 'object' || depth > 40) return;
        if (Array.isArray(node)) {
            for (const item of node) collectTweetVideos(item, grouped, depth + 1);
            return;
        }

        const media = getMediaList(node);
        if (media) {
            const rawTweetId = node.rest_id || node.legacy?.id_str || node.details?.id_str;
            const tweetId = rawTweetId != null ? String(rawTweetId) : null;
            if (tweetId) {
                const tweetVideos = findBestVideos(media, tweetId);
                if (tweetVideos.length > 0) {
                    const existing = grouped.get(tweetId) || [];
                    for (const item of tweetVideos) {
                        if (!existing.some(prev => prev.videoUrl === item.videoUrl)) {
                            existing.push(item);
                        }
                    }
                    grouped.set(tweetId, existing);
                }
            }
        }

        for (const key of Object.keys(node)) {
            const value = node[key];
            if (value && typeof value === 'object') {
                collectTweetVideos(value, grouped, depth + 1);
            }
        }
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
        const grouped = extractVideoDataFromResponse(data);
        for (const [tweetId, tweetVideos] of grouped.entries()) {
            rememberAndEmitBatch(tweetId, tweetVideos);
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
