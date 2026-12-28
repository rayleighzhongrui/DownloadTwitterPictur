import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchVideoUrlFromTwitterAPI, fetchVideosFromTwitterAPI } from '../src/platforms/twitter/twitter-api.js';

describe('fetchVideoUrlFromTwitterAPI', () => {
  beforeEach(() => {
    // 注入 csrf token 供 getCsrfToken() 读取
    Object.defineProperty(document, 'cookie', {
      writable: true,
      configurable: true,
      value: 'ct0=fake_csrf_token; other=foo'
    });
    global.fetch = vi.fn();
  });

  it('TweetResultByRestId 返回最高码率 mp4，且携带 credentials include 并移除 User-Agent', async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          tweetResult: {
            result: {
              legacy: {
                id_str: '1234',
                extended_entities: {
                  media: [{
                    type: 'video',
                    video_info: {
                      variants: [
                        { content_type: 'video/mp4', bitrate: 320000, url: 'https://video.twimg.com/low.mp4' },
                        { content_type: 'video/mp4', bitrate: 2000000, url: 'https://video.twimg.com/high.mp4' },
                        { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/playlist.m3u8' }
                      ]
                    }
                  }]
                }
              }
            }
          }
        }
      })
    });

    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBe('https://video.twimg.com/high.mp4');
    const [, options] = global.fetch.mock.calls[0];
    expect(options.credentials).toBe('include');
    expect(options.headers['User-Agent']).toBeUndefined();
  });

  it('TweetResultByRestId 支持新版 media_entities2 并返回全部视频数组', async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          tweetResult: {
            result: {
              rest_id: '2026',
              media_entities2: [
                {
                  type: 'video',
                  media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/img/a.jpg',
                  video_info: {
                    variants: [
                      { content_type: 'video/mp4', bitrate: 800000, url: 'https://video.twimg.com/ext_tw_video/1/vid/720x1280/a.mp4' },
                      { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/ext_tw_video/1/vid/1080x1920/a.mp4' }
                    ]
                  }
                },
                {
                  type: 'animated_gif',
                  media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/b.jpg',
                  video_info: {
                    variants: [
                      { content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/b.mp4' }
                    ]
                  }
                }
              ]
            }
          }
        }
      })
    });

    const videos = await fetchVideosFromTwitterAPI('2026');
    expect(videos).toHaveLength(2);
    expect(videos[0]).toMatchObject({
      videoUrl: 'https://video.twimg.com/ext_tw_video/1/vid/1080x1920/a.mp4',
      resolution: '1080x1920',
      mediaIndex: 0
    });
    expect(videos[1]).toMatchObject({
      videoUrl: 'https://video.twimg.com/tweet_video/b.mp4',
      resolution: null,
      mediaIndex: 1
    });
  });

  it('TweetResultByRestId 失败时回退到 TweetDetail（支持 media_entities2 与精确 entryId 优先）', async () => {
    global.fetch.mockResolvedValueOnce({
      ok: false,
      status: 404
    }).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          threaded_conversation_with_injections_v2: {
            instructions: [{
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-1234999',
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          media_entities2: [{
                            type: 'animated_gif',
                            video_info: {
                              variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/wrong.mp4' }]
                            }
                          }]
                        }
                      }
                    }
                  }
                },
                {
                  entryId: 'tweet-1234',
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          media_entities2: [{
                            type: 'animated_gif',
                            video_info: {
                              variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/gif.mp4' }]
                            }
                          }]
                        }
                      }
                    }
                  }
                }
              ]
            }]
          }
        }
      })
    });

    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBe('https://video.twimg.com/gif.mp4');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('全部 API 失败时返回 null', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 500 });
    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBeNull();
  });

  it('响应里没有视频时返回 null', async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { tweetResult: { result: { legacy: { id_str: '1234', extended_entities: { media: [] } } } } }
      })
    }).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          threaded_conversation_with_injections_v2: {
            instructions: [{ type: 'TimelineAddEntries', entries: [] }]
          }
        }
      })
    });

    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBeNull();
  });

  it('ct0 含等号时不被截断，非法百分号编码安全返回 null', async () => {
    Object.defineProperty(document, 'cookie', { writable: true, configurable: true, value: 'ct0=abc=def==; other=1' });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { tweetResult: { result: { legacy: { extended_entities: { media: [] } } } } } })
    }).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { threaded_conversation_with_injections_v2: { instructions: [] } } })
    });
    await fetchVideoUrlFromTwitterAPI('1234');
    expect(global.fetch.mock.calls[0][1].headers['x-csrf-token']).toBe('abc=def==');

    global.fetch.mockClear();
    Object.defineProperty(document, 'cookie', { writable: true, configurable: true, value: 'ct0=%E0%A4%A; other=1' });
    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('没 csrf token 时返回 null（不抛错）', async () => {
    Object.defineProperty(document, 'cookie', { writable: true, configurable: true, value: '' });
    const url = await fetchVideoUrlFromTwitterAPI('1234');
    expect(url).toBeNull();
  });
});
