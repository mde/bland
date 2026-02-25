import { createServer } from 'http'
import { readFileSync, existsSync } from 'fs'
import { resolve, extname } from 'path'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { emitter, Event } from './events.js'
import { load, reset } from './state.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(__dirname, '..', 'public')

let stateFilePath = null
let crawlFn = null
let crawling = false

const MIME = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
}

// Track connected SSE clients
const clients = new Set()

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

function handleSSE(req, res) {
  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
  })

  // Send a comment to keep the connection alive
  const keepAlive = setInterval(() => res.write(':\n\n'), 15_000)

  clients.add(res)

  req.on('close', () => {
    clearInterval(keepAlive)
    clients.delete(res)
  })
}

function broadcast(event) {
  const data = JSON.stringify(event)
  for (const res of clients) {
    res.write(`data: ${data}\n\n`)
  }
}

function broadcastDone() {
  for (const res of clients) {
    res.write(`event: done\ndata: {}\n\n`)
  }
}

// ---------------------------------------------------------------------------
// Static file serving
// ---------------------------------------------------------------------------

function handleStatic(req, res) {
  let filePath = req.url === '/' ? '/index.html' : req.url
  filePath = join(PUBLIC_DIR, filePath)

  // Prevent path traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403)
    res.end()
    return
  }

  if (!existsSync(filePath)) {
    res.writeHead(404)
    res.end('Not found')
    return
  }

  const ext  = extname(filePath)
  const mime = MIME[ext] ?? 'application/octet-stream'
  const body = readFileSync(filePath)

  res.writeHead(200, { 'Content-Type': mime })
  res.end(body)
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function handleState(req, res) {
  const graph = load(stateFilePath)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(graph))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
}

async function handleCrawl(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end('Method not allowed')
    return
  }

  if (crawling) {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Crawl already in progress' }))
    return
  }

  const body = JSON.parse(await readBody(req))
  const phoneNumber = body.phoneNumber?.trim()
  if (!phoneNumber) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'phoneNumber is required' }))
    return
  }

  crawling = true
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))

  // Run crawl in the background — events stream via SSE
  crawlFn(phoneNumber).finally(() => { crawling = false })
}

async function handleReset(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end('Method not allowed')
    return
  }

  if (crawling) {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Cannot reset while crawl is in progress' }))
    return
  }

  reset(stateFilePath)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
}

function handleRequest(req, res) {
  if (req.url === '/events' && req.headers.accept?.includes('text/event-stream')) {
    return handleSSE(req, res)
  }
  if (req.url === '/state') {
    return handleState(req, res)
  }
  if (req.url === '/crawl') {
    return handleCrawl(req, res)
  }
  if (req.url === '/reset') {
    return handleReset(req, res)
  }
  return handleStatic(req, res)
}

// ---------------------------------------------------------------------------
// Wire up emitter → SSE broadcast
// ---------------------------------------------------------------------------

for (const type of Object.values(Event)) {
  emitter.on(type, (data) => {
    broadcast({ type, ...data })
  })
}
emitter.on(Event.CRAWL_DONE, () => broadcastDone())

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function startServer(port = 3000, { stateFile, onCrawl } = {}) {
  stateFilePath = stateFile
  crawlFn = onCrawl
  const server = createServer(handleRequest)
  server.listen(port, () => {
    console.log(`[server] Listening on http://localhost:${port}`)
  })
  return server
}

export { startServer }
