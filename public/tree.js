// ---------------------------------------------------------------------------
// SSE connection
// ---------------------------------------------------------------------------

const logEl     = document.getElementById('log-entries')
const statsEl   = document.getElementById('stats')
const statusEl  = document.getElementById('status-dot')
const tooltip   = document.getElementById('tooltip')
const phoneIn   = document.getElementById('phone-input')
const crawlBtn  = document.getElementById('crawl-btn')
const resetBtn  = document.getElementById('reset-btn')

const EVENT_SOURCE_URL = '/events'

// In-memory graph built from events — mirrors the server's graph
const graph = {
  rootNodeId: null,
  nodes: {},  // id → { promptText, options, status, leafType, children: Set<edgeKey> }
  edges: {},  // edgeKey → { fromId, toId, input, label, status }
}

let treeData = null
let source = null

function connect() {
  source = new EventSource(EVENT_SOURCE_URL)
  statusEl.classList.add('live')

  source.onmessage = (e) => {
    const event = JSON.parse(e.data)
    handleEvent(event)
  }

  source.onerror = () => {
    statusEl.classList.remove('live')
    // SSE auto-reconnects
  }

  source.addEventListener('done', () => {
    statusEl.classList.remove('live')
    statusEl.classList.add('done')
    log('crawl', 'Crawl complete')
    enableControls()
  })
}

// ---------------------------------------------------------------------------
// Event handling — build graph incrementally
// ---------------------------------------------------------------------------

function handleEvent(evt) {
  switch (evt.type) {
    case 'crawl:start':
      log('crawl', `${evt.resumed ? 'Resumed' : 'Started'} crawling ${evt.phoneNumber}`)
      break

    case 'call:dispatch':
      log('call', `Dispatching  path=${pathStr(evt.navigationPath)}${evt.label ? ` (${evt.label})` : ''}`)
      break

    case 'call:poll':
      log('poll', `Waiting  call=${short(evt.callId)}`)
      break

    case 'call:complete': {
      const dur = evt.callLength != null ? `${evt.callLength}s` : '?'
      const cost = evt.price != null ? `$${evt.price.toFixed(4)}` : '?'
      log('done', `Completed  call=${short(evt.callId)}  ${dur}  ${cost}`, evt.transcript)
      break
    }

    case 'node:added':
      addGraphNode(evt.nodeId, evt.promptText, evt.options, 'explored')
      log('node', `Menu found  path=${pathStr(evt.path)}  options={${fmtOpts(evt.options)}}  via=${evt.extractionSource}`)
      rebuildTree()
      break

    case 'node:leaf':
      updateGraphNode(evt.nodeId, { status: 'leaf', leafType: evt.leafType })
      log('leaf', `${evt.leafType}  path=${pathStr(evt.path)}  via=${evt.extractionSource}`)
      rebuildTree()
      break

    case 'node:dedup':
      log('dedup', `Cycle found  path=${pathStr(evt.navigationPath)} → existing node`)
      // Edge linking handled by edge:explored
      break

    case 'edge:explored':
      updateGraphEdge(evt.edgeId, evt.toNodeId)
      rebuildTree()
      break

    case 'edge:failed':
      if (graph.edges[evt.edgeId]) graph.edges[evt.edgeId].status = 'failed'
      log('fail', `Edge failed  ${evt.edgeId}`)
      rebuildTree()
      break

    case 'nav:failed':
      log('nav', `Navigation failed  path=${pathStr(evt.navigationPath)}`)
      break

    case 'extraction:fallback':
      log('extract', `Fallback analysis  call=${short(evt.callId)}`)
      break

    case 'budget:limit':
      log('budget', `Daily limit hit  ${evt.callsUsed} calls used`)
      break

    case 'stats':
      statsEl.textContent =
        `nodes: ${evt.nodes.explored} menus, ${evt.nodes.leaves} leaves, ${evt.nodes.failed} failed` +
        `  |  edges: ${evt.edges.explored}/${evt.edges.total}` +
        `  |  calls: ${evt.calls}  cost: $${evt.totalCost}`
      break

    case 'crawl:done':
      statusEl.classList.remove('live')
      statusEl.classList.add('done')
      log('crawl', 'Crawl complete')
      break

    case 'crawl:error':
      log('error', `${evt.edgeId}  path=${pathStr(evt.navigationPath)}  ${evt.error}`)
      break
  }
}

