/**
 * `@spy4x/platform/browser` — helpers that need a browser.
 *
 * Nothing here touches a global at import time: `getCookie` takes its `document`, `makeStorage`
 * takes its storage object, `downloadResponseAsFile` and `downloadCsv` take their `document`,
 * object-URL factory and timer, `copyToClipboard` its clipboard and `document`,
 * `requestGeolocation` its `Geolocation`, `recordMicrophone` its `MediaDevices` and
 * `MediaRecorder`, and `isApplePlatform` its `navigator`, all as parameters, defaulting to the real
 * globals only when the caller passes none. All of them are safe under SSR and testable with fakes.
 *
 * @module
 */

export * from "./browser/build-env.ts"
export * from "./browser/clipboard.ts"
export * from "./browser/cookie.ts"
export * from "./browser/data-cache.ts"
export * from "./browser/download.ts"
export * from "./browser/embed.ts"
export * from "./browser/geolocation.ts"
export * from "./browser/hotkeys.ts"
export * from "./browser/indexeddb.ts"
export * from "./browser/last-sign-in.ts"
export * from "./browser/microphone.ts"
export * from "./browser/offline-shell.ts"
export * from "./browser/passkey.ts"
export * from "./browser/persistent-storage.ts"
export * from "./browser/preload-recovery.ts"
export * from "./browser/push-notifications.ts"
export * from "./browser/runtime-config.ts"
export * from "./browser/signed-in-hint.ts"
export * from "./browser/storage.ts"
