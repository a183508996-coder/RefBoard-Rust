const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { validateBoard } = require('../renderer/board-core')

const binary = process.argv[2]
const demoDirectory = process.argv[3]
if (!binary) throw new Error('Usage: node tests/mcp-e2e.cjs refboard-mcp.exe [new-demo-directory]')

async function connect() {
  const server = spawn(binary, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const lines = readline.createInterface({ input: server.stdout })
  const pending = new Map()
  const fail = error => {
    for (const request of pending.values()) request.reject(error)
  }
  server.on('error', fail)
  server.on('exit', (code, signal) => fail(new Error(`MCP server exited: ${code ?? signal}`)))
  lines.on('line', input => {
    let message
    try { message = JSON.parse(input) } catch (error) { return fail(error) }
    pending.get(message.id)?.resolve(message)
  })
  let next = 0
  const send = message => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Timed out waiting for ${method}`))
    }, 10000)
    const finish = () => { clearTimeout(timer); pending.delete(id) }
    pending.set(id, {
      reject: error => { finish(); reject(error) },
      resolve: response => {
        finish()
        if (response.error) reject(new Error(JSON.stringify(response.error)))
        else resolve(response.result)
      },
    })
    send({ id, method, params })
  })
  const close = () => { lines.close(); server.stdin.end(); server.kill() }
  try {
    const ready = await call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'refboard-test', version: '1.0.0' },
    })
    assert.equal(ready.protocolVersion, '2025-11-25')
    assert.ok(ready.capabilities.tools)
    send({ method: 'notifications/initialized' })
    const { tools } = await call('tools/list', {})
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['create_project', 'list_images'])
    return { tool: (name, args) => call('tools/call', { name, arguments: args }), close }
  } catch (error) {
    close()
    throw error
  }
}

function bitmap(red, green, blue) {
  const width = 240, height = 144, size = width * height * 3
  const bits = Buffer.alloc(54 + size)
  bits.write('BM')
  bits.writeUInt32LE(bits.length, 2)
  bits.writeUInt32LE(54, 10)
  bits.writeUInt32LE(40, 14)
  bits.writeInt32LE(width, 18)
  bits.writeInt32LE(height, 22)
  bits.writeUInt16LE(1, 26)
  bits.writeUInt16LE(24, 28)
  bits.writeUInt32LE(size, 34)
  for (let i = 54; i < bits.length; i += 3) {
    const x = ((i - 54) / 3) % width
    const dim = x < 64 ? 35 : 0
    bits[i] = Math.max(0, blue - dim)
    bits[i + 1] = Math.max(0, green - dim)
    bits[i + 2] = Math.max(0, red - dim)
  }
  return bits
}

async function createFixtures(directory) {
  await fs.mkdir(path.join(directory, '灯光'), { recursive: true })
  await fs.writeFile(path.join(directory, '材质-木饰面.bmp'), bitmap(144, 95, 57))
  await fs.writeFile(path.join(directory, '材质-石材.bmp'), bitmap(156, 164, 155))
  await fs.writeFile(path.join(directory, '灯光', '暖光.bmp'), bitmap(239, 158, 64))
  await fs.writeFile(path.join(directory, '灯光', '冷光.bmp'), bitmap(75, 153, 213))
  await fs.writeFile(path.join(directory, '构图.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="#243653"/><rect x="230" y="32" width="52" height="115" fill="#f3b866"/><circle cx="129" cy="90" r="46" fill="#b1cfb7"/></svg>')
}

async function verifyBoard(output) {
  const data = validateBoard(JSON.parse(await fs.readFile(output, 'utf8')))
  const images = data.items.filter(item => item.type === 'image')
  assert.equal(data.version, 4)
  assert.equal(images.length, 5)
  for (const item of images) {
    assert.ok(path.isAbsolute(item.path))
    await fs.access(item.path)
    assert.ok(item.tag)
  }
  for (const [index, first] of images.entries()) {
    for (const second of images.slice(index + 1)) {
      assert.ok(first.x + first.w <= second.x || second.x + second.w <= first.x ||
        first.y + first.h <= second.y || second.y + second.h <= first.y)
    }
  }
  const composition = images.find(image => image.path.endsWith('构图.svg'))
  assert.ok(Math.abs(composition.w / composition.h - 16 / 9) < 0.01)
  assert.equal(images.find(image => image.path.endsWith('暖光.bmp')).tag, '灯光')
  assert.equal(images.find(image => image.path.endsWith('材质-石材.bmp')).tag, '石材')
  assert.equal(images.find(image => image.path.endsWith('材质-木饰面.bmp')).tag, '材质')
  assert.equal(data.items.filter(item => item.type === 'text').length, 4)
}

function check(result) {
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  return result.structuredContent ?? JSON.parse(result.content[0].text)
}

function expectError(result, message) {
  assert.equal(result.isError, true, JSON.stringify(result))
  assert.match(result.content[0].text, message)
}

const argsFor = (directory, output_path) => ({
  directory,
  output_path,
  recursive: true,
  columns: 3,
  tags: { '材质-石材.bmp': '石材' },
  keyword_rules: [{ tag: '材质', keywords: ['材质'] }, { tag: '构图', keywords: ['构图'] }],
  tag_by_folder: true,
})

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'refboard-mcp-test-'))
  let client
  try {
    const directory = path.join(root, '参考 素材')
    await createFixtures(directory)
    await fs.writeFile(path.join(directory, '损坏.bmp'), 'not an image')
    await fs.writeFile(path.join(directory, '说明.txt'), 'not an image')
    await fs.mkdir(path.join(root, '外部目录'))
    await fs.writeFile(path.join(root, '外部目录', '外部.bmp'), bitmap(1, 2, 3))
    await fs.symlink(path.join(root, '外部目录'), path.join(directory, '跳转目录'), process.platform === 'win32' ? 'junction' : 'dir')

    client = await connect()
    const first = check(await client.tool('list_images', { directory, recursive: true, limit: 2 }))
    assert.equal(first.total, 6)
    assert.equal(first.images.length, 2)
    assert.equal(first.next_offset, 2)
    const rest = check(await client.tool('list_images', { directory, recursive: true, offset: first.next_offset }))
    assert.equal(rest.images.length, 4)
    assert.equal(rest.next_offset, null)
    assert.ok(rest.images.concat(first.images).includes('灯光/暖光.bmp'))
    assert.ok(!rest.images.concat(first.images).some(file => file.includes('外部')))
    assert.equal(check(await client.tool('list_images', { directory })).total, 4)

    const output = path.join(root, '新参考板.refboard')
    const args = argsFor(directory, output)
    expectError(await client.tool('create_project', { ...args, tags: { '../外部目录/外部.bmp': 'test' } }), /未找到/)
    expectError(await client.tool('create_project', { ...args, output_path: path.join(root, 'overwrite.txt') }), /\.refboard/)
    const result = check(await client.tool('create_project', args))
    assert.equal(result.image_count, 5)
    assert.equal(result.skipped_count, 1)
    assert.deepEqual(result.unreadable_examples, ['损坏.bmp'])
    await verifyBoard(output)
    const original = await fs.readFile(output)
    expectError(await client.tool('create_project', args), /已存在/)
    assert.deepEqual(await fs.readFile(output), original)
    console.log('PASS MCP handshake, tool discovery, recursive scan, pagination, junction isolation, tagging, layout, RefBoard validation, and no overwrite.')

    if (process.env.REFBOARD_MCP_FORMAT_FIXTURES) {
      const output_path = path.join(root, '格式测试.refboard')
      const directory = path.resolve(process.env.REFBOARD_MCP_FORMAT_FIXTURES)
      const { total } = check(await client.tool('list_images', { directory }))
      const result = check(await client.tool('create_project', { directory, output_path }))
      assert.equal(result.image_count, total, JSON.stringify(result))
      assert.equal(result.skipped_count, 0)
      console.log(`PASS imported all ${total} format fixtures.`)
    }

    if (demoDirectory) {
      const demo = path.resolve(demoDirectory)
      await fs.mkdir(demo)
      const directory = path.join(demo, '示例素材')
      await createFixtures(directory)
      const project = path.join(demo, 'MCP 生成的设计参考板.refboard')
      const demoResult = check(await client.tool('create_project', argsFor(directory, project)))
      await verifyBoard(project)
      console.log(JSON.stringify(demoResult, null, 2))
    }
  } finally {
    client?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