// ---------------------------------------------------------------------------
// In-memory graph mutations
// ---------------------------------------------------------------------------

function addGraphNode(id, promptText, options, status) {
  if (!graph.nodes[id]) {
    graph.nodes[id] = { promptText, options: options ?? {}, status, leafType: null, children: new Set() }
  } else {
    graph.nodes[id].promptText = promptText
    graph.nodes[id].options = options ?? graph.nodes[id].options
    graph.nodes[id].status = status
  }

  if (!graph.rootNodeId) graph.rootNodeId = id

  // Create child edges for each option
  for (const [input, label] of Object.entries(options ?? {})) {
    const edgeKey = `${id}::${input}`
    if (!graph.edges[edgeKey]) {
      graph.edges[edgeKey] = { fromId: id, toId: null, input, label, status: 'unexplored' }
      graph.nodes[id].children.add(edgeKey)
    }
  }
}

function updateGraphNode(id, updates) {
  if (!graph.nodes[id]) {
    graph.nodes[id] = { promptText: null, options: {}, status: 'explored', leafType: null, children: new Set() }
  }
  Object.assign(graph.nodes[id], updates)
}

function updateGraphEdge(edgeId, toNodeId) {
  if (graph.edges[edgeId]) {
    graph.edges[edgeId].toId = toNodeId
    graph.edges[edgeId].status = 'explored'
  }
}

// ---------------------------------------------------------------------------
// Graph → tree conversion (mirrors exportTree on server)
// ---------------------------------------------------------------------------

function buildTreeData() {
  if (!graph.rootNodeId || !graph.nodes[graph.rootNodeId]) return null

  const visited = new Set()

  function walk(nodeId, edge) {
    const node = graph.nodes[nodeId]
    const base = {
      id:    nodeId,
      input: edge?.input ?? null,
      label: edge?.label ?? null,
    }

    if (visited.has(nodeId)) {
      return { ...base, ref: nodeId, nodeClass: 'ref', children: [] }
    }
    visited.add(nodeId)

    const outEdges = [...(node.children ?? [])]
      .map(ek => graph.edges[ek])
      .filter(Boolean)
      .sort((a, b) => a.input.localeCompare(b.input, undefined, { numeric: true }))

    const children = outEdges.map(e => {
      if (e.status === 'unexplored' || !e.toId) {
        return {
          id:        e.fromId + '::' + e.input + '::pending',
          input:     e.input,
          label:     e.label,
          nodeClass: 'unexplored',
          children:  [],
        }
      }
      if (e.status === 'failed') {
        return {
          id:        e.fromId + '::' + e.input + '::failed',
          input:     e.input,
          label:     e.label,
          nodeClass: 'failed',
          children:  [],
        }
      }
      return walk(e.toId, e)
    })

    let nodeClass = node.status ?? 'explored'
    if (node.status === 'leaf' && node.leafType) nodeClass = `leaf ${node.leafType}`

    return {
      ...base,
      promptText: node.promptText,
      nodeClass,
      children,
    }
  }

  return walk(graph.rootNodeId, null)
}

// ---------------------------------------------------------------------------
// D3 tree rendering
// ---------------------------------------------------------------------------

const svg  = d3.select('#tree-svg')
const gAll = svg.append('g').attr('id', 'tree-group')
const gLinks = gAll.append('g').attr('class', 'links')
const gNodes = gAll.append('g').attr('class', 'nodes')

// Zoom + pan
const zoom = d3.zoom()
  .scaleExtent([0.1, 4])
  .on('zoom', (e) => gAll.attr('transform', e.transform))
svg.call(zoom)

const nodeRadius = 7
const prevPositions = new Map() // track positions for transitions

function rebuildTree() {
  treeData = buildTreeData()
  if (!treeData) return
  renderTree(treeData)
}

