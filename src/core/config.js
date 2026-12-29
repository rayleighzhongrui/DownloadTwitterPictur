import { Storage } from '../utils/storage.js';

export const TWITTER_ZIP_MODES = ['off', 'over4', 'multi'];
export const DEFAULT_TWITTER_ZIP_MODE = 'over4';

export function normalizeTwitterZipMode(value) {
  return TWITTER_ZIP_MODES.includes(value) ? value : DEFAULT_TWITTER_ZIP_MODE;
}

const DEFAULTS = {
  twitterSwitchActive: true,
  pixivSwitchActive: true,
  notificationsEnabled: true,
  twitterFilenameFormat: ['account', 'tweetId'],
  pixivFilenameFormat: ['authorName', 'illustId'],
  twitterZipMode: DEFAULT_TWITTER_ZIP_MODE
};

export class ConfigManager {
  async getSwitches() {
    const result = await Storage.getSync(['twitterSwitchActive', 'pixivSwitchActive']);
    return {
      twitterSwitchActive: typeof result.twitterSwitchActive === 'undefined'
        ? DEFAULTS.twitterSwitchActive
        : result.twitterSwitchActive,
      pixivSwitchActive: typeof result.pixivSwitchActive === 'undefined'
        ? DEFAULTS.pixivSwitchActive
        : result.pixivSwitchActive
    };
  }

  async getFilenameFormats() {
    const result = await Storage.getSync(['twitterFilenameFormat', 'pixivFilenameFormat']);
    return {
      twitterFilenameFormat: result.twitterFilenameFormat || DEFAULTS.twitterFilenameFormat,
      pixivFilenameFormat: result.pixivFilenameFormat || DEFAULTS.pixivFilenameFormat
    };
  }

  async getNotificationSetting() {
    const result = await Storage.getSync('notificationsEnabled');
    return typeof result.notificationsEnabled === 'undefined'
      ? DEFAULTS.notificationsEnabled
      : result.notificationsEnabled;
  }

  async getTwitterZipMode() {
    const result = await Storage.getSync('twitterZipMode');
    return normalizeTwitterZipMode(result.twitterZipMode);
  }

  async setSettings(settings) {
    await Storage.setSync(settings);
  }
}
