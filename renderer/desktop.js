'use strict'

// The desktop bridge hosts operating-system work in Rust. The canvas uses the
// same DOM and WebGL rendering rules regardless of the desktop runtime.
window.api = (() => {
  const { invoke, convertFileSrc } = window.__TAURI__.core
  const { listen } = window.__TAURI__.event
  const ready = []
  const call = async (action, args = {}) => {
    try { return await invoke('desktop', { action, args }) }
    catch (error) { throw new Error(typeof error === 'string' ? error : error.message) }
  }
  const on = (event, callback) => {
    ready.push(listen('refboard:' + event, ({ payload }) => callback(payload)))
  }
  const grants = new Map()
  function permitMedia(file) {
    if (!grants.has(file)) {
      const request = call('permitMedia', { file }).catch(error => {
        grants.delete(file)
        throw error
      })
      grants.set(file, request)
    }
    return grants.get(file)
  }
  const commands = {
    getPrefs: () => call('getPrefs'),
    setPrefs: patch => call('setPrefs', { patch }),
    setFrameless: value => call('setFrameless', { value }),
    setFullscreen: value => call('setFullscreen', { value }),
    onFullscreen: () => {},
    onNativeDrop: callback => on('drop', callback),
    onNativeDrag: callback => on('drag-active', callback),
    getPathForFile: () => '',
    platform: 'win32',
    mediaUrl: file => convertFileSrc(file),
    permitMedia,
    minimize: () => call('minimize'),
    toggleMaximize: () => call('toggleMaximize'),
    close: () => call('close'),
    startTitleDrag: () => call('startTitleDrag').catch(console.error),
    beginWindowDrag: () => call('beginWindowDrag'),
    moveWindow: () => call('moveWindow').catch(console.error),
    endWindowDrag: () => call('endWindowDrag').catch(console.error),
    capture: () => call('capture'),
    captureColorFrame: () => call('captureColorFrame'),
    openFiles: () => call('openFiles'),
    panoramaInfo: file => call('panoramaInfo', { file }),
    panoramaSources: file => call('panoramaSources', { file }),
    saveCapture: (dataUrl, label) => call('saveCapture', { dataUrl, label }),
    saveProject: (data, file, saveAs = false) => call('saveProject', { data, file, saveAs }),
    openProject: file => call('openProject', { file }),
    newProject: () => call('newProject'),
    onOpenProject: callback => {
      on('open', callback)
      on('close-request', () => call('finishClose', { dirty: hasUnsavedChanges() }).catch(console.error))
      Promise.all(ready).then(() => call('ready')).then(file => {
        if (file) callback(file)
      }).catch(console.error)
    },
    confirmDiscard: () => call('confirmDiscard'),
    filesExist: paths => call('filesExist', { paths }),
    ocr: dataUrl => call('ocr', { dataUrl }),
    copyText: text => call('copyText', { text }),
    pasteImage: () => call('pasteImage'),
    async saveWebImage(payload) {
      const request = payload.bytes ? { base64: payload.bytes.toBase64() } : payload
      return call('saveWebImage', { payload: request })
    },
    discardWebImage: file => call('discardWebImage', { file }),
    importPur: file => call('importPur', { file }),
    cancelPur: () => call('cancelPur'),
    onPurProgress: callback => on('pur-progress', callback),
    async heicBlob(file) {
      const png = await invoke('decode_heic', { file })
      return new Blob([png], { type: 'image/png' })
    },
    onRestore: () => {},
  }
  return Object.freeze(commands)
})()
