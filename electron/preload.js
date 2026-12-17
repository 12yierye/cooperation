'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('handoff', {
  getState: () => invoke('handoff:get-state'),
  getLogs: (since) => invoke('handoff:get-logs', since),
  appInfo: () => invoke('handoff:app-info'),
  pickFolder: (options) => invoke('handoff:pick-folder', options || {}),

  createShare: (payload) => invoke('handoff:create-share', payload),
  updateShare: (shareId, payload) => invoke('handoff:update-share', shareId, payload),
  deleteShare: (shareId) => invoke('handoff:delete-share', shareId),
  rotateShare: (shareId) => invoke('handoff:rotate-share', shareId),
  openShare: (shareId) => invoke('handoff:open-share', shareId),

  createLink: (payload) => invoke('handoff:create-link', payload),
  updateLink: (linkId, payload) => invoke('handoff:update-link', linkId, payload),
  toggleLink: (linkId, enabled) => invoke('handoff:toggle-link', linkId, enabled),
  deleteLink: (linkId) => invoke('handoff:delete-link', linkId),
  syncLink: (linkId) => invoke('handoff:sync-link', linkId),
  testLink: (linkId) => invoke('handoff:test-link', linkId),
  mkdirRemote: (linkId, rel) => invoke('handoff:mkdir-remote', linkId, rel),

  updateSettings: (payload) => invoke('handoff:update-settings', payload),
  openDataDir: () => invoke('handoff:open-data-dir'),

  copyText: (text) => invoke('handoff:copy-text', text),
});
