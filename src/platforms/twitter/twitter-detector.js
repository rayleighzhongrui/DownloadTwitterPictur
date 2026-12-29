function getOrigin() {
  return typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'https://x.com';
}

// X 外层作者/时间/图片链接本身是 <a role="link">，仅把容器内的嵌套 article 或非 <a> 的 role="link" 视为引用推文子树
function isInsideQuotedTweet(el, container) {
  let node = el;
  while (node && node !== container) {
    if (
      node.tagName === 'ARTICLE'
      || (node.tagName !== 'A' && node.getAttribute('role') === 'link')
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function parseStatusUrl(rawHref) {
  if (!rawHref || typeof rawHref !== 'string') return null;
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
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

export function isTweetMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const url = new URL(rawUrl, getOrigin());
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.hostname === 'pbs.twimg.com'
      && url.pathname.startsWith('/media/');
  } catch {
    return false;
  }
}

export function normalizeMediaPath(rawUrl) {
  const url = new URL(rawUrl, getOrigin());
  const cleanPath = url.pathname.split(':')[0];
  return cleanPath.replace(/\.(jpg|jpeg|png|webp|gif)$/i, '');
}

function pickSrcsetMediaUrl(srcset) {
  if (!srcset || typeof srcset !== 'string') return null;
  let bestUrl = null;
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const candidate = tokens[0];
    if (!candidate || !isTweetMediaUrl(candidate)) continue;
    const descriptor = tokens[1] || '';
    const numMatch = descriptor.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
    const score = numMatch ? Number(numMatch[1]) : 0;
    if (score >= bestScore) {
      bestScore = score;
      bestUrl = candidate;
    }
  }
  return bestUrl;
}

export function resolveTweetImageUrl(img) {
  if (!img) return null;
  const rawSrc = img.getAttribute?.('src') || img.src || '';
  if (isTweetMediaUrl(rawSrc)) return rawSrc;
  const rawSrcset = img.getAttribute?.('srcset') || img.srcset || '';
  return pickSrcsetMediaUrl(rawSrcset);
}

export function findTweetContainer(eventTarget) {
  if (!eventTarget || typeof eventTarget.closest !== 'function') return null;
  const likeButton = eventTarget.closest('[data-testid="like"]')
    || eventTarget.closest('[data-engagement-action="like"]');
  if (!likeButton) return null;
  // 优先匹配标准推文 article，兜底匹配普通 article 与虚拟列表容器 cellInnerDiv
  return likeButton.closest('article[data-testid="tweet"]')
    || likeButton.closest('article')
    || likeButton.closest('[data-testid="cellInnerDiv"]');
}

function extractAuthorId(container) {
  let startsWithAt = null;
  let lastContainsAt = null;
  for (const span of container.querySelectorAll('[data-testid="User-Name"] span')) {
    if (isInsideQuotedTweet(span, container)) continue;
    const textContent = span.textContent.trim();
    if (/^@[A-Za-z0-9_]+$/.test(textContent)) {
      return textContent;
    }
    if (!startsWithAt && textContent.startsWith('@')) {
      startsWithAt = textContent;
    }
    if (textContent.includes('@')) {
      lastContainsAt = textContent;
    }
  }
  if (startsWithAt || lastContainsAt) {
    return startsWithAt || lastContainsAt;
  }

  for (const authorEl of container.querySelectorAll('[id$="-author"]')) {
    if (isInsideQuotedTweet(authorEl, container)) continue;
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
    if (isInsideQuotedTweet(link, container)) continue;
    const parsed = parseStatusUrl(link.getAttribute('href') || link.href);
    if (parsed?.handle && parsed.handle !== 'i') {
      return `@${parsed.handle}`;
    }
  }

  return 'unknown_author';
}

function extractTweetId(container) {
  for (const timeEl of container.querySelectorAll('time')) {
    if (isInsideQuotedTweet(timeEl, container)) continue;
    const link = timeEl.closest('a[href*="/status/"]');
    if (link && container.contains(link) && !isInsideQuotedTweet(link, container)) {
      const parsed = parseStatusUrl(link.getAttribute('href') || link.href);
      if (parsed?.tweetId) return parsed.tweetId;
    }
  }

  const statusLinks = [
    ...container.querySelectorAll('a[id$="-time"][href*="/status/"]'),
    ...container.querySelectorAll('a[href*="/status/"]')
  ];
  for (const link of statusLinks) {
    if (isInsideQuotedTweet(link, container)) continue;
    const parsed = parseStatusUrl(link.getAttribute('href') || link.href);
    if (parsed?.tweetId) return parsed.tweetId;
  }

  return 'unknown_tweet_id';
}

function extractTweetTime(container) {
  for (const timeEl of container.querySelectorAll('time')) {
    if (isInsideQuotedTweet(timeEl, container)) continue;
    const formatted = formatValidDate(timeEl.getAttribute('datetime'));
    if (formatted) return formatted;
  }

  for (const timeLink of container.querySelectorAll('a[id$="-time"]')) {
    if (isInsideQuotedTweet(timeLink, container)) continue;
    const formatted = formatValidDate(timeLink.getAttribute('datetime'));
    if (formatted) return formatted;
  }

  return 'unknown_time';
}

export function extractTweetMetadata(container) {
  return {
    authorId: extractAuthorId(container),
    tweetId: extractTweetId(container),
    tweetTime: extractTweetTime(container)
  };
}

export function extractTweetImages(container) {
  const seen = new Set();
  const result = [];

  for (const img of container.querySelectorAll('img')) {
    if (isInsideQuotedTweet(img, container)) continue;
    const mediaUrl = resolveTweetImageUrl(img);
    if (!mediaUrl) continue;
    try {
      const key = normalizeMediaPath(mediaUrl);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(img);
    } catch {
      result.push(img);
    }
  }

  return result;
}

export function extractTweetVideoComponents(container) {
  // videoComponent 覆盖普通视频播放器；GIF 等其它形态直接落在 <video> 元素上
  const components = new Set(
    Array.from(container.querySelectorAll('[data-testid="videoComponent"]'))
      .filter(el => !isInsideQuotedTweet(el, container))
  );
  for (const video of container.querySelectorAll('video')) {
    if (isInsideQuotedTweet(video, container)) continue;
    const wrapper = video.closest('[data-testid="videoComponent"]');
    const target = wrapper && container.contains(wrapper) && !isInsideQuotedTweet(wrapper, container)
      ? wrapper
      : video;
    components.add(target);
  }
  return Array.from(components);
}
