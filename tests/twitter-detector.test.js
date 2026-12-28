import { describe, it, expect } from 'vitest';
import {
  extractTweetImages,
  extractTweetMetadata,
  extractTweetVideoComponents,
  findTweetContainer,
  isTweetMediaUrl,
  resolveTweetImageUrl
} from '../src/platforms/twitter/twitter-detector.js';

describe('twitter-detector', () => {
  describe('isTweetMediaUrl', () => {
    it('精确校验 pbs.twimg.com/media/ 并拒绝伪装参数或子域', () => {
      expect(isTweetMediaUrl('https://pbs.twimg.com/media/Gf4_aABC?format=webp&name=small')).toBe(true);
      expect(isTweetMediaUrl('https://example.com/img.jpg?ref=pbs.twimg.com/media/')).toBe(false);
      expect(isTweetMediaUrl('https://pbs.twimg.com.evil.com/media/Gf4_aABC.jpg')).toBe(false);
      expect(isTweetMediaUrl('https://pbs.twimg.com/profile_images/123/avatar.jpg')).toBe(false);
      expect(isTweetMediaUrl('javascript:alert(1)')).toBe(false);
    });
  });

  describe('extractTweetImages', () => {
    it('正确提取推文图片并根据 pathname 基础路径去重', () => {
      const container = document.createElement('div');
      container.innerHTML = `
        <div>
          <!-- 同一张图带有不同参数 -->
          <img src="https://pbs.twimg.com/media/Gf4_aABC?format=jpg&name=small">
          <img src="https://pbs.twimg.com/media/Gf4_aABC.jpg?name=large">
          <!-- 另一张图 -->
          <img src="https://pbs.twimg.com/media/Gf4_aXYZ?format=png&name=small">
          <!-- 非推文内容图（如头像） -->
          <img src="https://pbs.twimg.com/profile_images/123/avatar.jpg">
          <!-- 伪装 query 参数 -->
          <img src="https://evil.example.com/a.jpg?ref=pbs.twimg.com/media/fake">
        </div>
      `;

      const images = extractTweetImages(container);
      expect(images).toHaveLength(2);
      expect(images[0].src).toContain('Gf4_aABC');
      expect(images[1].src).toContain('Gf4_aXYZ');
    });

    it('保留外层 <a role="link"> 内图片并排除引用推文内图片', () => {
      const container = document.createElement('article');
      container.setAttribute('data-testid', 'tweet');
      container.innerHTML = `
        <a role="link" href="/alice/status/100/photo/1">
          <img src="https://pbs.twimg.com/media/OuterImg?format=jpg&name=small">
        </a>
        <div role="link" tabindex="0">
          <img src="https://pbs.twimg.com/media/QuotedDivImg?format=jpg&name=small">
        </div>
        <article>
          <img src="https://pbs.twimg.com/media/QuotedArticleImg?format=jpg&name=small">
        </article>
      `;

      const images = extractTweetImages(container);
      expect(images).toHaveLength(1);
      expect(images[0].src).toContain('OuterImg');
    });

    it('支持新版懒加载 srcset 候选并挑选最大描述符 URL', () => {
      const container = document.createElement('div');
      container.innerHTML = `
        <img srcset="https://pbs.twimg.com/media/LazyImg?format=webp&name=small 320w, https://pbs.twimg.com/media/LazyImg?format=webp&name=large 1200w">
      `;

      const images = extractTweetImages(container);
      expect(images).toHaveLength(1);
      expect(resolveTweetImageUrl(images[0])).toBe('https://pbs.twimg.com/media/LazyImg?format=webp&name=large');
    });
  });

  describe('extractTweetMetadata', () => {
    it('排除引用推文元数据同时不误伤外层 <a role="link">', () => {
      const container = document.createElement('article');
      container.setAttribute('data-testid', 'tweet');
      container.innerHTML = `
        <div data-testid="User-Name">
          <a role="link" href="/outer_author">
            <span>Outer Name</span>
            <span>@outer_author</span>
          </a>
        </div>
        <a role="link" href="/outer_author/status/111222333">
          <time datetime="2026-12-20T08:00:00.000Z">Dec 20</time>
        </a>
        <div role="link" tabindex="0">
          <div data-testid="User-Name">
            <span>@quoted_author</span>
          </div>
          <a role="link" href="/quoted_author/status/999888777">
            <time datetime="2020-01-01T00:00:00.000Z">Jan 1</time>
          </a>
        </div>
      `;

      const meta = extractTweetMetadata(container);
      expect(meta).toEqual({
        authorId: '@outer_author',
        tweetId: '111222333',
        tweetTime: '20261220'
      });
    });

    it('显示昵称含 @ 时优先提取严格 handle，未命中时回退最后一个含 @ 的外层 span', () => {
      const container = document.createElement('article');
      container.innerHTML = `
        <div data-testid="User-Name">
          <span>Alice @ Tokyo</span>
          <span>@alice_real</span>
        </div>
      `;
      expect(extractTweetMetadata(container).authorId).toBe('@alice_real');

      const fallbackContainer = document.createElement('article');
      fallbackContainer.innerHTML = `
        <div data-testid="User-Name">
          <span>Alice @ Tokyo</span>
          <span>Bob @ Osaka</span>
        </div>
      `;
      expect(extractTweetMetadata(fallbackContainer).authorId).toBe('Bob @ Osaka');
    });

    it('支持新版 x-web DOM（[id$="-author"] 与 a[id$="-time"] 相对链接）', () => {
      const container = document.createElement('article');
      container.innerHTML = `
        <a id="tweet-555-author" role="link" href="/xweb_user">XWeb User @xweb_user</a>
        <a id="tweet-555-time" role="link" href="/xweb_user/status/555666777" datetime="2026-12-25T10:00:00.000Z">2h</a>
        <article>
          <a id="tweet-888-author" role="link" href="/nested_user">@nested_user</a>
          <a id="tweet-888-time" role="link" href="/nested_user/status/888999000" datetime="2021-02-03T00:00:00.000Z">old</a>
        </article>
      `;

      const meta = extractTweetMetadata(container);
      expect(meta).toEqual({
        authorId: '@xweb_user',
        tweetId: '555666777',
        tweetTime: '20261225'
      });
    });

    it('无 @ 前缀时从外层状态链接提取 handle 并跳过 /i/status/', () => {
      const container = document.createElement('article');
      container.innerHTML = `
        <a href="/i/status/100001">i link</a>
        <a role="link" href="/real_handle/status/100002">status</a>
      `;

      const meta = extractTweetMetadata(container);
      expect(meta.authorId).toBe('@real_handle');
      expect(meta.tweetId).toBe('100001');
    });

    it('非法 datetime 回退 unknown_time', () => {
      const container = document.createElement('article');
      container.innerHTML = `
        <a role="link" href="/alice/status/42">
          <time datetime="invalid-date">bad</time>
        </a>
      `;

      const meta = extractTweetMetadata(container);
      expect(meta.tweetTime).toBe('unknown_time');
      expect(meta.tweetId).toBe('42');
    });
  });

  describe('findTweetContainer', () => {
    it('支持匹配 article[data-testid="tweet"]', () => {
      const article = document.createElement('article');
      article.setAttribute('data-testid', 'tweet');
      const likeBtn = document.createElement('button');
      likeBtn.setAttribute('data-testid', 'like');
      article.appendChild(likeBtn);
      document.body.appendChild(article);

      const found = findTweetContainer(likeBtn);
      expect(found).toBe(article);

      document.body.removeChild(article);
    });

    it('回退匹配新版 data-engagement-action="like" 与普通 article，且不误触发 unlike', () => {
      const article = document.createElement('article');
      const likeBtn = document.createElement('button');
      likeBtn.setAttribute('data-engagement-action', 'like');
      const unlikeBtn = document.createElement('button');
      unlikeBtn.setAttribute('data-engagement-action', 'unlike');
      article.appendChild(likeBtn);
      article.appendChild(unlikeBtn);
      document.body.appendChild(article);

      expect(findTweetContainer(likeBtn)).toBe(article);
      expect(findTweetContainer(unlikeBtn)).toBeNull();

      document.body.removeChild(article);
    });

    it('回退匹配 cellInnerDiv', () => {
      const cell = document.createElement('div');
      cell.setAttribute('data-testid', 'cellInnerDiv');
      const likeBtn = document.createElement('button');
      likeBtn.setAttribute('data-testid', 'like');
      cell.appendChild(likeBtn);
      document.body.appendChild(cell);

      const found = findTweetContainer(likeBtn);
      expect(found).toBe(cell);

      document.body.removeChild(cell);
    });
  });

  describe('extractTweetVideoComponents', () => {
    it('同时识别 videoComponent 容器与裸 video 元素（GIF 形态）', () => {
      const container = document.createElement('div');
      container.innerHTML = `
        <div>
          <!-- 普通视频：videoComponent 容器包裹 -->
          <div data-testid="videoComponent">
            <video poster="https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/abc.jpg"></video>
          </div>
          <!-- GIF：直接是裸 video 元素，poster 为 tweet_video_thumb -->
          <video poster="https://pbs.twimg.com/tweet_video_thumb/Gf4abc123/img/xyz.jpg" loop muted></video>
        </div>
      `;

      const components = extractTweetVideoComponents(container);
      const videos = components.map(c => (c.tagName === 'VIDEO' ? c : c.querySelector('video')));

      expect(components).toHaveLength(2);
      expect(videos[0].getAttribute('poster')).toContain('ext_tw_video_thumb');
      expect(videos[1].tagName).toBe('VIDEO');
      expect(videos[1].getAttribute('poster')).toContain('tweet_video_thumb');
    });

    it('videoComponent 内的 video 不会被重复计入，引用推文内视频被排除', () => {
      const container = document.createElement('article');
      container.innerHTML = `
        <div data-testid="videoComponent">
          <video poster="https://pbs.twimg.com/amplify_video_thumb/1/img/a.jpg"></video>
        </div>
        <div role="link" tabindex="0">
          <div data-testid="videoComponent">
            <video poster="https://pbs.twimg.com/amplify_video_thumb/2/img/quoted.jpg"></video>
          </div>
        </div>
        <article>
          <video poster="https://pbs.twimg.com/tweet_video_thumb/3/img/nested.jpg"></video>
        </article>
      `;

      const components = extractTweetVideoComponents(container);
      expect(components).toHaveLength(1);
      expect(components[0].getAttribute('data-testid')).toBe('videoComponent');
      expect(components[0].querySelector('video').getAttribute('poster')).toContain('/1/');
    });
  });
});
