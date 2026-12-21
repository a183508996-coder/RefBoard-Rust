'use strict'
;(function (root) {
  const definitions = [
    ['global.fullscreen', '通用', '应用全屏 / 退出全屏', 'Ctrl+F'],
    ['board.pin', '画布', '窗口置顶', 'Ctrl+T'],
    ['board.undo', '画布', '撤销上一笔', 'Ctrl+Z'],
    ['board.folder', '画布', '新建文件夹', 'Ctrl+G'],
    ['board.save', '画布', '保存工程', 'Ctrl+S'],
    ['board.new', '画布', '新建画布', 'Ctrl+N'],
    ['board.saveAs', '画布', '另存为', 'Ctrl+Shift+S'],
    ['board.add', '画布', '添加素材', 'Ctrl+O'],
    ['board.open', '画布', '打开工程', 'Ctrl+J'],
    ['board.reset', '画布', '重置视角', 'Ctrl+0'],
    ['board.zoomIn', '画布', '放大画布', 'Ctrl+Plus'],
    ['board.zoomOut', '画布', '缩小画布', 'Ctrl+Minus'],
    ['board.primary', '画布', '全屏看图 / 视频播放暂停 / 配合拖动平移', 'Space'],
    ['board.prevFrame', '画布', '视频上一帧', 'ArrowLeft'],
    ['board.nextFrame', '画布', '视频下一帧', 'ArrowRight'],
    ['board.delete', '画布', '删除选中项', 'Delete', 'Backspace'],
    ['board.fit', '画布', '适应全部素材', 'F'],
    ['board.text', '画布', '文字工具', 'T'],
    ['board.pen', '画布', '画笔工具', 'B'],
    ['board.ocr', '画布', '框选取字', 'O'],
    ['board.select', '画布', '选择工具', 'V'],
    ['board.arrange', '画布', '排布面板', 'G'],
    ['board.pano', '画布', '打开选中的全景图', 'P'],
    ['board.escape', '画布', '取消选择 / 退出工具 / 关闭浮层', 'Escape'],
    ['board.all', '画布', '全选可见素材', 'Ctrl+A'],
    ['board.center', '画布', '居中显示选中的图片或视频', 'H'],
    ['board.colorPicker', '画布', '吸色器（RGB）', 'I'],
    ['board.pasteImage', '画布', '粘贴剪贴板图片', 'Ctrl+V'],
    ['image.close', '全屏看图', '关闭看图', 'Space'],
    ['image.escape', '全屏看图', '关闭看图（退出键）', 'Escape'],
    ['image.prev', '全屏看图', '上一张', 'ArrowLeft'],
    ['image.next', '全屏看图', '下一张', 'ArrowRight'],
    ['image.fit', '全屏看图', '居中并适应窗口', 'H', '0'],
    ['image.actual', '全屏看图', '原始尺寸 1:1', '1'],
    ['image.zoomIn', '全屏看图', '放大', 'Plus'],
    ['image.zoomOut', '全屏看图', '缩小', 'Minus'],
    ['image.colorPicker', '全屏看图', '吸色器（RGB）', 'I'],
    ['pano.close', '全景查看', '关闭全景', 'Escape'],
    ['pano.auto', '全景查看', '全景视频播放暂停 / 全景图片自动旋转', 'Space'],
    ['pano.reset', '全景查看', '居中复位视角', 'H', 'R'],
    ['pano.left', '全景查看', '向左查看', 'ArrowLeft'],
    ['pano.right', '全景查看', '向右查看', 'ArrowRight'],
    ['pano.up', '全景查看', '向上查看', 'ArrowUp'],
    ['pano.down', '全景查看', '向下查看', 'ArrowDown'],
    ['pano.colorPicker', '全景查看', '吸色器（RGB）', 'I']
  ].map(([id, scope, title, key, alias]) => ({ id, scope, title, key, alias }))
  let overrides = {}
  const keyOf = e => e.key === ' ' ? 'Space' : ['+', '='].includes(e.key) ? 'Plus' : e.key === '-' ? 'Minus' : e.key.length === 1 ? e.key.toUpperCase() : e.key
  function chord(e) {
    const key = keyOf(e)
    if (['Control', 'Shift', 'Alt', 'Meta', 'Dead', 'Unidentified'].includes(key) || e.isComposing) return null
    return [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && key !== 'Plus' && 'Shift', key].filter(Boolean).join('+')
  }
  function valid(value) {
    if (typeof value !== 'string') return false
    const parts = value.split('+'), key = parts.pop()
    return parts.every((p, i) => ['Ctrl', 'Alt', 'Shift'].includes(p) && parts.indexOf(p) === i) &&
      /^(?:[A-Z0-9]|F[1-9]|F10|F11|Space|Plus|Minus|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Delete|Backspace|Escape|Home|End|PageUp|PageDown|Insert)$/.test(key)
  }
  function clean(values) {
    const result = {}
    if (values && typeof values === 'object') for (const d of definitions) if (valid(values[d.id])) result[d.id] = values[d.id]
    return result
  }
  const binding = id => overrides[id] || definitions.find(d => d.id === id)?.key
  const keys = (d, values) => [values[d.id] || d.key, ...(!values[d.id] || values[d.id] === d.key ? [d.alias].filter(Boolean) : [])]
  function conflict(id, value, values = overrides) {
    const target = definitions.find(d => d.id === id)
    if (!target || !valid(value)) return '不支持此按键；请使用字母、数字、方向键或组合键'
    for (const d of definitions) {
      if (d.id === id) continue
      if (target.scope !== '通用' && d.scope !== '通用' && d.scope !== target.scope) continue
      if (keys(d, values).includes(value)) return `与「${d.scope} · ${d.title}」冲突`
    }
    if (['Ctrl+W', 'Alt+F4'].includes(value)) return '此组合键保留给系统关闭窗口'
    return null
  }
  function configure(values) { overrides = clean(values) }
  function matches(id, e) {
    const d = definitions.find(d => d.id === id)
    return !!d && keys(d, overrides).includes(chord(e))
  }
  function action(scope, e) { return definitions.find(d => d.scope === scope && matches(d.id, e))?.id || null }
  function display(value) { return String(value || '').split('+').map(p => ({ Space:'空格', Plus:'+', Minus:'−', ArrowLeft:'←', ArrowRight:'→', ArrowUp:'↑', ArrowDown:'↓', Escape:'Esc' }[p] || p)).join(' + ') }
  const api = { definitions, chord, keyOf, valid, clean, configure, matches, action, binding, conflict, display }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else {
    root.Shortcuts = api
    // Capture edits before a viewer or the global fullscreen command consumes them.
    root.addEventListener('keydown', e => {
      if (!e.target?.classList?.contains('shortcut-capture')) return
      if (e.key === 'Tab') return
      e.preventDefault(); e.stopImmediatePropagation()
      if (!e.repeat) root.dispatchEvent(new CustomEvent('shortcut:capture', { detail: { id:e.target.dataset.shortcut, value:chord(e) } }))
    }, true)
  }
})(typeof window === 'undefined' ? globalThis : window)