function renderTree(data) {
  const container = document.getElementById('tree-container')
  const width  = container.clientWidth
  const height = container.clientHeight

  const root = d3.hierarchy(data, d => d.children)
  const treeLayout = d3.tree()
    .nodeSize([50, 200])
    .separation((a, b) => a.parent === b.parent ? 1 : 1.5)

  treeLayout(root)

  // --- Links ---
  const linkData = root.links()

  const links = gLinks.selectAll('.link')
    .data(linkData, d => d.target.data.id)

  // Enter
  links.enter()
    .append('path')
    .attr('class', d => {
      const nc = d.target.data.nodeClass ?? ''
      if (nc.includes('unexplored')) return 'link unexplored link-enter'
      if (nc.includes('failed'))     return 'link failed link-enter'
      return 'link explored link-enter'
    })
    .attr('d', d3.linkHorizontal()
      .x(d => d.y)
      .y(d => d.x)
    )

  // Update
  links.transition().duration(300)
    .attr('d', d3.linkHorizontal().x(d => d.y).y(d => d.x))

  // Exit
  links.exit().remove()

  // --- Nodes ---
  const nodeData = root.descendants()

  const nodes = gNodes.selectAll('.node')
    .data(nodeData, d => d.data.id)

  // Enter
  const enter = nodes.enter()
    .append('g')
    .attr('class', d => `node ${d.data.nodeClass ?? ''} node-enter`)
    .attr('transform', d => `translate(${d.y},${d.x})`)
    .on('mouseenter', showTooltip)
    .on('mouseleave', hideTooltip)

  enter.append('circle').attr('r', nodeRadius)

  // Input key label — to the left of the node along the incoming edge
  enter.append('text')
    .attr('class', 'node-label-input')
    .attr('dx', -14)
    .attr('dy', 4)
    .attr('text-anchor', 'end')
    .text(d => d.data.input ?? '')

  // Description label — to the right of the node
  enter.append('text')
    .attr('class', 'node-label-desc')
    .attr('dx', 12)
    .attr('dy', 4)
    .attr('text-anchor', 'start')
    .text(d => truncate(d.data.label ?? (d.data.ref ? 'cycle' : ''), 24))

  // Update existing
  nodes
    .attr('class', d => `node ${d.data.nodeClass ?? ''}`)
    .transition().duration(300)
    .attr('transform', d => `translate(${d.y},${d.x})`)

  // Exit
  nodes.exit().remove()

  // Auto-fit on first render
  if (prevPositions.size === 0) {
    fitTree(root, width, height)
  }

  // Track positions
  prevPositions.clear()
  nodeData.forEach(d => prevPositions.set(d.data.id, { x: d.x, y: d.y }))
}

