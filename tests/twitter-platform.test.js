import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TwitterPlatform } from '../src/platforms/twitter/twitter-platform.js';
import { RetryManager } from '../src/utils/retry.js';

function makePlatform(overrides = {}) {
  const downloader = overrides.downloader || {
    downloadImage: vi.fn().mockResolvedValue({ success: true }),
    downloadVideo: vi.fn().mockResolvedValue({ success: true })
  };
  const retryManager = 'retryManager' in overrides ? overrides.retryManager : null;
  return new TwitterPlatform({ downloader, retryManager });
}

describe('TwitterPlatform 与 inject.js 的 postMessage 桥接', () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  it('仅导入模块（未实例化）时不向 window 注册 message 监听', async () => {
    vi.resetModules();
    const addSpy = vi.spyOn(window, 'addEventListener');
    const mod = await import('../src/platforms/twitter/twitter-platform.js');
    expect(addSpy.mock.calls.filter(call => call[0] === 'message')).toHaveLength(0);

    const postSpy = vi.spyOn(window, 'postMessage');
    new mod.TwitterPlatform({ downloader: {}, retryManager: null });
    expect(addSpy.mock.calls.filter(call => call[0] === 'message')).toHaveLength(1);
    expect(postSpy).toHaveBeenCalledWith(
      { source: 'mh-content', type: 'mh:request-videos' },
      window.location.origin
    );
    postSpy.mockRestore();
    addSpy.mockRestore();
  });

  it('通过 mh:video-captured 消息接收视频数据并写入缓存', async () => {
    const platform = makePlatform();

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '2106383896673947652',
        videoUrl: 'https://video.twimg.com/tweet_video/abc.mp4',
        resolution: '480x480'
      }
    }, '*');

    await vi.waitFor(() => {
      expect(platform.getVideoUrlFromCache('2106383896673947652')).toBeTruthy();
    });

    const cached = platform.getVideoUrlFromCache('2106383896673947652');
    expect(cached.videoUrl).toBe('https://video.twimg.com/tweet_video/abc.mp4');
    expect(cached.resolution).toBe('480x480');
  });

  it('构造时请求快照并接收 mh:video-snapshot 回放（resolution unknown 归一化为 null）', async () => {
    window.addEventListener('message', event => {
      if (event.data?.source === 'mh-content' && event.data?.type === 'mh:request-videos') {
        window.postMessage({
          source: 'mh-inject',
          type: 'mh:video-snapshot',
          payload: [
            { tweetId: '111', videoUrl: 'https://video.twimg.com/a.mp4', resolution: '720x720' },
            { tweetId: '222', videoUrl: 'https://video.twimg.com/tweet_video/gif.mp4', resolution: 'unknown' }
          ]
        }, '*');
      }
    });

    const platform = makePlatform();

    await vi.waitFor(() => {
      expect(platform.getVideoUrlFromCache('222')).toBeTruthy();
    });
    expect(platform.getVideoUrlFromCache('111').videoUrl).toBe('https://video.twimg.com/a.mp4');
    expect(platform.getVideoUrlFromCache('222').videoUrl).toBe('https://video.twimg.com/tweet_video/gif.mp4');
    expect(platform.getVideoUrlFromCache('222').resolution).toBeNull();
  });

  it('忽略来源不明、非同窗、非法 tweetId、伪装域名或 m3u8 消息', async () => {
    const platform = makePlatform();

    window.postMessage({
      source: 'unknown-source',
      type: 'mh:video-captured',
      payload: { tweetId: '999', videoUrl: 'https://video.twimg.com/x.mp4' }
    }, '*');

    window.dispatchEvent(new MessageEvent('message', {
      source: null,
      data: {
        source: 'mh-inject',
        type: 'mh:video-captured',
        payload: { tweetId: '666', videoUrl: 'https://video.twimg.com/cross.mp4' }
      }
    }));

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: { tweetId: '777', videoUrl: 'https://video.twimg.com.evil.com/payload.mp4' }
    }, '*');

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: { tweetId: '778', videoUrl: 'http://video.twimg.com/insecure.mp4' }
    }, '*');

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: { tweetId: '779', videoUrl: 'https://video.twimg.com/ext_tw_video/1/pl/master.m3u8' }
    }, '*');

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: { tweetId: 'abc123', videoUrl: 'https://video.twimg.com/bad-id.mp4' }
    }, '*');

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: { tweetId: '888' }
    }, '*');

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(platform.getVideoUrlFromCache('999')).toBeNull();
    expect(platform.getVideoUrlFromCache('666')).toBeNull();
    expect(platform.getVideoUrlFromCache('777')).toBeNull();
    expect(platform.getVideoUrlFromCache('778')).toBeNull();
    expect(platform.getVideoUrlFromCache('779')).toBeNull();
    expect(platform.getVideoUrlFromCache('abc123')).toBeNull();
    expect(platform.getVideoUrlFromCache('888')).toBeNull();
  });
});

