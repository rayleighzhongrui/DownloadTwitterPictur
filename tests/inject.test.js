import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const injectSource = fs.readFileSync(path.resolve(process.cwd(), 'inject.js'), 'utf8');

function createInjectSandbox(origin = 'https://x.com') {
  const posted = [];
  const listeners = new Map();

  function makeJsonResponse(payload) {
    return {
      ok: true,
      headers: {
        get: name => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null)
      },
      clone() {
        return {
          json: async () => payload
        };
      }
    };
  }

  let nextFetchPayload = null;

  class FakeXHR {
    constructor() {
      this.status = 200;
      this.responseType = '';
      this.responseText = '';
      this.response = null;
      this._listeners = {};
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    addEventListener(type, fn) {
      this._listeners[type] = this._listeners[type] || [];
      this._listeners[type].push(fn);
    }
    send() {
      if (this._onSend) this._onSend(this);
    }
    triggerLoad() {
      (this._listeners.load || []).forEach(fn => fn.call(this));
    }
  }

  const sandboxWindow = {
    location: { origin },
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fetch: async () => makeJsonResponse(nextFetchPayload)
  };

  const context = vm.createContext({
    window: sandboxWindow,
    XMLHttpRequest: FakeXHR,
    URL,
    console: { log() {}, error() {} }
  });

  vm.runInContext(injectSource, context, { filename: 'inject.js' });

  return {
    posted,
    window: sandboxWindow,
    FakeXHR,
    setFetchPayload(payload) {
      nextFetchPayload = payload;
    },
    dispatchMessage(data, source = sandboxWindow) {
      (listeners.get('message') || []).forEach(fn => fn({ source, data }));
    }
  };
}

