(() => {
  // src/utils/storage.js
  var Storage = {
    async getSync(keys) {
      return chrome.storage.sync.get(keys);
    },
    async setSync(items) {
      return chrome.storage.sync.set(items);
    },
    async getLocal(keys) {
      return chrome.storage.local.get(keys);
    },
    async setLocal(items) {
      return chrome.storage.local.set(items);
    }
  };

  // src/core/config.js
  var DEFAULTS = {
    twitterSwitchActive: true,
    pixivSwitchActive: true,
    notificationsEnabled: true,
    twitterFilenameFormat: ["account", "tweetId"],
    pixivFilenameFormat: ["authorName", "illustId"]
  };
  var ConfigManager = class {
    async getSwitches() {
      const result = await Storage.getSync(["twitterSwitchActive", "pixivSwitchActive"]);
      return {
        twitterSwitchActive: typeof result.twitterSwitchActive === "undefined" ? DEFAULTS.twitterSwitchActive : result.twitterSwitchActive,
        pixivSwitchActive: typeof result.pixivSwitchActive === "undefined" ? DEFAULTS.pixivSwitchActive : result.pixivSwitchActive
      };
    }
    async getFilenameFormats() {
      const result = await Storage.getSync(["twitterFilenameFormat", "pixivFilenameFormat"]);
      return {
        twitterFilenameFormat: result.twitterFilenameFormat || DEFAULTS.twitterFilenameFormat,
        pixivFilenameFormat: result.pixivFilenameFormat || DEFAULTS.pixivFilenameFormat
      };
    }
    async getNotificationSetting() {
      const result = await Storage.getSync("notificationsEnabled");
      return typeof result.notificationsEnabled === "undefined" ? DEFAULTS.notificationsEnabled : result.notificationsEnabled;
    }
    async setSettings(settings) {
      await Storage.setSync(settings);
    }
  };

  // src/core/downloader.js
  var Downloader = class {
    constructor({ dedupWindowMs = 5e3 } = {}) {
      this.dedupWindowMs = dedupWindowMs;
      this.recentDownloads = /* @__PURE__ */ new Map();
    }
    isDuplicate(url) {
      if (!url || this.dedupWindowMs <= 0)
        return false;
      const now = Date.now();
      const last = this.recentDownloads.get(url);
      if (last && now - last < this.dedupWindowMs) {
        return true;
      }
      this.recentDownloads.set(url, now);
      if (this.recentDownloads.size > 200) {
        for (const [key, timestamp] of this.recentDownloads.entries()) {
          if (now - timestamp >= this.dedupWindowMs) {
            this.recentDownloads.delete(key);
          }
        }
      }
      return false;
    }
    async downloadImage({ url, metadata }) {
      if (this.isDuplicate(url)) {
        return { success: true, deduplicated: true };
      }
      return this.sendMessage("downloadImage", { url, ...metadata });
    }
    async downloadVideo({ url, metadata }) {
      if (this.isDuplicate(url)) {
        return { success: true, deduplicated: true };
      }
      return this.sendMessage("downloadVideo", { url, ...metadata });
    }
    sendMessage(action, payload) {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action, ...payload }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (response && response.success) {
            resolve(response);
            return;
          }
          reject(new Error(response?.error?.message || response?.error || "\u65E0\u54CD\u5E94"));
        });
      });
    }
  };

  // src/utils/retry.js
  var RetryManager = class {
    constructor({ maxRetries = 5, baseDelay = 1e3, isRetryable } = {}) {
      this.maxRetries = maxRetries;
      this.baseDelay = baseDelay;
      this.isRetryable = isRetryable || this.defaultRetryable;
    }
    async retry(fn, { name = "\u4EFB\u52A1", onRetry } = {}) {
      let lastError;
      for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
        try {
          return await fn(attempt);
        } catch (error) {
          lastError = error;
          if (!this.isRetryable(error)) {
            throw error;
          }
          const delay = this.baseDelay * Math.pow(2, attempt);
          if (typeof onRetry === "function") {
            onRetry({ attempt, delay, error, name });
          }
          await this.sleep(delay);
        }
      }
      throw new Error(`${name}: \u5931\u8D25 ${this.maxRetries} \u6B21\u540E\u653E\u5F03\u3002\u6700\u540E\u9519\u8BEF: ${lastError?.message || "\u672A\u77E5\u9519\u8BEF"}`);
    }
    defaultRetryable(error) {
      const message = error?.message || "";
      const status = error?.status || error?.response?.status;
      if (status && status >= 400 && status < 500) {
        return false;
      }
      const networkErrors = [
        "ETIMEDOUT",
        "ECONNRESET",
        "ENOTFOUND",
        "Connection reset"
      ];
      const isNetworkError = networkErrors.some((msg) => message.includes(msg));
      const isServerError = status && status >= 500 && status < 600;
      const isTimeoutError = message.includes("timeout") || message.includes("Timeout");
      return isNetworkError || isServerError || isTimeoutError;
    }
    sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
  };

  // src/core/proxy-manager.js
  var ProxyManager = class {
    constructor() {
      this.proxyDomain = "pixiv.zhongrui.app";
    }
    async load() {
      return Promise.resolve();
    }
    /**
     * 获取代理域名
     * @returns {string} 代理域名
     */
    getProxyDomain() {
      return this.proxyDomain;
    }
  };

  // src/utils/error-logger.js
  var LOG_KEY = "errorLogs";
  var MAX_LOGS = 100;
  var Mutex = class {
    constructor() {
      this.tail = Promise.resolve();
    }
    run(fn) {
      const next = this.tail.then(fn, fn);
      this.tail = next.catch(() => {
      });
      return next;
    }
  };
  var mutex = new Mutex();
  var ErrorLogger = class {
    static async log(entry) {
      return mutex.run(async () => {
        const { errorLogs = [] } = await Storage.getLocal(LOG_KEY);
        const next = [
          {
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            ...entry
          },
          ...errorLogs
        ].slice(0, MAX_LOGS);
        await Storage.setLocal({ [LOG_KEY]: next });
      });
    }
    static async getLogs() {
      const { errorLogs = [] } = await Storage.getLocal(LOG_KEY);
      return errorLogs;
    }
    static async clear() {
      return mutex.run(async () => {
        await Storage.setLocal({ [LOG_KEY]: [] });
      });
    }
  };

  // src/platforms/base-platform.js
  var BasePlatform = class {
    constructor({ name, downloader, retryManager } = {}) {
      this.name = name;
      this.downloader = downloader;
      this.retryManager = retryManager;
    }
    detectAction() {
      throw new Error("detectAction() must be implemented");
    }
    async handleAction() {
      throw new Error("handleAction() must be implemented");
    }
    validateData() {
      return true;
    }
    async handleError(error, context) {
      await ErrorLogger.log({
        platform: this.name,
        action: context?.action || "unknown",
        url: context?.url || "",
        // 日志全局共享，保留实际出错站点；不记录查询参数或 hash 中的敏感信息。
        pageUrl: typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "",
        extensionVersion: globalThis.chrome?.runtime?.getManifest?.()?.version || "",
        error: error?.message || String(error),
        stack: error?.stack?.slice(0, 4e3) || "",
        retryCount: context?.retryCount || 0,
        success: false
      });
    }
    // 批量下载进度上报：单项完成（无论成败）后调用，由 background 聚合展示
    sendBatchProgress(batchKey, current, total) {
      if (!total || total <= 1)
        return;
      try {
        chrome.runtime.sendMessage({ action: "downloadProgress", batchKey, current, total });
      } catch (e) {
      }
    }
  };

  // src/platforms/twitter/twitter-detector.js
  function getOrigin() {
    return typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://x.com";
  }
  function isInsideQuotedTweet(el, container) {
    let node = el;
    while (node && node !== container) {
      if (node.tagName === "ARTICLE" || node.tagName !== "A" && node.getAttribute("role") === "link") {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }
  function parseStatusUrl(rawHref) {
    if (!rawHref || typeof rawHref !== "string")
      return null;
    try {
      const url = new URL(rawHref, getOrigin());
      const fullMatch = url.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/(\d+)/);
      if (fullMatch) {
        return { handle: fullMatch[1], tweetId: fullMatch[2] };
      }
      const idMatch = url.pathname.match(/\/status\/(\d+)/);
      if (idMatch) {
        return { handle: null, tweetId: idMatch[1] };
      }
    } catch {
      return null;
    }
    return null;
  }
  function formatValidDate(raw) {
    if (!raw)
      return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime()))
      return null;
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}${month}${day}`;
  }
  function isTweetMediaUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string")
      return false;
    try {
      const url = new URL(rawUrl, getOrigin());
      return (url.protocol === "https:" || url.protocol === "http:") && url.hostname === "pbs.twimg.com" && url.pathname.startsWith("/media/");
    } catch {
      return false;
    }
  }
  function normalizeMediaPath(rawUrl) {
    const url = new URL(rawUrl, getOrigin());
    const cleanPath = url.pathname.split(":")[0];
    return cleanPath.replace(/\.(jpg|jpeg|png|webp|gif)$/i, "");
  }
  function pickSrcsetMediaUrl(srcset) {
    if (!srcset || typeof srcset !== "string")
      return null;
    let bestUrl = null;
    let bestScore = -1;
    for (const part of srcset.split(",")) {
      const tokens = part.trim().split(/\s+/);
      const candidate = tokens[0];
      if (!candidate || !isTweetMediaUrl(candidate))
        continue;
      const descriptor = tokens[1] || "";
      const numMatch = descriptor.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
      const score = numMatch ? Number(numMatch[1]) : 0;
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = candidate;
      }
    }
    return bestUrl;
  }
  function resolveTweetImageUrl(img) {
    if (!img)
      return null;
    const rawSrc = img.getAttribute?.("src") || img.src || "";
    if (isTweetMediaUrl(rawSrc))
      return rawSrc;
    const rawSrcset = img.getAttribute?.("srcset") || img.srcset || "";
    return pickSrcsetMediaUrl(rawSrcset);
  }
  function findTweetContainer(eventTarget) {
    if (!eventTarget || typeof eventTarget.closest !== "function")
      return null;
    const likeButton = eventTarget.closest('[data-testid="like"]') || eventTarget.closest('[data-engagement-action="like"]');
    if (!likeButton)
      return null;
    return likeButton.closest('article[data-testid="tweet"]') || likeButton.closest("article") || likeButton.closest('[data-testid="cellInnerDiv"]');
  }
  function extractAuthorId(container) {
    let startsWithAt = null;
    let lastContainsAt = null;
    for (const span of container.querySelectorAll('[data-testid="User-Name"] span')) {
      if (isInsideQuotedTweet(span, container))
        continue;
      const textContent = span.textContent.trim();
      if (/^@[A-Za-z0-9_]+$/.test(textContent)) {
        return textContent;
      }
      if (!startsWithAt && textContent.startsWith("@")) {
        startsWithAt = textContent;
      }
      if (textContent.includes("@")) {
        lastContainsAt = textContent;
      }
    }
    if (startsWithAt || lastContainsAt) {
      return startsWithAt || lastContainsAt;
    }
    for (const authorEl of container.querySelectorAll('[id$="-author"]')) {
      if (isInsideQuotedTweet(authorEl, container))
        continue;
      const handleMatch = authorEl.textContent.trim().match(/@[A-Za-z0-9_]+/);
      if (handleMatch) {
        return handleMatch[0];
      }
    }
    const statusLinks = [
      ...container.querySelectorAll('a[id$="-time"][href*="/status/"]'),
      ...container.querySelectorAll('a[href*="/status/"]')
    ];
    for (const link of statusLinks) {
      if (isInsideQuotedTweet(link, container))
        continue;
      const parsed = parseStatusUrl(link.getAttribute("href") || link.href);
      if (parsed?.handle && parsed.handle !== "i") {
        return `@${parsed.handle}`;
      }
    }
    return "unknown_author";
  }
  function extractTweetId(container) {
    for (const timeEl of container.querySelectorAll("time")) {
      if (isInsideQuotedTweet(timeEl, container))
        continue;
      const link = timeEl.closest('a[href*="/status/"]');
      if (link && container.contains(link) && !isInsideQuotedTweet(link, container)) {
        const parsed = parseStatusUrl(link.getAttribute("href") || link.href);
        if (parsed?.tweetId)
          return parsed.tweetId;
      }
    }
    const statusLinks = [
      ...container.querySelectorAll('a[id$="-time"][href*="/status/"]'),
      ...container.querySelectorAll('a[href*="/status/"]')
    ];
    for (const link of statusLinks) {
      if (isInsideQuotedTweet(link, container))
        continue;
      const parsed = parseStatusUrl(link.getAttribute("href") || link.href);
      if (parsed?.tweetId)
        return parsed.tweetId;
    }
    return "unknown_tweet_id";
  }
  function extractTweetTime(container) {
    for (const timeEl of container.querySelectorAll("time")) {
      if (isInsideQuotedTweet(timeEl, container))
        continue;
      const formatted = formatValidDate(timeEl.getAttribute("datetime"));
      if (formatted)
        return formatted;
    }
    for (const timeLink of container.querySelectorAll('a[id$="-time"]')) {
      if (isInsideQuotedTweet(timeLink, container))
        continue;
      const formatted = formatValidDate(timeLink.getAttribute("datetime"));
      if (formatted)
        return formatted;
    }
    return "unknown_time";
  }
  function extractTweetMetadata(container) {
    return {
      authorId: extractAuthorId(container),
      tweetId: extractTweetId(container),
      tweetTime: extractTweetTime(container)
    };
  }
  function extractTweetImages(container) {
    const seen = /* @__PURE__ */ new Set();
    const result = [];
    for (const img of container.querySelectorAll("img")) {
      if (isInsideQuotedTweet(img, container))
        continue;
      const mediaUrl = resolveTweetImageUrl(img);
      if (!mediaUrl)
        continue;
      try {
        const key = normalizeMediaPath(mediaUrl);
        if (seen.has(key))
          continue;
        seen.add(key);
        result.push(img);
      } catch {
        result.push(img);
      }
    }
    return result;
  }
  function extractTweetVideoComponents(container) {
    const components = new Set(
      Array.from(container.querySelectorAll('[data-testid="videoComponent"]')).filter((el) => !isInsideQuotedTweet(el, container))
    );
    for (const video of container.querySelectorAll("video")) {
      if (isInsideQuotedTweet(video, container))
        continue;
      const wrapper = video.closest('[data-testid="videoComponent"]');
      const target = wrapper && container.contains(wrapper) && !isInsideQuotedTweet(wrapper, container) ? wrapper : video;
      components.add(target);
    }
    return Array.from(components);
  }

  // src/platforms/twitter/twitter-api.js
  function getCsrfToken() {
    const cookies = document.cookie.split(";");
    for (const cookie of cookies) {
      const trimmed = cookie.trim();
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex === -1)
        continue;
      const name = trimmed.slice(0, eqIndex);
      if (name === "ct0") {
        try {
          return decodeURIComponent(trimmed.slice(eqIndex + 1));
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  function isMediaObject(item) {
    return Boolean(item && typeof item === "object" && (typeof item.type === "string" || item.video_info));
  }
  function getMediaFromResult(result) {
    if (!result || typeof result !== "object")
      return null;
    if (Array.isArray(result.media_entities2) && result.media_entities2.some(isMediaObject)) {
      return result.media_entities2;
    }
    if (Array.isArray(result.tweet?.media_entities2) && result.tweet.media_entities2.some(isMediaObject)) {
      return result.tweet.media_entities2;
    }
    const legacyMedia = result.legacy?.extended_entities?.media || result.tweet?.legacy?.extended_entities?.media;
    return Array.isArray(legacyMedia) ? legacyMedia : null;
  }
  function extractResolution(url) {
    const match = url.match(/(\d+)x(\d+)\//);
    return match ? `${match[1]}x${match[2]}` : null;
  }
  function findVideosInResponse(data, tweetId, parsePath) {
    try {
      let media = null;
      if (parsePath === "data.tweetResult.result") {
        media = getMediaFromResult(data?.data?.tweetResult?.result);
      } else {
        const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions;
        if (!instructions || !Array.isArray(instructions)) {
          return [];
        }
        const addEntriesInstruction = instructions.find((i) => i.type === "TimelineAddEntries");
        if (!addEntriesInstruction || !Array.isArray(addEntriesInstruction.entries)) {
          return [];
        }
        const exactEntryId = `tweet-${tweetId}`;
        const targetEntry = addEntriesInstruction.entries.find((e) => e.entryId === exactEntryId) || addEntriesInstruction.entries.find((e) => e.entryId && e.entryId.includes(tweetId));
        if (!targetEntry) {
          return [];
        }
        const tweetResults = targetEntry.content?.itemContent?.tweet_results;
        if (!tweetResults) {
          return [];
        }
        media = getMediaFromResult(tweetResults.result);
      }
      if (!media || !Array.isArray(media)) {
        return [];
      }
      const videos = [];
      let videoIndex = 0;
      for (const mediaItem of media) {
        if (!mediaItem || mediaItem.type !== "video" && mediaItem.type !== "animated_gif")
          continue;
        const currentIndex = videoIndex;
        videoIndex += 1;
        const variants = mediaItem.video_info?.variants;
        if (!Array.isArray(variants) || variants.length === 0)
          continue;
        let bestVariant = null;
        let maxBitrate = -1;
        for (const variant of variants) {
          if (variant && variant.content_type === "video/mp4" && typeof variant.url === "string") {
            const bitrate = variant.bitrate || 0;
            if (!bestVariant || bitrate >= maxBitrate) {
              bestVariant = variant;
              maxBitrate = bitrate;
            }
          }
        }
        if (bestVariant) {
          videos.push({
            videoUrl: bestVariant.url,
            resolution: extractResolution(bestVariant.url),
            mediaIndex: currentIndex,
            poster: mediaItem.media_url_https || mediaItem.media_url || null
          });
        }
      }
      return videos;
    } catch (error) {
      console.error("\u89E3\u6790\u89C6\u9891URL\u5931\u8D25:", error);
      return [];
    }
  }
  async function callTwitterAPI(csrfToken, api, tweetId) {
    const url = new URL(`https://x.com/i/api/graphql/${api.QUERY_ID}/${api.QUERY_NAME}`);
    url.searchParams.append("variables", JSON.stringify(api.variables));
    url.searchParams.append("features", JSON.stringify(api.features));
    if (api.fieldToggles) {
      url.searchParams.append("fieldToggles", JSON.stringify(api.fieldToggles));
    }
    const response = await fetch(url.href, {
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
        "x-twitter-active-user": "yes",
        "x-csrf-token": csrfToken
      }
    });
    if (!response.ok) {
      const error = new Error(`API request failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const data = await response.json();
    return findVideosInResponse(data, tweetId, api.parsePath);
  }
  async function fetchVideosFromTwitterAPI(tweetId) {
    try {
      const csrfToken = getCsrfToken();
      if (!csrfToken) {
        throw new Error("\u65E0\u6CD5\u83B7\u53D6CSRF token");
      }
      const apis = [
        {
          QUERY_ID: "0hWvDhmW8YQ-S_ib3azIrw",
          QUERY_NAME: "TweetResultByRestId",
          variables: {
            tweetId,
            withCommunity: false,
            includePromotedContent: false,
            withVoice: false
          },
          features: {
            creator_subscriptions_tweet_preview_api_enabled: false,
            tweetypie_unmention_optimization_enabled: true,
            responsive_web_edit_tweet_api_enabled: true,
            graphql_is_translatable_rweb_tweet_is_translatable_enabled: false,
            view_counts_everywhere_api_enabled: false,
            longform_notetweets_consumption_enabled: true,
            responsive_web_twitter_article_tweet_consumption_enabled: false,
            tweet_awards_web_tipping_enabled: false,
            freedom_of_speech_not_reach_fetch_enabled: true,
            standardized_nudges_misinfo: false,
            tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
            longform_notetweets_rich_text_read_enabled: false,
            longform_notetweets_inline_media_enabled: false,
            responsive_web_graphql_exclude_directive_enabled: true,
            verified_phone_label_enabled: false,
            responsive_web_media_download_video_enabled: false,
            responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
            responsive_web_graphql_timeline_navigation_enabled: false,
            responsive_web_enhance_cards_enabled: false
          },
          fieldToggles: {
            withArticleRichContentState: false,
            withAuxiliaryUserLabels: false
          },
          parsePath: "data.tweetResult.result"
        },
        {
          QUERY_ID: "_8aYOgEDz35BrBcBal1-_w",
          QUERY_NAME: "TweetDetail",
          variables: {
            focalTweetId: tweetId,
            rankingMode: "Relevance",
            includePromotedContent: false,
            withCommunity: false,
            withQuickPromoteEligibilityTweetFields: false,
            withBirdwatchNotes: false,
            withVoice: false
          },
          features: {
            rweb_video_screen_enabled: false,
            profile_label_improvements_pcf_label_in_post_enabled: true,
            rweb_tipjar_consumption_enabled: true,
            verified_phone_label_enabled: false,
            creator_subscriptions_tweet_preview_api_enabled: true,
            responsive_web_graphql_timeline_navigation_enabled: true,
            responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
            premium_content_api_read_enabled: false,
            communities_web_enable_tweet_community_results_fetch: true,
            c9s_tweet_anatomy_moderator_badge_enabled: true,
            responsive_web_grok_analyze_button_fetch_trends_enabled: false,
            responsive_web_grok_analyze_post_followups_enabled: true,
            responsive_web_jetfuel_frame: false,
            responsive_web_grok_share_attachment_enabled: true,
            articles_preview_enabled: true,
            responsive_web_edit_tweet_api_enabled: true,
            graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
            view_counts_everywhere_api_enabled: true,
            longform_notetweets_consumption_enabled: true,
            responsive_web_twitter_article_tweet_consumption_enabled: true,
            tweet_awards_web_tipping_enabled: false,
            responsive_web_grok_show_grok_translated_post: false,
            responsive_web_grok_analysis_button_from_backend: false,
            creator_subscriptions_quote_tweet_preview_enabled: false,
            freedom_of_speech_not_reach_fetch_enabled: true,
            standardized_nudges_misinfo: true,
            tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
            longform_notetweets_rich_text_read_enabled: true,
            longform_notetweets_inline_media_enabled: true,
            responsive_web_grok_image_annotation_enabled: true,
            responsive_web_enhance_cards_enabled: false
          },
          fieldToggles: {
            withArticleRichContentState: true,
            withArticlePlainText: false,
            withGrokAnalyze: false,
            withDisallowedReplyControls: false
          },
          parsePath: "threaded_conversation_with_injections_v2"
        }
      ];
      for (const api of apis) {
        try {
          const videos = await callTwitterAPI(csrfToken, api, tweetId);
          if (videos.length > 0) {
            return videos;
          }
        } catch (error) {
          console.log(`${api.QUERY_NAME} \u5931\u8D25:`, error.message);
        }
      }
      return [];
    } catch (error) {
      console.error("\u8C03\u7528Twitter API\u5931\u8D25:", error);
      return [];
    }
  }

  // src/utils/concurrency.js
  async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const actualLimit = Math.max(1, Math.min(limit, items.length));
    async function runner() {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index], index);
      }
    }
    await Promise.all(Array.from({ length: actualLimit }, () => runner()));
    return results;
  }

  // src/utils/i18n.js
  function t(key, substitutions = [], fallback = "") {
    try {
      const msg = chrome.i18n.getMessage(key, substitutions);
      if (msg)
        return msg;
    } catch (e) {
    }
    return fallback;
  }

  // src/platforms/twitter/twitter-platform.js
  var DOWNLOAD_CONCURRENCY = 3;
  var VIDEO_CACHE_TTL_MS = 36e5;
  var tweetVideoCache = /* @__PURE__ */ new Map();
  var registeredWindow = null;
  function normalizeResolution(resolution) {
    if (!resolution || resolution === "unknown")
      return null;
    return resolution;
  }
  function isValidTweetId(tweetId) {
    return typeof tweetId === "string" && /^\d+$/.test(tweetId);
  }
  function isAllowedVideoUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl)
      return false;
    try {
      const url = new URL(rawUrl);
      return url.protocol === "https:" && url.hostname === "video.twimg.com" && !url.pathname.toLowerCase().endsWith(".m3u8");
    } catch {
      return false;
    }
  }
  function cacheSingleVideo(rawItem, fallbackTweetId) {
    if (!rawItem || typeof rawItem !== "object")
      return;
    const tweetId = rawItem.tweetId ?? fallbackTweetId;
    if (!isValidTweetId(tweetId) || !isAllowedVideoUrl(rawItem.videoUrl))
      return;
    const now = Date.now();
    const entry = tweetVideoCache.get(tweetId);
    const videos = entry && now - entry.timestamp < VIDEO_CACHE_TTL_MS ? entry.videos.slice() : [];
    const normalized = {
      tweetId,
      videoUrl: rawItem.videoUrl,
      resolution: normalizeResolution(rawItem.resolution),
      mediaIndex: typeof rawItem.mediaIndex === "number" ? rawItem.mediaIndex : null,
      poster: typeof rawItem.poster === "string" ? rawItem.poster : null,
      timestamp: now
    };
    const existingIndex = videos.findIndex((item) => item.videoUrl === normalized.videoUrl);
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
    if (!payload || typeof payload !== "object")
      return;
    if (Array.isArray(payload.videos)) {
      for (const item of payload.videos) {
        cacheSingleVideo(item, payload.tweetId);
      }
      return;
    }
    cacheSingleVideo(payload);
  }
  function ensureMessageListener() {
    if (typeof window === "undefined" || registeredWindow === window)
      return;
    registeredWindow = window;
    window.addEventListener("message", (event) => {
      const isSameWindow = Boolean(event.source) && (event.source === window || event.currentTarget && event.source === event.currentTarget);
      if (!isSameWindow)
        return;
      if (event.origin && window.location?.origin && event.origin !== window.location.origin)
        return;
      const data = event.data;
      if (!data || data.source !== "mh-inject")
        return;
      if (data.type === "mh:video-captured") {
        cacheVideoData(data.payload);
      } else if (data.type === "mh:video-snapshot") {
        (Array.isArray(data.payload) ? data.payload : []).forEach((item) => cacheVideoData(item));
      }
    });
  }
  function buildImageCandidateUrls(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname === "pbs.twimg.com" && parsed.searchParams.get("format") === "webp") {
        const jpgUrl = new URL(parsed.toString());
        jpgUrl.searchParams.set("format", "jpg");
        jpgUrl.searchParams.set("name", "orig");
        const pngUrl = new URL(parsed.toString());
        pngUrl.searchParams.set("format", "png");
        pngUrl.searchParams.set("name", "orig");
        return [jpgUrl.toString(), pngUrl.toString()];
      }
    } catch {
      return [rawUrl];
    }
    return [rawUrl];
  }
  function extractPosterStem(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string")
      return null;
    try {
      const url = new URL(rawUrl, "https://x.com");
      const cleanPath = url.pathname.split(":")[0];
      const lastSegment = cleanPath.split("/").pop() || "";
      const stem = lastSegment.replace(/\.(jpg|jpeg|png|webp|gif)$/i, "");
      return stem || null;
    } catch {
      return null;
    }
  }
  function matchVideosToComponents(availableVideos, videoElements) {
    const assignments = new Array(videoElements.length).fill(null);
    const usedUrls = /* @__PURE__ */ new Set();
    for (let i = 0; i < videoElements.length; i += 1) {
      const posterStem = extractPosterStem(videoElements[i]?.getAttribute?.("poster") || videoElements[i]?.poster);
      if (!posterStem)
        continue;
      const match = availableVideos.find((v) => !usedUrls.has(v.videoUrl) && extractPosterStem(v.poster) === posterStem);
      if (match) {
        assignments[i] = match;
        usedUrls.add(match.videoUrl);
      }
    }
    for (let i = 0; i < videoElements.length; i += 1) {
      if (assignments[i])
        continue;
      const match = availableVideos.find((v) => !usedUrls.has(v.videoUrl) && v.mediaIndex === i);
      if (match) {
        assignments[i] = match;
        usedUrls.add(match.videoUrl);
      }
    }
    for (let i = 0; i < videoElements.length; i += 1) {
      if (assignments[i])
        continue;
      const candidate = availableVideos.find((v) => !usedUrls.has(v.videoUrl));
      if (candidate) {
        assignments[i] = candidate;
        usedUrls.add(candidate.videoUrl);
      }
    }
    return assignments;
  }
  var TwitterPlatform = class extends BasePlatform {
    constructor({ downloader, retryManager }) {
      super({ name: "twitter", downloader, retryManager });
      ensureMessageListener();
      if (typeof window !== "undefined" && typeof window.postMessage === "function") {
        window.postMessage({ source: "mh-content", type: "mh:request-videos" }, window.location.origin);
      }
    }
    detectAction(event) {
      return Boolean(findTweetContainer(event.target));
    }
    async handleAction(event) {
      const tweetContainer = findTweetContainer(event.target);
      if (!tweetContainer)
        return false;
      const { authorId, tweetId, tweetTime } = extractTweetMetadata(tweetContainer);
      const images = extractTweetImages(tweetContainer);
      let completedImages = 0;
      await mapLimit(images, DOWNLOAD_CONCURRENCY, async (img, i) => {
        const rawUrl = resolveTweetImageUrl(img);
        if (!rawUrl) {
          completedImages += 1;
          this.sendBatchProgress(`twitter:${tweetId}`, completedImages, images.length);
          return;
        }
        const imgUrl = new URL(rawUrl, window.location.origin);
        imgUrl.searchParams.set("name", "orig");
        try {
          await this.downloadImage(imgUrl.toString(), {
            authorId,
            tweetId,
            tweetTime,
            pageIndex: i + 1,
            pageTotal: images.length
          });
        } catch (error) {
          await this.handleError(error, { action: "downloadImage", url: imgUrl.toString() });
        } finally {
          completedImages += 1;
          this.sendBatchProgress(`twitter:${tweetId}`, completedImages, images.length);
        }
      });
      const videoComponents = extractTweetVideoComponents(tweetContainer);
      const videoElements = videoComponents.map((videoComponent) => videoComponent.tagName === "VIDEO" ? videoComponent : videoComponent.querySelector("video"));
      const activeVideos = videoElements.filter(Boolean);
      if (activeVideos.length === 0)
        return true;
      const cachedVideos = this.getVideosFromCache(tweetId);
      const cachedAssignments = cachedVideos.length > 0 ? matchVideosToComponents(cachedVideos, activeVideos) : new Array(activeVideos.length).fill(null);
      let apiVideos = null;
      let apiAssignments = null;
      const downloadedUrls = /* @__PURE__ */ new Set();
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
            await this.handleError(error, { action: "downloadVideo", url: cachedVideo.videoUrl });
          }
          continue;
        }
        const resolution = video.videoWidth ? `${video.videoWidth}x${video.videoHeight}` : null;
        try {
          if (apiVideos === null) {
            apiVideos = await this.fetchApiVideos(tweetId);
            apiAssignments = apiVideos.length > 0 ? matchVideosToComponents(apiVideos, activeVideos) : new Array(activeVideos.length).fill(null);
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
          const src = video.currentSrc || video.src || "";
          if (isAllowedVideoUrl(src) && !downloadedUrls.has(src)) {
            downloadedUrls.add(src);
            await this.downloadVideo(src, { resolution, authorId, tweetId, tweetTime });
          }
        } catch (error) {
          await this.handleError(error, { action: "downloadVideo", url: video.poster || video.src || "" });
        }
      }
      return true;
    }
    getVideosFromCache(tweetId) {
      const cached = tweetVideoCache.get(tweetId);
      if (!cached)
        return [];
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
        console.log("Twitter API \u65B9\u6CD5\u5931\u8D25:", error.message);
        return [];
      }
    }
    async downloadImage(url, metadata) {
      const candidates = buildImageCandidateUrls(url);
      if (!this.retryManager) {
        await this.downloader.downloadImage({ url: candidates[0], metadata: { ...metadata, platform: "twitter" } });
        return;
      }
      await this.retryManager.retry(async () => {
        const primaryUrl = candidates[0];
        const response = await fetch(primaryUrl, { method: "HEAD" });
        let targetUrl = primaryUrl;
        if (!response.ok) {
          const primaryError = new Error(`HTTP ${response.status}`);
          primaryError.status = response.status;
          if (response.status === 404 && candidates.length > 1) {
            const fallbackResponse = await fetch(candidates[1], { method: "HEAD" });
            if (fallbackResponse.ok) {
              targetUrl = candidates[1];
            } else {
              throw primaryError;
            }
          } else {
            throw primaryError;
          }
        }
        await this.downloader.downloadImage({ url: targetUrl, metadata: { ...metadata, platform: "twitter" } });
      }, {
        name: "Twitter\u56FE\u7247\u4E0B\u8F7D",
        onRetry: ({ attempt }) => {
          if (attempt === 1) {
            chrome.runtime.sendMessage({
              action: "notify",
              level: "warning",
              title: t("notifRetryTitle", [], "\u4E0B\u8F7D\u91CD\u8BD5\u4E2D"),
              message: t("notifRetryTwitter", [], "Twitter \u56FE\u7247\u6B63\u5728\u91CD\u8BD5\u2026")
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
          platform: "twitter"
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
      const src = videoEl?.currentSrc || videoEl?.src || "";
      if (isAllowedVideoUrl(src)) {
        await this.downloadVideo(src, { resolution, ...metadata });
      }
    }
  };

  // src/utils/pixiv-dom-cache.js
  var PixivDOMCache = class {
    constructor() {
      this.containerCache = /* @__PURE__ */ new WeakMap();
      this.buttonCache = /* @__PURE__ */ new WeakMap();
      this.lastUrl = window.location.href;
      this.stats = {
        cacheHits: 0,
        cacheMisses: 0,
        totalQueries: 0
      };
      this.setupUrlWatcher();
    }
    setupUrlWatcher() {
      if (this.urlObserver)
        return;
      this.urlObserver = new MutationObserver(() => {
        this.onUrlChange();
      });
      this.urlObserver.observe(document.documentElement, {
        childList: true,
        subtree: true
      });
      window.addEventListener("popstate", () => this.onUrlChange());
    }
    onUrlChange() {
      const currentUrl = window.location.href;
      if (currentUrl !== this.lastUrl) {
        this.lastUrl = currentUrl;
        this.resetStats();
      }
    }
    setContainer(button, container) {
      this.buttonCache.set(button, container);
      this.containerCache.set(container, {
        images: Array.from(container.querySelectorAll("img")),
        links: Array.from(container.querySelectorAll('a[href*="/artworks/"]')),
        userLinks: Array.from(container.querySelectorAll('a[href*="/users/"]')),
        timestamp: Date.now()
      });
    }
    getContainer(button) {
      this.stats.totalQueries += 1;
      const container = this.buttonCache.get(button) || null;
      if (!container) {
        this.stats.cacheMisses += 1;
        return null;
      }
      if (!document.body.contains(container) || !container.contains(button)) {
        this.buttonCache.delete(button);
        this.stats.cacheMisses += 1;
        return null;
      }
      this.stats.cacheHits += 1;
      return container;
    }
    getContainerMetadata(container) {
      if (!container || !document.body.contains(container)) {
        if (container) {
          this.containerCache.delete(container);
        }
        return null;
      }
      return this.containerCache.get(container) || null;
    }
    clear() {
      this.containerCache = /* @__PURE__ */ new WeakMap();
      this.buttonCache = /* @__PURE__ */ new WeakMap();
      this.resetStats();
    }
    resetStats() {
      this.stats.cacheHits = 0;
      this.stats.cacheMisses = 0;
      this.stats.totalQueries = 0;
    }
    getStats() {
      const total = this.stats.cacheHits + this.stats.cacheMisses;
      return {
        ...this.stats,
        hitRate: total ? this.stats.cacheHits / total : 0
      };
    }
  };
  var pixivCache = new PixivDOMCache();

  // src/core/platform-host.js
  function getPlatformForHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    const matches = (domain) => host === domain || host.endsWith(`.${domain}`);
    if (matches("twitter.com") || matches("x.com"))
      return "twitter";
    if (matches("pixiv.net"))
      return "pixiv";
    return null;
  }

  // src/platforms/pixiv/pixiv-detector.js
  var BOOKMARK_HINTS = [
    "\u30D6\u30C3\u30AF\u30DE\u30FC\u30AF\u306B\u8FFD\u52A0",
    "\u30D6\u30C3\u30AF\u30DE\u30FC\u30AF\u6E08\u307F",
    "\u30D6\u30C3\u30AF\u30DE\u30FC\u30AF\u89E3\u9664",
    "\u6536\u85CF",
    "\u5DF2\u6536\u85CF",
    "\u53D6\u6D88\u6536\u85CF",
    "\u6DFB\u52A0\u6536\u85CF",
    "bookmark",
    "add bookmark",
    "remove bookmark",
    "add to bookmarks"
  ];
  function isBookmarkElement(element) {
    if (!element || element.nodeType !== 1)
      return false;
    const hints = ["aria-label", "title", "data-ga4-label"].map((name) => element.getAttribute(name) || "");
    hints.push(typeof element.className === "string" ? element.className : "");
    return hints.some((text) => BOOKMARK_HINTS.some((hint) => text.toLowerCase().includes(hint.toLowerCase())));
  }
  function findPixivBookmarkButton(target) {
    if (getPlatformForHost(window.location.hostname) !== "pixiv")
      return null;
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    const button = element?.closest?.('button, [role="button"]');
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true")
      return null;
    let current = element;
    while (current) {
      if (isBookmarkElement(current))
        return button;
      if (current === button)
        break;
      current = current.parentElement;
    }
    if (button.parentElement?.getAttribute("data-ga4-label") === "bookmark_button")
      return button;
    const heartPrefix = "M21,5.5C24.8659932,5.528,8.6340067528,12.5C28,18.2694439";
    const hasPixivHeart = Array.from(button.querySelectorAll('svg[viewBox="0 0 32 32"] path[d]')).some((path) => path.getAttribute("d").replace(/\s+/g, "").startsWith(heartPrefix));
    return hasPixivHeart ? button : null;
  }
  function findArtworkContainer(bookmarkButton) {
    const cached = pixivCache.getContainer(bookmarkButton);
    if (cached)
      return cached;
    let current = bookmarkButton.parentElement;
    while (current && current !== document.body) {
      const hasArtworkLink = current.querySelector('a[href*="/artworks/"]');
      const entityId = current.getAttribute("data-ga4-entity-id");
      if (hasArtworkLink || /^illust\/\d+$/.test(entityId || "")) {
        let bookmarks = 0;
        for (const control of current.querySelectorAll('button, [role="button"]')) {
          if (findPixivBookmarkButton(control) === control)
            bookmarks += 1;
          if (bookmarks > 1)
            return null;
        }
        pixivCache.setContainer(bookmarkButton, current);
        return current;
      }
      current = current.parentElement;
    }
    return null;
  }

  // src/platforms/pixiv/pixiv-api.js
  var META_URL = (id) => `https://www.pixiv.net/ajax/illust/${id}`;
  var PAGES_URL = (id) => `https://www.pixiv.net/ajax/illust/${id}/pages`;
  function asJson(response) {
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  }
  async function fetchAjaxBody(url, label) {
    const data = await asJson(await fetch(url));
    if (!data || data.error) {
      throw new Error(data?.message || `${label} \u8FD4\u56DE\u9519\u8BEF`);
    }
    return data.body;
  }
  async function fetchIllustMeta(illustId) {
    const body = await fetchAjaxBody(META_URL(illustId), `illust/${illustId}`);
    if (!body || !body.illustId) {
      throw new Error(`illust/${illustId} \u54CD\u5E94\u7F3A\u5C11 body`);
    }
    return {
      illustId: body.illustId,
      illustTitle: body.illustTitle || "",
      userId: body.userId,
      userName: body.userName,
      pageCount: body.pageCount,
      // 单图作品 body.urls.original 直接就是原图
      originalUrl: body.urls?.original || null,
      tags: Array.isArray(body.tags?.tags) ? body.tags.tags.map((t2) => t2.tag) : []
    };
  }
  async function fetchIllustPages(illustId) {
    const body = await fetchAjaxBody(PAGES_URL(illustId), `illust/${illustId}/pages`);
    if (!Array.isArray(body)) {
      throw new Error(`illust/${illustId}/pages \u8FD4\u56DE\u7ED3\u6784\u5F02\u5E38`);
    }
    return body.map((p) => ({
      width: p.width,
      height: p.height,
      urls: p.urls || {}
    }));
  }

  // src/platforms/pixiv/pixiv-platform.js
  var DOWNLOAD_CONCURRENCY2 = 3;
  var ILLUST_ID_RE = /^\/(?:[a-z]{2}\/)?artworks\/(\d+)(?:\/|$)/;
  var DEBUG = false;
  function idFromLink(link) {
    if (!link?.href)
      return null;
    try {
      const url = new URL(link.href, window.location.href);
      return getPlatformForHost(url.hostname) === "pixiv" ? url.pathname.match(ILLUST_ID_RE)?.[1] || null : null;
    } catch {
      return null;
    }
  }
  function extractIllustId(target, container) {
    if (target.classList.contains("gtm-main-bookmark")) {
      return window.location.pathname.match(ILLUST_ID_RE)?.[1] || null;
    }
    const fromTarget = idFromLink(target.closest('a[href*="/artworks/"]'));
    if (fromTarget)
      return fromTarget;
    if (container && container !== document.body) {
      const ids = new Set(Array.from(container.querySelectorAll('a[href*="/artworks/"]')).map(idFromLink).filter(Boolean));
      if (ids.size === 1)
        return ids.values().next().value;
      if (ids.size > 1)
        return null;
      const entity = target.closest('[data-ga4-entity-id^="illust/"]');
      if (entity && container.contains(entity)) {
        return entity.getAttribute("data-ga4-entity-id").match(/^illust\/(\d+)$/)?.[1] || null;
      }
    }
    return null;
  }
  var PixivPlatform = class extends BasePlatform {
    constructor({ downloader, retryManager, proxyManager }) {
      super({ name: "pixiv", downloader, retryManager });
      this.proxyManager = proxyManager || new ProxyManager();
    }
    detectAction(event) {
      return Boolean(findPixivBookmarkButton(event.target));
    }
    async handleAction(event) {
      const bookmarkButton = findPixivBookmarkButton(event.target);
      if (!bookmarkButton) {
        if (DEBUG)
          console.log("[Pixiv] detector miss", {
            target: event.target,
            targetTag: event.target?.tagName,
            targetAria: event.target?.getAttribute?.("aria-label"),
            targetClass: event.target?.className
          });
        return false;
      }
      if (DEBUG)
        console.log("[Pixiv] handleAction start", bookmarkButton);
      await this.proxyManager.load();
      const container = findArtworkContainer(bookmarkButton);
      const illustId = extractIllustId(bookmarkButton, container);
      if (DEBUG)
        console.log("[Pixiv] illustId =", illustId);
      if (!illustId) {
        await this.handleError(new Error("\u672A\u627E\u5230 illustId"), { action: "detectIllustId" });
        return false;
      }
      let meta;
      let pages;
      try {
        [meta, pages] = await Promise.all([
          fetchIllustMeta(illustId),
          fetchIllustPages(illustId).catch((err) => {
            if (DEBUG)
              console.log("[Pixiv] /pages failed, fallback to meta.originalUrl:", err.message);
            return null;
          })
        ]);
        if (!pages && meta?.originalUrl) {
          pages = [{ urls: { original: meta.originalUrl } }];
        }
        if (DEBUG)
          console.log("[Pixiv] api ok", { author: meta?.userName, pageCount: pages?.length });
      } catch (error) {
        if (DEBUG)
          console.log("[Pixiv] api failed:", error.message, error);
        await this.handleError(error, { action: "fetchIllustMeta", url: `illust/${illustId}` });
        return false;
      }
      if (!pages || pages.length === 0) {
        await this.handleError(new Error("\u4F5C\u54C1\u65E0\u53EF\u4E0B\u8F7D\u9875\u9762"), { action: "fetchIllustPages", url: `illust/${illustId}/pages` });
        return false;
      }
      const fileMeta = {
        authorId: String(meta.userId || "unknown_author"),
        authorName: meta.userName || "unknown_author_name",
        illustId: String(meta.illustId || illustId),
        pageTotal: pages.length
      };
      let completedPages = 0;
      await mapLimit(pages, DOWNLOAD_CONCURRENCY2, async (page, i) => {
        const originalUrl = page.urls?.original;
        if (originalUrl) {
          try {
            await this.downloadWithFallback(originalUrl, {
              ...fileMeta,
              pageIndex: i + 1
            });
          } catch (error) {
            await this.handleError(error, { action: "downloadImage", url: originalUrl });
          }
        }
        completedPages += 1;
        this.sendBatchProgress(`pixiv:${fileMeta.illustId}`, completedPages, pages.length);
      });
      return true;
    }
    // 图片下载走反代优先：i.pximg.net 有防盗链（校验 Referer），
    // content script 里对它的 HEAD 请求是跨域 fetch，必然被 CORS 拦截。
    // 反代（Cloudflare Worker）服务端带 Referer 转发并返回 CORS 头，是可靠路径。
    // 反代失败时由后台带 Referer 获取原图，再交给 chrome.downloads 落盘。
    async downloadWithFallback(originalUrl, metadata) {
      const tried = /* @__PURE__ */ new Set();
      const proxyDomain = this.proxyManager.getProxyDomain();
      const candidates = proxyDomain && proxyDomain !== "YOUR_PROXY_DOMAIN_HERE" ? [this.replaceDomain(originalUrl, proxyDomain), originalUrl] : [originalUrl];
      let lastError;
      for (const url of candidates) {
        if (tried.has(url))
          continue;
        tried.add(url);
        try {
          await this.downloadImage(url, metadata);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error("\u6240\u6709\u4E0B\u8F7D\u6E90\u5747\u5931\u8D25");
    }
    replaceDomain(url, domain) {
      const parsed = new URL(url);
      parsed.hostname = domain;
      return parsed.toString();
    }
    async downloadImage(url, metadata) {
      const attemptDownload = async (imageUrl) => {
        if (new URL(imageUrl).hostname !== "i.pximg.net") {
          const response = await fetch(imageUrl, { method: "HEAD" });
          if (!response.ok) {
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
          }
        }
        await this.downloader.downloadImage({
          url: imageUrl,
          metadata: { ...metadata, platform: "pixiv" }
        });
      };
      if (!this.retryManager) {
        await attemptDownload(url);
        return;
      }
      await this.retryManager.retry(() => attemptDownload(url), {
        name: "Pixiv\u56FE\u7247\u4E0B\u8F7D",
        onRetry: ({ attempt }) => {
          if (attempt === 1) {
            chrome.runtime.sendMessage({
              action: "notify",
              level: "warning",
              title: t("notifRetryTitle", [], "\u4E0B\u8F7D\u91CD\u8BD5\u4E2D"),
              message: t("notifRetryPixiv", [], "Pixiv \u56FE\u7247\u6B63\u5728\u91CD\u8BD5\u2026")
            });
          }
        }
      });
    }
  };

  // src/content.js
  var ContentScript = class {
    constructor() {
      this.platforms = /* @__PURE__ */ new Map();
      this.config = new ConfigManager();
      this.downloader = new Downloader();
      this.retryManager = new RetryManager();
      this.proxyManager = new ProxyManager();
      this.handleClick = this.handleClick.bind(this);
    }
    async init() {
      const switches = await this.config.getSwitches();
      this.updatePlatforms(switches);
      document.addEventListener("click", this.handleClick, true);
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync")
          return;
        if (changes.twitterSwitchActive || changes.pixivSwitchActive) {
          const twitterSwitchActive = changes.twitterSwitchActive ? changes.twitterSwitchActive.newValue : this.platforms.has("twitter");
          const pixivSwitchActive = changes.pixivSwitchActive ? changes.pixivSwitchActive.newValue : this.platforms.has("pixiv");
          this.updatePlatforms({ twitterSwitchActive, pixivSwitchActive });
        }
      });
    }
    updatePlatforms({ twitterSwitchActive, pixivSwitchActive }) {
      const platform = getPlatformForHost(window.location.hostname);
      if (platform === "twitter" && twitterSwitchActive) {
        if (!this.platforms.has("twitter")) {
          this.platforms.set("twitter", new TwitterPlatform({
            downloader: this.downloader,
            retryManager: this.retryManager
          }));
        }
      } else {
        this.platforms.delete("twitter");
      }
      if (platform === "pixiv" && pixivSwitchActive) {
        if (!this.platforms.has("pixiv")) {
          this.platforms.set("pixiv", new PixivPlatform({
            downloader: this.downloader,
            retryManager: this.retryManager,
            proxyManager: this.proxyManager
          }));
        }
      } else {
        this.platforms.delete("pixiv");
      }
    }
    async handleClick(event) {
      for (const platform of this.platforms.values()) {
        if (!platform.detectAction(event))
          continue;
        try {
          await platform.handleAction(event);
        } catch (error) {
          await platform.handleError(error, { action: "handleAction" });
        }
        break;
      }
    }
  };
  new ContentScript().init();
})();
//# sourceMappingURL=content.js.map
