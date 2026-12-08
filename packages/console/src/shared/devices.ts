import type { DevicePreset } from './types';

/** 管理后台可选的手机屏幕尺寸，字段与 core 的 DeviceProfile 一致 */
export const DEVICE_PRESETS: DevicePreset[] = [
  {
    id: 'iphone-x',
    name: 'iPhone X',
    model: 'iPhone X',
    screenWidth: 375,
    screenHeight: 812,
    pixelRatio: 3,
    statusBarHeight: 44,
    safeAreaBottom: 34,
    system: 'iOS 16.0',
    platform: 'devtools'
  },
  {
    id: 'iphone-se',
    name: 'iPhone SE',
    model: 'iPhone SE',
    screenWidth: 375,
    screenHeight: 667,
    pixelRatio: 2,
    statusBarHeight: 20,
    safeAreaBottom: 0,
    system: 'iOS 16.0',
    platform: 'devtools'
  },
  {
    id: 'iphone-14-pro-max',
    name: 'iPhone 14 Pro Max',
    model: 'iPhone 14 Pro Max',
    screenWidth: 430,
    screenHeight: 932,
    pixelRatio: 3,
    statusBarHeight: 59,
    safeAreaBottom: 34,
    system: 'iOS 17.0',
    platform: 'devtools'
  },
  {
    id: 'android-360',
    name: 'Android 360×800',
    model: 'Android',
    screenWidth: 360,
    screenHeight: 800,
    pixelRatio: 3,
    statusBarHeight: 24,
    safeAreaBottom: 0,
    system: 'Android 14',
    platform: 'android'
  },
  {
    id: 'android-412',
    name: 'Android 412×915',
    model: 'Android',
    screenWidth: 412,
    screenHeight: 915,
    pixelRatio: 2.625,
    statusBarHeight: 28,
    safeAreaBottom: 0,
    system: 'Android 14',
    platform: 'android'
  },
  {
    id: 'ipad',
    name: 'iPad',
    model: 'iPad',
    screenWidth: 768,
    screenHeight: 1024,
    pixelRatio: 2,
    statusBarHeight: 24,
    safeAreaBottom: 0,
    system: 'iPadOS 17.0',
    platform: 'devtools'
  }
];

export const DEFAULT_DEVICE_ID = 'iphone-x';

export function findDevice(id: string | undefined): DevicePreset {
  return DEVICE_PRESETS.find(device => device.id === id) ?? DEVICE_PRESETS[0];
}