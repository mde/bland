import 'dotenv/config'
import { crawl } from './crawler.js'
import { emitter, Event } from './events.js'
import { startServer } from './server.js'

if (!process.env.BLAND_API_KEY) {
  console.error('BLAND_API_KEY environment variable is required')
  process.exit(1)
}

const phoneNumber = process.argv[2]
const args = process.argv.slice(phoneNumber && !phoneNumber.startsWith('--') ? 3 : 2)

function flag(name, fallback) {
  const i = args.indexOf(`--${name}`)
  if (i === -1 || i + 1 >= args.length) return fallback
  return args[i + 1]
}

const opts = {
  maxCallsPerDay: Number(flag('max-calls', 100)),
  maxDuration:    Number(flag('max-duration', 5)),
  delayBetweenMs: Number(flag('delay', 5000)),
  pollIntervalMs: Number(flag('poll-interval', 3000)),
  stateFile:      flag('state', undefined),
}

const port = Number(flag('port', 3000))

function runCrawl(number) {
  return crawl(number, opts).catch(err => {
    console.error(`\n${ts()} FATAL ${err.message}`)
  })
}

// Start the HTTP server before the crawl so the browser can connect
startServer(port, { stateFile: opts.stateFile, onCrawl: runCrawl })

// ---------------------------------------------------------------------------
// Console logger — attach before crawl starts
// ---------------------------------------------------------------------------

function ts() {
  return new Date().toISOString().slice(11, 19)
}

function pathStr(path) {
  return path.length ? `[${path.join(' → ')}]` : '[root]'
}

emitter.on(Event.CRAWL_START, ({ phoneNumber, resumed, stats }) => {
  console.log(`\n${ts()} CRAWL ${resumed ? 'RESUMED' : 'STARTED'}  ${phoneNumber}`)
  if (resumed) {
    console.log(`${ts()}   Previously: ${stats.nodes.total} nodes, ${stats.edges.explored}/${stats.edges.total} edges explored`)
  }
})

emitter.on(Event.CALL_DISPATCH, ({ edgeId, navigationPath, label }) => {
  const path = navigationPath ?? []
  const desc = label ? ` (${label})` : ''
  console.log(`${ts()} CALL  Dispatching  path=${pathStr(path)}${desc}`)
})

emitter.on(Event.CALL_POLL, ({ callId }) => {
  console.log(`${ts()} POLL  Waiting      call=${callId}`)
})

emitter.on(Event.CALL_COMPLETE, ({ callId, price, callLength, answeredBy, transcript }) => {
  const cost = price != null ? `$${price.toFixed(4)}` : '?'
  const dur  = callLength != null ? `${callLength}s` : '?'
  console.log(`${ts()} DONE  Completed    call=${callId}  duration=${dur}  cost=${cost}  answeredBy=${answeredBy ?? '?'}`)
  if (transcript) {
    const preview = transcript.length > 200 ? transcript.slice(0, 200) + '...' : transcript
    console.log(`${ts()}       Transcript:  ${preview}`)
  }
})

emitter.on(Event.CALL_TIMEOUT, ({ callId }) => {
  console.log(`${ts()} TIMEOUT           call=${callId}`)
})

emitter.on(Event.NODE_ADDED, ({ nodeId, options, path, extractionSource }) => {
  const optStr = Object.entries(options).map(([k, v]) => `${k}=${v}`).join(', ')
  console.log(`${ts()} NODE  Menu found   path=${pathStr(path)}  options={${optStr}}  via=${extractionSource}`)
})

emitter.on(Event.NODE_LEAF, ({ leafType, path, extractionSource }) => {
  console.log(`${ts()} LEAF  ${leafType}  path=${pathStr(path)}  via=${extractionSource}`)
})

emitter.on(Event.NODE_DEDUP, ({ existingNodeId, navigationPath }) => {
  console.log(`${ts()} DEDUP Cycle found  path=${pathStr(navigationPath)} → existing node ${existingNodeId.slice(0, 40)}...`)
})

emitter.on(Event.EDGE_EXPLORED, ({ edgeId, toNodeId }) => {
  console.log(`${ts()} EDGE  Linked       ${edgeId} → ${toNodeId.slice(0, 40)}...`)
})

emitter.on(Event.EDGE_FAILED, ({ edgeId }) => {
  console.log(`${ts()} FAIL  Edge failed  ${edgeId}`)
})

emitter.on(Event.NAV_FAILED, ({ edgeId, navigationPath, callId }) => {
  console.log(`${ts()} NAV!  Nav failed   path=${pathStr(navigationPath)}  call=${callId}`)
})

emitter.on(Event.EXTRACTION_FALLBACK, ({ callId }) => {
  console.log(`${ts()} EXTRACT Fallback   call=${callId} — analysis_schema empty, using /analyze`)
})

emitter.on(Event.BUDGET_LIMIT, ({ callsUsed }) => {
  console.log(`${ts()} BUDGET Limit hit   ${callsUsed} calls used today`)
})

emitter.on(Event.STATS, (s) => {
  console.log(
    `${ts()} STATS` +
    `  nodes=${s.nodes.explored}+${s.nodes.leaves}leaf+${s.nodes.failed}fail` +
    `  edges=${s.edges.explored}/${s.edges.total} (${s.edges.unexplored} remaining)` +
    `  calls=${s.calls}` +
    `  cost=$${s.totalCost}`,
  )
})

emitter.on(Event.CRAWL_DONE, ({ stats }) => {
  console.log(`\n${ts()} CRAWL COMPLETE`)
  console.log(`${ts()}   Nodes: ${stats.nodes.total} (${stats.nodes.explored} menus, ${stats.nodes.leaves} leaves, ${stats.nodes.failed} failed)`)
  console.log(`${ts()}   Edges: ${stats.edges.explored}/${stats.edges.total} explored`)
  console.log(`${ts()}   Calls: ${stats.calls} today, $${stats.totalCost} total`)
})

emitter.on(Event.CRAWL_ERROR, ({ edgeId, navigationPath, error }) => {
  console.error(`${ts()} ERROR ${edgeId}  path=${pathStr(navigationPath)}  ${error}`)
})

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

// If phone number given on CLI, start crawling immediately
if (phoneNumber && !phoneNumber.startsWith('--')) {
  await runCrawl(phoneNumber)
} else {
  console.log(`${ts()} Waiting for crawl request from browser at http://localhost:${port}`)
}
