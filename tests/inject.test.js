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
});
