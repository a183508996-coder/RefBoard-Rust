const { spawn, execFileSync } = require('node:child_process')
const { mkdtemp, writeFile, rm, stat } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')

const [electronPath, rustPath, reportPath] = process.argv.slice(2)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const port = 49362
const mib = value => Math.round(value / 1048576 * 10) / 10

async function attach() {
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = pages.find(page => page.type === 'page' &&
        (page.url.endsWith('index.html') || page.url.includes('tauri.localhost')))
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, { once: true })
          socket.addEventListener('error', reject, { once: true })
        })
        let id = 0
        const requests = new Map()
        socket.addEventListener('message', event => {
          const message = JSON.parse(event.data)
          if (requests.has(message.id)) {
            requests.get(message.id)(message)
            requests.delete(message.id)
          }
        })
        return {
          socket,
          evaluate: expression => new Promise((resolve, reject) => {
            const request = ++id
            const timer = setTimeout(() => reject(new Error('Evaluate timed out')), 25_000)
            requests.set(request, message => {
              clearTimeout(timer)
              if (message.error || message.result.exceptionDetails) reject(new Error(JSON.stringify(message)))
              else resolve(message.result.result.value)
            })
            socket.send(JSON.stringify({ id: request, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
          }),
        }
      }
    } catch {}
    await delay(80)
  }
  throw new Error('Renderer did not start')
}

function memory(pid) {
  const script = `
    $all = Get-CimInstance Win32_Process
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add(${pid})
    do {
      $more = $false
      foreach ($process in $all) {
        if ($ids.Contains([int]$process.ParentProcessId) -and $ids.Add([int]$process.ProcessId)) { $more = $true }
      }
    } while ($more)
    $processes = @(Get-Process -Id @($ids) -ErrorAction SilentlyContinue)
    @{
      private = ($processes | Measure-Object PrivateMemorySize64 -Sum).Sum
      working = ($processes | Measure-Object WorkingSet64 -Sum).Sum
      count = $processes.Count
    } | ConvertTo-Json -Compress`
  const data = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }).toString())
  return { privateMiB: mib(data.private), workingSetMiB: mib(data.working), processes: data.count }
}

async function scenario(executable, runtime, run, directory, boardPath) {
  const profile = path.join(directory, runtime + '-' + run)
  const env = {
    ...process.env,
    REFBOARD_PROFILE: profile,
    REFBOARD_PROFILE_HIDDEN: '1',
    REFBOARD_TEST_USER_DATA: profile,
    REFBOARD_RENDER_OFFSCREEN: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --disable-background-timer-throttling --disable-renderer-backgrounding`,
  }
  const args = runtime === 'electron' ? [`--remote-debugging-port=${port}`, '--exit-after', '45000'] : []
  const start = performance.now()
  const child = spawn(executable, args, { env, windowsHide: true, stdio: 'ignore' })
  const end = new Promise(resolve => child.once('exit', resolve))
  let connection
  try {
    connection = await attach()
    const ev = connection.evaluate
    for (let retry = 0; retry < 150; retry++) {
      if (await ev("typeof loadBoard==='function'&&typeof RefSettings==='object'")) break
      await delay(30)
    }
    const startupMs = Math.round(performance.now() - start)
    await delay(1600)
    const idle = memory(child.pid)
    const loadMs = await ev(`(async()=>{
      const start=performance.now();
      const result=await api.openProject(${JSON.stringify(boardPath)});
      await loadBoard(result.data);
      await Promise.all(state.items.map(i=>i.ready));
      if(state.items.filter(i=>i.media?.naturalWidth===1024).length!==48)throw Error('Incomplete media load');
      return Math.round(performance.now()-start);
    })()`)
    await delay(2000)
    const loaded = memory(child.pid)
    const result = { runtime, run, exeMiB: mib((await stat(executable)).size), startupMs, loadMs, idle, loaded }
    console.log(JSON.stringify(result))
    await ev('loadBoard({version:4,items:[]})')
    await ev('api.close(); true').catch(() => {})
    return result
  } finally {
    connection?.socket.close()
    if (await Promise.race([end.then(() => false), delay(1000).then(() => true)])) {
      child.kill()
      await end
    }
  }
}

async function main() {
  if (!electronPath || !rustPath || !reportPath) throw new Error('Usage: node tests/benchmark.cjs old.exe new.exe report.json')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'refboard-benchmark-'))
  try {
    // 48 distinct uncompressed 1024×768 bitmaps, with the same project and
    // image data used for each runtime. The high byte is unused for BI_RGB.
    const items = []
    for (let i = 0; i < 48; i++) {
      const pixels = Buffer.alloc(54 + 1024 * 768 * 4, 24 + i)
      pixels.fill(0, 0, 54)
      pixels.write('BM')
      pixels.writeUInt32LE(pixels.length, 2)
      pixels.writeUInt32LE(54, 10)
      pixels.writeUInt32LE(40, 14)
      pixels.writeInt32LE(1024, 18)
      pixels.writeInt32LE(768, 22)
      pixels.writeUInt16LE(1, 26)
      pixels.writeUInt16LE(32, 28)
      const file = path.join(directory, `image-${i}.bmp`)
      await writeFile(file, pixels)
      items.push({ id: i + 1, type: 'image', path: file, x: (i % 8) * 150, y: Math.floor(i / 8) * 105, w: 140, h: 100, z: i + 1 })
    }
    const board = path.join(directory, 'speed.refboard')
    await writeFile(board, JSON.stringify({ version: 4, items, camera: { x: 0, y: 0, zoom: 1 } }))
    const results = []
    for (let run = 1; run <= 3; run++) {
      const engines = run % 2 ? [['electron', electronPath], ['rust', rustPath]] : [['rust', rustPath], ['electron', electronPath]]
      for (const [runtime, file] of engines) {
        results.push(await scenario(path.resolve(file), runtime, run, directory, board))
        await delay(300)
      }
    }
    await writeFile(reportPath, JSON.stringify({ workload: '48 distinct 1024×768 BMP images', results }, null, 2))
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