function fitTree(root, width, height) {
  const nodes = root.descendants()
  const xs = nodes.map(d => d.x)
  const ys = nodes.map(d => d.y)
  const minX = Math.min(...xs), maxX = Math.max(...xs)
  const minY = Math.min(...ys), maxY = Math.max(...ys)

  const treeW = maxY - minY + 200
  const treeH = maxX - minX + 100
  const scale = Math.min(width / treeW, height / treeH, 1.5) * 0.85
  const cx = (minY + maxY) / 2
  const cy = (minX + maxX) / 2

  svg.transition().duration(500).call(
    zoom.transform,
    d3.zoomIdentity
      .translate(width / 2, height / 2)
      .scale(scale)
      .translate(-cx, -cy)
  )
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

function showTooltip(event, d) {
  const data = d.data
  let html = `<div class="tt-header">${data.input ? `${data.input} - ` : ''}${data.label ?? 'Root'}</div>`

  if (data.promptText) {
    const text = data.promptText.length > 200 ? data.promptText.slice(0, 200) + '...' : data.promptText
    html += `<div class="tt-prompt">${esc(text)}</div>`
  }

  if (data.ref) {
    html += `<div class="tt-meta">Cycle — points back to existing node</div>`
  }

  if (data.nodeClass?.includes('leaf')) {
    html += `<div class="tt-meta">Leaf: ${data.nodeClass.replace('leaf ', '')}</div>`
  }

  tooltip.innerHTML = html
  tooltip.style.display = 'block'
  tooltip.style.left = (event.pageX + 12) + 'px'
  tooltip.style.top  = (event.pageY - 12) + 'px'
}

function hideTooltip() {
  tooltip.style.display = 'none'
}

// ---------------------------------------------------------------------------
// Log panel
// ---------------------------------------------------------------------------

function log(tag, message, transcript) {
  const ts = new Date().toISOString().slice(11, 19)
  const entry = document.createElement('div')
  entry.className = 'log-entry'

  let html = `<span class="log-ts">${ts}</span> <span class="log-tag ${tag}">${tag.toUpperCase().padEnd(7)}</span> ${esc(message)}`
  if (transcript) {
    const preview = transcript.length > 300 ? transcript.slice(0, 300) + '...' : transcript
    html += `<span class="log-transcript">${esc(preview)}</span>`
  }

  entry.innerHTML = html
  logEl.appendChild(entry)
  logEl.scrollTop = logEl.scrollHeight
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pathStr(path) {
  if (!path || path.length === 0) return '[root]'
  return '[' + path.join(' \u2192 ') + ']'
}

function fmtOpts(opts) {
  if (!opts) return ''
  return Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(', ')
}

function short(id) {
  if (!id) return '?'
  return id.length > 12 ? id.slice(0, 12) + '...' : id
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '\u2026' : s
}

function esc(s) {
  const el = document.createElement('span')
  el.textContent = s
  return el.innerHTML
}

// ---------------------------------------------------------------------------
// Start crawl from browser
// ---------------------------------------------------------------------------

crawlBtn.addEventListener('click', async () => {
  const phoneNumber = phoneIn.value.trim()
  if (!phoneNumber) return

  crawlBtn.disabled = true
  phoneIn.disabled = true

  try {
    const res = await fetch('/crawl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber }),
    })
    const data = await res.json()
    if (!res.ok) {
      log('error', data.error ?? 'Failed to start crawl')
      crawlBtn.disabled = false
      phoneIn.disabled = false
      return
    }
    log('crawl', `Crawl started for ${phoneNumber}`)
  } catch (err) {
    log('error', `Request failed: ${err.message}`)
    crawlBtn.disabled = false
    phoneIn.disabled = false
  }
})

resetBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/reset', { method: 'POST' })
    const data = await res.json()
    if (!res.ok) {
      log('error', data.error ?? 'Failed to reset')
      return
    }

    // Clear in-memory graph
    graph.rootNodeId = null
    graph.nodes = {}
    graph.edges = {}

    // Clear the tree
    gLinks.selectAll('*').remove()
    gNodes.selectAll('*').remove()
    prevPositions.clear()
    treeData = null

    log('crawl', 'State reset')
  } catch (err) {
    log('error', `Reset failed: ${err.message}`)
  }
})

// Re-enable controls when crawl finishes
function enableControls() {
  crawlBtn.disabled = false
  phoneIn.disabled = false
}

// ---------------------------------------------------------------------------
// Load persisted state on page load
// ---------------------------------------------------------------------------

async function loadInitialState() {
  try {
    const res = await fetch('/state')
    const data = await res.json()
    if (!data || !data.rootNodeId) return

    if (data.phoneNumber) phoneIn.value = data.phoneNumber

    log('crawl', `Loaded saved state: ${Object.keys(data.nodes).length} nodes, ${Object.keys(data.edges).length} edges`)

    // Populate in-memory graph from persisted data
    graph.rootNodeId = data.rootNodeId

    for (const [id, node] of Object.entries(data.nodes)) {
      graph.nodes[id] = {
        promptText: node.promptText,
        options:    {},
        status:     node.status,
        leafType:   node.leafType,
        children:   new Set(),
      }
    }

    // Build edges and link to parent nodes
    for (const [id, edge] of Object.entries(data.edges)) {
      graph.edges[id] = {
        fromId: edge.fromNodeId,
        toId:   edge.toNodeId,
        input:  edge.input,
        label:  edge.label,
        status: edge.status,
      }

      // Reconstruct options on parent node
      if (graph.nodes[edge.fromNodeId]) {
        graph.nodes[edge.fromNodeId].children.add(id)
        graph.nodes[edge.fromNodeId].options[edge.input] = edge.label ?? ''
      }
    }

    rebuildTree()
  } catch (_) {
    // No saved state or server not ready — that's fine
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

log('crawl', 'Loading...')
loadInitialState().then(() => {
  log('crawl', 'Connecting to event stream...')
  connect()
})