describe('inject.js GraphQL 拦截与双 schema 解析', () => {
  it('捕获 2026 x-web media_entities2 多视频与 GIF（resolution 未知时为 null），并兼容 fetch(new URL)', async () => {
    const env = createInjectSandbox('https://x.com');
    env.setFetchPayload({
      data: {
        home: {
          tweet: {
            rest_id: '2026001',
            details: { created_at_ms: 1735000000000, full_text: 'outer' },
            media_entities2: [
              {
                type: 'video',
                media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/img/v1.jpg',
                video_info: {
                  variants: [
                    { content_type: 'video/mp4', bitrate: 500000, url: 'https://video.twimg.com/ext_tw_video/1/vid/480x852/v1.mp4' },
                    { content_type: 'video/mp4', bitrate: 2000000, url: 'https://video.twimg.com/ext_tw_video/1/vid/1080x1920/v1.mp4' }
                  ]
                }
              },
              {
                type: 'animated_gif',
                media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/g2.jpg',
                video_info: {
                  variants: [
                    { content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/g2.mp4' }
                  ]
                }
              }
            ],
            quoted_tweet_results: {
              result: {
                rest_id: '2026002',
                media_entities2: [
                  {
                    type: 'video',
                    media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/2/img/q.jpg',
                    video_info: {
                      variants: [
                        { content_type: 'video/mp4', bitrate: 900000, url: 'https://video.twimg.com/ext_tw_video/2/vid/720x720/q.mp4' }
                      ]
                    }
                  }
                ]
              }
            }
          }
        }
      }
    });

    await env.window.fetch(new URL('https://api.x.com/graphql/abc/HomeTimeline'));
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(env.posted).toHaveLength(2);
    expect(env.posted[0].targetOrigin).toBe('https://x.com');
    expect(env.posted[0].data.type).toBe('mh:video-captured');
    expect(env.posted[0].data.payload.tweetId).toBe('2026001');
    expect(env.posted[0].data.payload.videos).toHaveLength(2);
    expect(env.posted[0].data.payload.videos[0]).toMatchObject({
      tweetId: '2026001',
      videoUrl: 'https://video.twimg.com/ext_tw_video/1/vid/1080x1920/v1.mp4',
      resolution: '1080x1920',
      mediaIndex: 0
    });
    expect(env.posted[0].data.payload.videos[1]).toMatchObject({
      tweetId: '2026001',
      videoUrl: 'https://video.twimg.com/tweet_video/g2.mp4',
      resolution: null,
      mediaIndex: 1
    });

    expect(env.posted[1].data.payload.tweetId).toBe('2026002');
    expect(env.posted[1].data.payload.videoUrl).toBe('https://video.twimg.com/ext_tw_video/2/vid/720x720/q.mp4');
  });

  it('旧版 legacy.extended_entities.media 与 fetch(Request-like) 保持兼容，快照请求校验 event.source', async () => {
    const env = createInjectSandbox('https://twitter.com');
    env.setFetchPayload({
      data: {
        tweetResult: {
          result: {
            legacy: {
              id_str: '999001',
              extended_entities: {
                media: [
                  {
                    type: 'animated_gif',
                    video_info: {
                      variants: [
                        { content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/legacy.mp4' }
                      ]
                    }
                  }
                ]
              }
            }
          }
        }
      }
    });

    await env.window.fetch({ url: 'https://x.com/i/api/graphql/qid/TweetResultByRestId' });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(env.posted).toHaveLength(1);
    expect(env.posted[0].targetOrigin).toBe('https://twitter.com');
    expect(env.posted[0].data.payload.resolution).toBeNull();

    // 非同源窗口请求被忽略
    env.dispatchMessage({ source: 'mh-content', type: 'mh:request-videos' }, {});
    expect(env.posted).toHaveLength(1);

    // 同源窗口请求返回完整快照
    env.dispatchMessage({ source: 'mh-content', type: 'mh:request-videos' }, env.window);
    expect(env.posted).toHaveLength(2);
    expect(env.posted[1].targetOrigin).toBe('https://twitter.com');
    expect(env.posted[1].data.type).toBe('mh:video-snapshot');
    expect(env.posted[1].data.payload).toHaveLength(1);
    expect(env.posted[1].data.payload[0].videoUrl).toBe('https://video.twimg.com/tweet_video/legacy.mp4');
  });

  it('XHR responseType=json 且 open(URL) 时正确拦截 GraphQL 响应', () => {
    const env = createInjectSandbox('https://x.com');
    const xhr = new env.FakeXHR();
    xhr.responseType = 'json';
    xhr.response = {
      data: {
        tweetResult: {
          result: {
            rest_id: '777001',
            media_entities2: [
              {
                type: 'video',
                video_info: {
                  variants: [{ content_type: 'video/mp4', bitrate: 1000, url: 'https://video.twimg.com/ext_tw_video/7/vid/640x360/x.mp4' }]
                }
              }
            ]
          }
        }
      }
    };
    xhr.open('GET', new URL('https://x.com/i/api/graphql/qid/TweetResultByRestId'));
    xhr.send();
    xhr.triggerLoad();

    expect(env.posted).toHaveLength(1);
    expect(env.posted[0].data.payload.tweetId).toBe('777001');
    expect(env.posted[0].data.payload.resolution).toBe('640x360');
  });

  it('完整提取 media_entities2 的 10 张照片（保留 mediaIndex 与 original_info 尺寸）并兼容快照回放', async () => {
    const env = createInjectSandbox('https://x.com');
    const tenPhotos = Array.from({ length: 10 }, (_, i) => ({
      type: 'photo',
      media_url_https: `https://pbs.twimg.com/media/TenImg${i}.jpg`,
      original_info: { width: 1200 + i, height: 1600 + i }
    }));

    env.setFetchPayload({
      data: {
        tweetResult: {
          result: {
            rest_id: '2137451717960831181',
            media_entities2: tenPhotos
          }
        }
      }
    });

    await env.window.fetch('https://x.com/i/api/graphql/qid/TweetDetail');
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(env.posted).toHaveLength(1);
    expect(env.posted[0].data.type).toBe('mh:video-captured');
    expect(env.posted[0].data.payload.tweetId).toBe('2137451717960831181');
    expect(env.posted[0].data.payload.videos).toEqual([]);
    expect(env.posted[0].data.payload.photos).toHaveLength(10);
    expect(env.posted[0].data.payload.photos[0]).toMatchObject({
      type: 'photo',
      mediaIndex: 0,
      url: 'https://pbs.twimg.com/media/TenImg0.jpg',
      width: 1200,
      height: 1600
    });
    expect(env.posted[0].data.payload.photos[9]).toMatchObject({
      type: 'photo',
      mediaIndex: 9,
      url: 'https://pbs.twimg.com/media/TenImg9.jpg',
      width: 1209,
      height: 1609
    });

    env.dispatchMessage({ source: 'mh-content', type: 'mh:request-videos' }, env.window);
    expect(env.posted).toHaveLength(2);
    expect(env.posted[1].data.type).toBe('mh:video-snapshot');
    expect(env.posted[1].data.payload).toHaveLength(1);
    expect(env.posted[1].data.payload[0].photos).toHaveLength(10);
  });

  it('旧版 legacy.extended_entities.media 图+视频混排保留照片原始 mediaIndex 且视频索引独立递增', async () => {
    const env = createInjectSandbox('https://twitter.com');
    env.setFetchPayload({
      data: {
        tweetResult: {
          result: {
            rest_id: '888001',
            legacy: {
              id_str: '888001',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: 'https://pbs.twimg.com/media/MixA.jpg',
                    original_info: { width: 1000, height: 1000 }
                  },
                  {
                    type: 'video',
                    media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/8/img/p.jpg',
                    video_info: {
                      variants: [
                        { content_type: 'video/mp4', bitrate: 800000, url: 'https://video.twimg.com/ext_tw_video/8/vid/720x1280/m.mp4' }
                      ]
                    }
                  },
                  {
                    type: 'photo',
                    media_url_https: 'https://pbs.twimg.com/media/MixC.png',
                    original_info: { width: 1400, height: 900 }
                  }
                ]
              }
            }
          }
        }
      }
    });

    await env.window.fetch('https://twitter.com/i/api/graphql/qid/TweetDetail');
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(env.posted).toHaveLength(1);
    const payload = env.posted[0].data.payload;
    expect(payload.videoUrl).toBe('https://video.twimg.com/ext_tw_video/8/vid/720x1280/m.mp4');
    expect(payload.videos).toHaveLength(1);
    expect(payload.videos[0].mediaIndex).toBe(0);
    expect(payload.photos).toHaveLength(2);
    expect(payload.photos.map(p => ({ url: p.url, mediaIndex: p.mediaIndex, w: p.width, h: p.height }))).toEqual([
      { url: 'https://pbs.twimg.com/media/MixA.jpg', mediaIndex: 0, w: 1000, h: 1000 },
      { url: 'https://pbs.twimg.com/media/MixC.png', mediaIndex: 2, w: 1400, h: 900 }
    ]);

    env.dispatchMessage({ source: 'mh-content', type: 'mh:request-videos' }, env.window);
    expect(env.posted[1].data.payload).toHaveLength(1);
    expect(env.posted[1].data.payload[0].videoUrl).toBe('https://video.twimg.com/ext_tw_video/8/vid/720x1280/m.mp4');
    expect(env.posted[1].data.payload[0].photos).toHaveLength(2);
  });

  it('引用推文的 media_entities2 photo 与主推文照片严格按各自 rest_id 隔离', async () => {
    const env = createInjectSandbox('https://x.com');
    env.setFetchPayload({
      data: {
        home: {
          tweet: {
            rest_id: '3001001',
            media_entities2: [
              {
                type: 'photo',
                media_url_https: 'https://pbs.twimg.com/media/OuterPhoto1.jpg',
                original_info: { width: 1000, height: 1200 }
              },
              {
                type: 'photo',
                media_url_https: 'https://pbs.twimg.com/media/OuterPhoto2.jpg',
                original_info: { width: 1000, height: 1200 }
              }
            ],
            quoted_tweet_results: {
              result: {
                rest_id: '3001002',
                media_entities2: [
                  {
                    type: 'photo',
                    media_url_https: 'https://pbs.twimg.com/media/QuotedPhoto1.jpg',
                    original_info: { width: 800, height: 600 }
                  }
                ]
              }
            }
          }
        }
      }
    });

    await env.window.fetch('https://x.com/i/api/graphql/qid/HomeTimeline');
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(env.posted).toHaveLength(2);
    const outer = env.posted.find(m => m.data.payload.tweetId === '3001001').data.payload;
    const quoted = env.posted.find(m => m.data.payload.tweetId === '3001002').data.payload;

    expect(outer.photos.map(p => p.url)).toEqual([
      'https://pbs.twimg.com/media/OuterPhoto1.jpg',
      'https://pbs.twimg.com/media/OuterPhoto2.jpg'
    ]);
    expect(quoted.photos.map(p => p.url)).toEqual([
      'https://pbs.twimg.com/media/QuotedPhoto1.jpg'
    ]);
  });
});
