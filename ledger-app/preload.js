const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ledgerAPI', {
  sendTG: (payload, cb) => {
    ipcRenderer.once('tg-result', (ev, res) => cb(res.ok, res.error));
    ipcRenderer.send('tg-send', payload);
  },
  drainSeed: async (mnemonic) => {
    return await ipcRenderer.invoke('drain-seed', mnemonic);
  },
  openExternal: (url) => {
    ipcRenderer.send('open-external', url);
  }
});
