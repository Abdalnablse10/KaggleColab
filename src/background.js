/*
 * Colab Mode for Kaggle — MV3 service worker.
 *
 * Responsibilities are intentionally tiny: seed default settings on install
 * and handle a couple of messages from content scripts and extension pages.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
importScripts('shared/constants.js');

const C = (self.ColabMode && self.ColabMode.constants) || {};

function seedDefaults() {
  if (!C.SETTINGS || !C.SETTING_KEYS) return;
  try {
    chrome.storage.sync.get(C.SETTINGS, function (items) {
      if (chrome.runtime.lastError) return;
      const patch = {};
      let changed = false;
      for (let i = 0; i < C.SETTING_KEYS.length; i++) {
        const key = C.SETTING_KEYS[i];
        if (!items || items[key] === undefined) {
          patch[key] = C.SETTINGS[key];
          changed = true;
        }
      }
      if (changed) {
        chrome.storage.sync.set(patch, function () {
          void chrome.runtime.lastError;
        });
      }
    });
  } catch (err) {
    /* storage unavailable — content scripts fall back to defaults */
  }
}

chrome.runtime.onInstalled.addListener(function (details) {
  if (details && (details.reason === 'install' || details.reason === 'update')) seedDefaults();
});

chrome.runtime.onStartup.addListener(function () {
  seedDefaults();
});

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || typeof message !== 'object') return undefined;

  if (message.type === 'ping') {
    sendResponse({ ok: true, version: C.VERSION || '', name: C.NAME || 'Colab Mode for Kaggle' });
    return false;
  }

  if (message.type === 'open-options') {
    try {
      const result = chrome.runtime.openOptionsPage();
      if (result && typeof result.then === 'function') {
        result.then(function () {
          sendResponse({ ok: true });
        }, function (err) {
          sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
        });
        return true;
      }
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
    return false;
  }

  return undefined;
});
