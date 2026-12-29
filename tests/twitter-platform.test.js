import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TwitterPlatform,
  mergeTweetImages,
  shouldZipTwitterImages,
  resetTwitterPlatformState
} from '../src/platforms/twitter/twitter-platform.js';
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

function makeTweetArticle({ author = '@zipuser', tweetId = '7001', imgIds = [], videoPoster = null } = {}) {
  const article = document.createElement('article');
  article.setAttribute('data-testid', 'tweet');
  const imgs = imgIds.map(id => `<img src="https://pbs.twimg.com/media/${id}?format=jpg&name=small">`).join('');
  const video = videoPoster ? `<div data-testid="videoComponent"><video poster="${videoPoster}"></video></div>` : '';
  article.innerHTML = `
    <div data-testid="User-Name"><span>${author}</span></div>
    <a role="link" href="/${author.replace('@', '')}/status/${tweetId}"><time datetime="2026-12-29T00:00:00.000Z">now</time></a>
    <button data-testid="like">like</button>
    ${imgs}
    ${video}
  `;
  return article;
}

function makeImageResponse(bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), contentType = 'image/jpeg') {
  return {
    ok: true,
    status: 200,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? contentType : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

describe('TwitterPlatform L1+L2+L3 合并与 ZIP 打包双轨通道', () => {
  let runtimeMessages;
  let createObjectURLSpy;
  let revokeObjectURLSpy;

  beforeEach(() => {
    resetTwitterPlatformState();
    runtimeMessages = [];
    global.fetch = vi.fn();
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(msg => { runtimeMessages.push(msg); }),
        onMessage: { addListener: vi.fn() }
      },
      storage: {
        local: {
          get: vi.fn(async () => ({ errorLogs: [] })),
          set: vi.fn(async () => {})
        }
      },
      i18n: { getMessage: vi.fn(() => '') }
    });
    createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:https://x.com/mock-zip');
    revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    vi.unstubAllGlobals();
    resetTwitterPlatformState();
  });

  it('L1/L2/L3 合并按 mediaIndex 升序、去重并追加 L2 独有项，混排保持 _pNN 序号对齐', () => {
    const l1 = [
      { url: 'https://pbs.twimg.com/media/C.jpg', mediaIndex: 2 },
      { url: 'https://pbs.twimg.com/media/A.jpg', mediaIndex: 0 }
    ];
    const l2 = [
      'https://pbs.twimg.com/media/A?format=jpg&name=small',
      'https://pbs.twimg.com/media/D?format=png&name=small'
    ];
    const merged = mergeTweetImages(l1, l2);
    expect(merged.map(m => ({ url: m.url, pageIndex: m.pageIndex, pageTotal: m.pageTotal, source: m.source }))).toEqual([
      { url: 'https://pbs.twimg.com/media/A.jpg?name=orig', pageIndex: 1, pageTotal: 4, source: 'l1' },
      { url: 'https://pbs.twimg.com/media/C.jpg?name=orig', pageIndex: 3, pageTotal: 4, source: 'l1' },
      { url: 'https://pbs.twimg.com/media/D?format=png&name=orig', pageIndex: 4, pageTotal: 4, source: 'l2' }
    ]);

    // L1 缺失时完全退回 L2
    const l2Only = mergeTweetImages([], ['https://pbs.twimg.com/media/X?format=jpg&name=small']);
    expect(l2Only).toEqual([
      { url: 'https://pbs.twimg.com/media/X?format=jpg&name=orig', mediaIndex: null, source: 'l2', pageIndex: 1, pageTotal: 1 }
    ]);

    // L2 为空时使用 L1
    const l1Only = mergeTweetImages([{ url: 'https://pbs.twimg.com/media/Y.jpg', mediaIndex: 0 }], []);
    expect(l1Only).toHaveLength(1);
    expect(l1Only[0].source).toBe('l1');
  });

  it('shouldZipTwitterImages 正确判定 off / over4 / multi 三态阈值', () => {
    expect(shouldZipTwitterImages(10, 'off')).toBe(false);
    expect(shouldZipTwitterImages(4, 'over4')).toBe(false);
    expect(shouldZipTwitterImages(5, 'over4')).toBe(true);
    expect(shouldZipTwitterImages(1, 'multi')).toBe(false);
    expect(shouldZipTwitterImages(2, 'multi')).toBe(true);
    expect(shouldZipTwitterImages(4, 'unknown')).toBe(false);
    expect(shouldZipTwitterImages(5, 'unknown')).toBe(true);
  });

  it('通道 A 成功路径：5+ 张图优先以 Blob URL 调 downloadZip', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: true, downloadId: 1 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('over4'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async () => makeImageResponse());

    const article = makeTweetArticle({ tweetId: '7010', imgIds: ['I1', 'I2', 'I3', 'I4', 'I5'] });
    document.body.appendChild(article);
    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });
    document.body.removeChild(article);

    expect(downloader.downloadImage).not.toHaveBeenCalled();
    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    const call = downloader.downloadZip.mock.calls[0][0];
    expect(call.url).toBe('blob:https://x.com/mock-zip');
    expect(call.filename).toBe('@zipuser_7010.zip');
    expect(call.metadata).toMatchObject({ successCount: 5, missingCount: 0, totalCount: 5, allowFallback: true });
    expect(runtimeMessages.some(m => m.action === 'zipStatus' && m.stage === 'packing')).toBe(true);
  });

  it('通道 A 失败且 ≤16MB 时自动降级通道 B（data: URL）并释放 blob URL', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn()
        .mockResolvedValueOnce({ success: false, error: 'blob unsupported' })
        .mockResolvedValueOnce({ success: true, downloadId: 2 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async () => makeImageResponse());

    const article = makeTweetArticle({ tweetId: '7020', imgIds: ['A1', 'A2'] });
    document.body.appendChild(article);
    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });
    document.body.removeChild(article);

    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:https://x.com/mock-zip');
    expect(downloader.downloadZip).toHaveBeenCalledTimes(2);
    expect(downloader.downloadZip.mock.calls[1][0].url.startsWith('data:application/zip;base64,')).toBe(true);
    expect(downloader.downloadZip.mock.calls[1][0].metadata.allowFallback).toBe(false);
  });

  it('通道 A 失败且 >16MB 时触发熔断回退逐张下载并发出通知', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: false, error: 'blob rejected' })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    const nineMb = new Uint8Array(9 * 1024 * 1024);
    global.fetch.mockImplementation(async () => makeImageResponse(nineMb));

    const article = makeTweetArticle({ tweetId: '7030', imgIds: ['B1', 'B2'] });
    document.body.appendChild(article);
    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });
    document.body.removeChild(article);

    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    expect(downloader.downloadImage).toHaveBeenCalledTimes(2);
    expect(runtimeMessages.some(m => m.action === 'notify' && m.level === 'warning')).toBe(true);
  });

  it('部分抓取失败（含非 image 响应）仍打包其余图片；仅 1 张成功则单张直下；全失败不生成空包', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: true, downloadId: 3 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });

    // Partial failure: 2 succeed, 1 HTTP 500, 1 text/html non-image
    global.fetch.mockImplementation(async url => {
      if (url.includes('Fail1')) return { ok: false, status: 500, headers: { get: () => 'text/plain' } };
      if (url.includes('Html1')) return makeImageResponse(new Uint8Array([1, 2]), 'text/html');
      return makeImageResponse();
    });

    const partialArticle = makeTweetArticle({ tweetId: '7040', imgIds: ['Ok1', 'Fail1', 'Html1', 'Ok2'] });
    document.body.appendChild(partialArticle);
    await platform.handleAction({ target: partialArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(partialArticle);

    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    expect(downloader.downloadZip.mock.calls[0][0].metadata).toMatchObject({ successCount: 2, missingCount: 2 });

    // Only 1 succeeds -> direct downloadImage, no ZIP
    downloader.downloadZip.mockClear();
    downloader.downloadImage.mockClear();
    global.fetch.mockImplementation(async url => (
      url.includes('OnlyOk') ? makeImageResponse() : { ok: false, status: 404, headers: { get: () => '' } }
    ));

    const singleArticle = makeTweetArticle({ tweetId: '7041', imgIds: ['OnlyOk', 'BadA'] });
    document.body.appendChild(singleArticle);
    await platform.handleAction({ target: singleArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(singleArticle);

    expect(downloader.downloadZip).not.toHaveBeenCalled();
    expect(downloader.downloadImage).toHaveBeenCalledOnce();

    // All fail -> no ZIP, no image download, error notification emitted
    downloader.downloadZip.mockClear();
    downloader.downloadImage.mockClear();
    runtimeMessages.length = 0;
    global.fetch.mockImplementation(async () => ({ ok: false, status: 500, headers: { get: () => '' } }));

    const allFailArticle = makeTweetArticle({ tweetId: '7042', imgIds: ['F1', 'F2'] });
    document.body.appendChild(allFailArticle);
    await platform.handleAction({ target: allFailArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(allFailArticle);

    expect(downloader.downloadZip).not.toHaveBeenCalled();
    expect(downloader.downloadImage).not.toHaveBeenCalled();
    expect(runtimeMessages.some(m => m.action === 'notify' && m.level === 'error')).toBe(true);
  });

  it('混排推文（多图 + 视频）：图片走 ZIP 打包，视频保持 mp4 单独直下', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: true, downloadId: 5 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('over4'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async () => makeImageResponse());

    window.postMessage({
      source: 'mh-inject',
      type: 'mh:video-captured',
      payload: {
        tweetId: '7050',
        videoUrl: 'https://video.twimg.com/ext_tw_video/7050/vid/720x1280/clip.mp4',
        resolution: '720x1280',
        mediaIndex: 0,
        poster: 'https://pbs.twimg.com/ext_tw_video_thumb/7050/img/poster.jpg',
        videos: [
          {
            tweetId: '7050',
            videoUrl: 'https://video.twimg.com/ext_tw_video/7050/vid/720x1280/clip.mp4',
            resolution: '720x1280',
            mediaIndex: 0,
            poster: 'https://pbs.twimg.com/ext_tw_video_thumb/7050/img/poster.jpg'
          }
        ],
        photos: [
          { url: 'https://pbs.twimg.com/media/M1.jpg', mediaIndex: 0 },
          { url: 'https://pbs.twimg.com/media/M2.jpg', mediaIndex: 2 },
          { url: 'https://pbs.twimg.com/media/M3.jpg', mediaIndex: 3 },
          { url: 'https://pbs.twimg.com/media/M4.jpg', mediaIndex: 4 },
          { url: 'https://pbs.twimg.com/media/M5.jpg', mediaIndex: 5 }
        ]
      }
    }, '*');

    await vi.waitFor(() => {
      expect(platform.getPhotosFromCache('7050')).toHaveLength(5);
    });

    const article = makeTweetArticle({
      tweetId: '7050',
      imgIds: [],
      videoPoster: 'https://pbs.twimg.com/ext_tw_video_thumb/7050/img/poster.jpg'
    });
    document.body.appendChild(article);
    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });
    document.body.removeChild(article);

    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    expect(downloader.downloadZip.mock.calls[0][0].metadata.successCount).toBe(5);
    expect(downloader.downloadVideo).toHaveBeenCalledOnce();
    expect(downloader.downloadVideo.mock.calls[0][0].url).toBe('https://video.twimg.com/ext_tw_video/7050/vid/720x1280/clip.mp4');
  });

  it('已检测到通道 A 会话级不可用且累计抓取字节超过 16MB 时提前熔断回退逐张', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: false, error: 'blob unsupported' })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });

    // First tweet marks channel A as unsupported in this session
    global.fetch.mockImplementation(async () => makeImageResponse());
    const probeArticle = makeTweetArticle({ tweetId: '7060', imgIds: ['P1', 'P2'] });
    document.body.appendChild(probeArticle);
    await platform.handleAction({ target: probeArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(probeArticle);

    downloader.downloadZip.mockClear();
    downloader.downloadImage.mockClear();
    runtimeMessages.length = 0;

    // Second tweet exceeds 16MB during fetch -> aborts early & falls back to individual downloads
    const tenMb = new Uint8Array(10 * 1024 * 1024);
    global.fetch.mockImplementation(async () => makeImageResponse(tenMb));
    const bigArticle = makeTweetArticle({ tweetId: '7061', imgIds: ['G1', 'G2', 'G3'] });
    document.body.appendChild(bigArticle);
    await platform.handleAction({ target: bigArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(bigArticle);

    expect(downloader.downloadZip).not.toHaveBeenCalled();
    expect(downloader.downloadImage).toHaveBeenCalledTimes(3);
    expect(runtimeMessages.some(m => m.action === 'notify' && m.level === 'warning')).toBe(true);
  });

  it('mergeTweetImages 会把 http: 图片 URL 升级为 https:', () => {
    const merged = mergeTweetImages([{ url: 'http://pbs.twimg.com/media/Insecure.jpg', mediaIndex: 0 }], []);
    expect(merged[0].url).toBe('https://pbs.twimg.com/media/Insecure.jpg?name=orig');
  });

  it('通道 A 遇 USER_CANCELED 不降级通道 B 且不污染 blobChannelUnsupported', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: false, error: 'USER_CANCELED' })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async () => makeImageResponse());

    const firstArticle = makeTweetArticle({ tweetId: '7070', imgIds: ['U1', 'U2'] });
    document.body.appendChild(firstArticle);
    await platform.handleAction({ target: firstArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(firstArticle);

    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:https://x.com/mock-zip');
    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    expect(downloader.downloadZip.mock.calls[0][0].url).toBe('blob:https://x.com/mock-zip');

    // Second tweet >16MB must still attempt Channel A because blobChannelUnsupported stayed false
    downloader.downloadZip.mockClear();
    downloader.downloadImage.mockClear();
    const tenMb = new Uint8Array(10 * 1024 * 1024);
    global.fetch.mockImplementation(async () => makeImageResponse(tenMb));
    const secondArticle = makeTweetArticle({ tweetId: '7071', imgIds: ['U3', 'U4'] });
    document.body.appendChild(secondArticle);
    await platform.handleAction({ target: secondArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(secondArticle);

    expect(downloader.downloadZip).toHaveBeenCalledOnce();
    expect(downloader.downloadZip.mock.calls[0][0].url).toBe('blob:https://x.com/mock-zip');
    expect(downloader.downloadImage).not.toHaveBeenCalled();
  });

  it('并发重入同一 tweetId 时忽略重复 ZIP 打包，完成后释放锁', async () => {
    let releaseFirst;
    const gate = new Promise(resolve => { releaseFirst = resolve; });
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: true, downloadId: 9 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async () => {
      await gate;
      return makeImageResponse();
    });

    const article = makeTweetArticle({ tweetId: '7080', imgIds: ['L1', 'L2'] });
    document.body.appendChild(article);
    const target = article.querySelector('[data-testid="like"]');

    const first = platform.handleAction({ target });
    const second = platform.handleAction({ target });
    releaseFirst();
    await Promise.all([first, second]);

    expect(downloader.downloadZip).toHaveBeenCalledTimes(1);

    // Lock released after completion: triggering again runs a new ZIP
    await platform.handleAction({ target });
    document.body.removeChild(article);
    expect(downloader.downloadZip).toHaveBeenCalledTimes(2);
  });

  it('仅剩 1 张成功图片且二次直下也失败时发错误通知而非单张成功 warning', async () => {
    const downloader = {
      downloadImage: vi.fn().mockRejectedValue(new Error('network down')),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: true, downloadId: 10 })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });
    global.fetch.mockImplementation(async url => (
      url.includes('OnlyOk') ? makeImageResponse() : { ok: false, status: 404, headers: { get: () => '' } }
    ));

    const article = makeTweetArticle({ tweetId: '7090', imgIds: ['OnlyOk', 'Bad1'] });
    document.body.appendChild(article);
    await platform.handleAction({ target: article.querySelector('[data-testid="like"]') });
    document.body.removeChild(article);

    expect(downloader.downloadZip).not.toHaveBeenCalled();
    expect(downloader.downloadImage).toHaveBeenCalledOnce();
    const notifies = runtimeMessages.filter(m => m.action === 'notify');
    expect(notifies.some(m => m.level === 'error')).toBe(true);
    expect(notifies.some(m => m.level === 'warning')).toBe(false);
  });

  it('提前熔断触发 AbortController.abort() 中止在途并发 fetch', async () => {
    const downloader = {
      downloadImage: vi.fn().mockResolvedValue({ success: true }),
      downloadVideo: vi.fn().mockResolvedValue({ success: true }),
      downloadZip: vi.fn().mockResolvedValue({ success: false, error: 'blob unsupported' })
    };
    const configManager = {
      getTwitterZipMode: vi.fn().mockResolvedValue('multi'),
      getFilenameFormats: vi.fn().mockResolvedValue({ twitterFilenameFormat: ['account', 'tweetId'] })
    };
    const platform = new TwitterPlatform({ downloader, retryManager: null, configManager });

    // Mark Channel A unsupported in this session
    global.fetch.mockImplementation(async () => makeImageResponse());
    const probeArticle = makeTweetArticle({ tweetId: '7100', imgIds: ['P1', 'P2'] });
    document.body.appendChild(probeArticle);
    await platform.handleAction({ target: probeArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(probeArticle);

    const signals = [];
    const tenMb = new Uint8Array(10 * 1024 * 1024);
    global.fetch.mockImplementation(async (url, init) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      if (url.includes('Slow3')) {
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return makeImageResponse(tenMb);
    });

    const bigArticle = makeTweetArticle({ tweetId: '7101', imgIds: ['Fast1', 'Fast2', 'Slow3'] });
    document.body.appendChild(bigArticle);
    await platform.handleAction({ target: bigArticle.querySelector('[data-testid="like"]') });
    document.body.removeChild(bigArticle);

    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals.every(s => s.aborted)).toBe(true);
    expect(downloader.downloadImage).toHaveBeenCalledTimes(3);
  });
});