describe('TwitterPlatform 图片与多视频下载行为', () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  it('format=webp 先改写为 jpg&name=orig 预检，200 时下载 jpg URL', async () => {
    const downloader = { downloadImage: vi.fn().mockResolvedValue({ success: true }) };
    const platform = makePlatform({ downloader, retryManager: new RetryManager({ maxRetries: 2, baseDelay: 1 }) });

    global.fetch.mockResolvedValueOnce({ ok: true, status: 200 });

    await platform.downloadImage('https://pbs.twimg.com/media/HamxRVmawAAFqiX?format=webp&name=orig', { tweetId: '1' });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://pbs.twimg.com/media/HamxRVmawAAFqiX?format=jpg&name=orig',
      { method: 'HEAD' }
    );
    expect(downloader.downloadImage).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://pbs.twimg.com/media/HamxRVmawAAFqiX?format=jpg&name=orig'
    }));
  });

  it('format=webp 在 jpg 404 时回退 png&name=orig，成功则下载 png URL', async () => {
    const downloader = { downloadImage: vi.fn().mockResolvedValue({ success: true }) };
    const platform = makePlatform({ downloader, retryManager: new RetryManager({ maxRetries: 2, baseDelay: 1 }) });

    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    await platform.downloadImage('https://pbs.twimg.com/media/PngOnly?format=webp&name=orig', { tweetId: '2' });

    expect(global.fetch).toHaveBeenNthCalledWith(1, 'https://pbs.twimg.com/media/PngOnly?format=jpg&name=orig', { method: 'HEAD' });
    expect(global.fetch).toHaveBeenNthCalledWith(2, 'https://pbs.twimg.com/media/PngOnly?format=png&name=orig', { method: 'HEAD' });
    expect(downloader.downloadImage).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://pbs.twimg.com/media/PngOnly?format=png&name=orig'
    }));
  });

  it('format=webp 在 jpg 与 png 都 404 时抛出原始 404 错误', async () => {
    const downloader = { downloadImage: vi.fn() };
    const platform = makePlatform({ downloader, retryManager: new RetryManager({ maxRetries: 2, baseDelay: 1 }) });

    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    await expect(
      platform.downloadImage('https://pbs.twimg.com/media/Missing?format=webp&name=orig', { tweetId: '3' })
    ).rejects.toMatchObject({ status: 404 });
    expect(downloader.downloadImage).not.toHaveBeenCalled();
  });

  it('多视频推文按 poster/索引匹配各自 URL，不重复下载首个视频', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true })
    };
    const platform = makePlatform({ downloader });
    platform.sendBatchProgress = vi.fn();

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '5001',
        videoUrl: 'https://video.twimg.com/v1.mp4',
        resolution: '1280x720',
        mediaIndex: 0,
        poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5001/pu/img/thumb1.jpg',
        videos: [
          {
            tweetId: '5001',
            videoUrl: 'https://video.twimg.com/v1.mp4',
            resolution: '1280x720',
            mediaIndex: 0,
            poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5001/pu/img/thumb1.jpg'
          },
          {
            tweetId: '5001',
            videoUrl: 'https://video.twimg.com/tweet_video/v2.mp4',
            resolution: 'unknown',
            mediaIndex: 1,
            poster: 'https://pbs.twimg.com/tweet_video_thumb/thumb2?format=webp'
          }
        ]
      }
    }, '*');

    await vi.waitFor(() => {
      expect(platform.getVideosFromCache('5001')).toHaveLength(2);
    });

    const article = document.createElement('article');
    article.setAttribute('data-testid', 'tweet');
    article.innerHTML = `
      <div data-testid="User-Name"><span>@multi</span></div>
      <a role="link" href="/multi/status/5001"><time datetime="2026-12-28T00:00:00.000Z">now</time></a>
      <button data-testid="like">like</button>
      <div data-testid="videoComponent"><video poster="https://pbs.twimg.com/tweet_video_thumb/thumb2.jpg"></video></div>
      <div data-testid="videoComponent"><video poster="https://pbs.twimg.com/ext_tw_video_thumb/5001/pu/img/thumb1.jpg"></video></div>
    `;
    document.body.appendChild(article);

    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });

    expect(downloader.downloadVideo).toHaveBeenCalledTimes(2);
    expect(downloader.downloadVideo).toHaveBeenNthCalledWith(1, expect.objectContaining({
      url: 'https://video.twimg.com/tweet_video/v2.mp4',
      metadata: expect.objectContaining({ resolution: null, tweetId: '5001' })
    }));
    expect(downloader.downloadVideo).toHaveBeenNthCalledWith(2, expect.objectContaining({
      url: 'https://video.twimg.com/v1.mp4',
      metadata: expect.objectContaining({ resolution: '1280x720', tweetId: '5001' })
    }));

    document.body.removeChild(article);
  });

  it('乱序且第二个组件缺 poster 时仍分配剩余未占用视频 v0', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true })
    };
    const platform = makePlatform({ downloader });
    platform.sendBatchProgress = vi.fn();

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '5002',
        videos: [
          {
            tweetId: '5002',
            videoUrl: 'https://video.twimg.com/v0.mp4',
            resolution: '640x360',
            mediaIndex: 0,
            poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5002/pu/img/poster0.jpg'
          },
          {
            tweetId: '5002',
            videoUrl: 'https://video.twimg.com/v1.mp4',
            resolution: '1280x720',
            mediaIndex: 1,
            poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5002/pu/img/poster1.jpg'
          }
        ]
      }
    }, '*');

    await vi.waitFor(() => {
      expect(platform.getVideosFromCache('5002')).toHaveLength(2);
    });

    const article = document.createElement('article');
    article.setAttribute('data-testid', 'tweet');
    article.innerHTML = `
      <div data-testid="User-Name"><span>@fallback</span></div>
      <a role="link" href="/fallback/status/5002"><time datetime="2026-12-28T00:00:00.000Z">now</time></a>
      <button data-testid="like">like</button>
      <div data-testid="videoComponent"><video poster="https://pbs.twimg.com/ext_tw_video_thumb/5002/pu/img/poster1.jpg"></video></div>
      <div data-testid="videoComponent"><video></video></div>
    `;
    document.body.appendChild(article);

    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });

    expect(downloader.downloadVideo).toHaveBeenCalledTimes(2);
    expect(downloader.downloadVideo).toHaveBeenNthCalledWith(1, expect.objectContaining({
      url: 'https://video.twimg.com/v1.mp4',
      metadata: expect.objectContaining({ resolution: '1280x720', tweetId: '5002' })
    }));
    expect(downloader.downloadVideo).toHaveBeenNthCalledWith(2, expect.objectContaining({
      url: 'https://video.twimg.com/v0.mp4',
      metadata: expect.objectContaining({ resolution: '640x360', tweetId: '5002' })
    }));

    document.body.removeChild(article);
  });

  it('重复缓存同一 videoUrl 时空字段不会覆盖已有非空元数据', async () => {
    const platform = makePlatform();

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '5003',
        videoUrl: 'https://video.twimg.com/keep.mp4',
        resolution: '1920x1080',
        mediaIndex: 0,
        poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5003/pu/img/keep.jpg'
      }
    }, '*');

    await vi.waitFor(() => {
      expect(platform.getVideosFromCache('5003')).toHaveLength(1);
    });

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '5003',
        videoUrl: 'https://video.twimg.com/keep.mp4',
        resolution: null,
        mediaIndex: null,
        poster: null
      }
    }, '*');

    await new Promise(resolve => setTimeout(resolve, 20));
    const [cached] = platform.getVideosFromCache('5003');
    expect(cached).toMatchObject({
      videoUrl: 'https://video.twimg.com/keep.mp4',
      resolution: '1920x1080',
      mediaIndex: 0,
      poster: 'https://pbs.twimg.com/ext_tw_video_thumb/5003/pu/img/keep.jpg'
    });
  });

  it('兜底 video 直连严格拒绝非 video.twimg.com 或 m3u8', async () => {
    const downloader = { downloadVideo: vi.fn().mockResolvedValue({ success: true }) };
    const platform = makePlatform({ downloader });
    platform.fetchApiVideos = vi.fn().mockResolvedValue([]);

    await platform.attemptVideoDownload({ tweetId: '9001' }, null, {
      src: 'https://video.twimg.com.evil.com/fake.mp4'
    });
    await platform.attemptVideoDownload({ tweetId: '9001' }, null, {
      src: 'https://video.twimg.com/ext_tw_video/1/pl/a.m3u8'
    });
    expect(downloader.downloadVideo).not.toHaveBeenCalled();

    await platform.attemptVideoDownload({ tweetId: '9001' }, null, {
      src: 'https://video.twimg.com/tweet_video/direct.mp4'
    });
    expect(downloader.downloadVideo).toHaveBeenCalledTimes(1);
    expect(downloader.downloadVideo).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://video.twimg.com/tweet_video/direct.mp4'
    }));
  });
});
