function getCsrfToken() {
  const cookies = document.cookie.split(';');
  for (const cookie of cookies) {
    const trimmed = cookie.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const name = trimmed.slice(0, eqIndex);
    if (name === 'ct0') {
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
  return Boolean(item && typeof item === 'object' && (typeof item.type === 'string' || item.video_info));
}

function getMediaFromResult(result) {
  if (!result || typeof result !== 'object') return null;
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

    if (parsePath === 'data.tweetResult.result') {
      media = getMediaFromResult(data?.data?.tweetResult?.result);
    } else {
      const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions;
      if (!instructions || !Array.isArray(instructions)) {
        return [];
      }
      const addEntriesInstruction = instructions.find(i => i.type === 'TimelineAddEntries');
      if (!addEntriesInstruction || !Array.isArray(addEntriesInstruction.entries)) {
        return [];
      }
      const exactEntryId = `tweet-${tweetId}`;
      const targetEntry = addEntriesInstruction.entries.find(e => e.entryId === exactEntryId)
        || addEntriesInstruction.entries.find(e => e.entryId && e.entryId.includes(tweetId));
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
      if (!mediaItem || (mediaItem.type !== 'video' && mediaItem.type !== 'animated_gif')) continue;
      const currentIndex = videoIndex;
      videoIndex += 1;

      const variants = mediaItem.video_info?.variants;
      if (!Array.isArray(variants) || variants.length === 0) continue;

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
    console.error('解析视频URL失败:', error);
    return [];
  }
}

async function callTwitterAPI(csrfToken, api, tweetId) {
  const url = new URL(`https://x.com/i/api/graphql/${api.QUERY_ID}/${api.QUERY_NAME}`);
  url.searchParams.append('variables', JSON.stringify(api.variables));
  url.searchParams.append('features', JSON.stringify(api.features));
  if (api.fieldToggles) {
    url.searchParams.append('fieldToggles', JSON.stringify(api.fieldToggles));
  }

  const response = await fetch(url.href, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'x-twitter-active-user': 'yes',
      'x-csrf-token': csrfToken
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

export async function fetchVideosFromTwitterAPI(tweetId) {
  try {
    const csrfToken = getCsrfToken();
    if (!csrfToken) {
      throw new Error('无法获取CSRF token');
    }

    const apis = [
      {
        QUERY_ID: '0hWvDhmW8YQ-S_ib3azIrw',
        QUERY_NAME: 'TweetResultByRestId',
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
        parsePath: 'data.tweetResult.result'
      },
      {
        QUERY_ID: '_8aYOgEDz35BrBcBal1-_w',
        QUERY_NAME: 'TweetDetail',
        variables: {
          focalTweetId: tweetId,
          rankingMode: 'Relevance',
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
        parsePath: 'threaded_conversation_with_injections_v2'
      }
    ];

    for (const api of apis) {
      try {
        const videos = await callTwitterAPI(csrfToken, api, tweetId);
        if (videos.length > 0) {
          return videos;
        }
      } catch (error) {
        console.log(`${api.QUERY_NAME} 失败:`, error.message);
      }
    }

    return [];
  } catch (error) {
    console.error('调用Twitter API失败:', error);
    return [];
  }
}

export async function fetchVideoUrlFromTwitterAPI(tweetId) {
  const videos = await fetchVideosFromTwitterAPI(tweetId);
  return videos[0]?.videoUrl || null;
}
