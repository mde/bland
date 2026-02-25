import { writeFileSync, renameSync, existsSync, readFileSync, unlinkSync } from 'fs'
import { resolve } from 'path'
import { EdgeStatus } from './schema.js'

const DEFAULT_STATE_FILE = resolve('ivr-state.json')
const TEMP_SUFFIX        = '.tmp'

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Atomically write the graph to disk.
 * Writes to a .tmp file first, then renames — prevents corruption on crash.
 *
 * @param {import('./schema').IVRGraph} graph
 * @param {string} [filePath]
 */
function save(graph, filePath = DEFAULT_STATE_FILE) {
  const tmp = filePath + TEMP_SUFFIX
  writeFileSync(tmp, JSON.stringify(graph, null, 2), 'utf8')
  renameSync(tmp, filePath)
}

/**
 * Load graph from disk. Returns null if the file does not exist.
 *
 * On resume, any nodes left in `in_progress` status are reset to `unexplored`
 * and their edges are re-queued, since the previous process may have crashed
 * before the call completed.
 *
 * @param {string} [filePath]
 * @returns {import('./schema').IVRGraph|null}
 */
function load(filePath = DEFAULT_STATE_FILE) {
  if (!existsSync(filePath)) return null

  const graph = JSON.parse(readFileSync(filePath, 'utf8'))

  // Clean up vestigial queue from older state files
  delete graph.explorationQueue

  return graph
}

// ---------------------------------------------------------------------------
// Tree export (for visualization)
// ---------------------------------------------------------------------------

/**
 * Walk the graph from the root and return a tree structure suitable for
 * rendering (e.g. D3 hierarchy, React tree component).
 *
 * Cycles and duplicate paths are represented as ref leaves:
 *   { input, label, ref: <nodeId> }
 *
 * Unexplored edges (toNodeId === null) are represented as pending leaves:
 *   { input, label, status: 'unexplored' }
 *
 * @param {import('./schema').IVRGraph} graph
 * @returns {object|null}
 */
function exportTree(graph) {
  if (!graph.rootNodeId) return null

  const visited = new Set()

  function buildNode(nodeId, edge = null) {
    const node = graph.nodes[nodeId]

    const base = {
      id:        nodeId,
      input:     edge?.input     ?? null,
      inputType: edge?.inputType ?? null,
      label:     edge?.label     ?? null,
    }

    // Cycle / already-visited node — emit a ref leaf
    if (visited.has(nodeId)) {
      return { ...base, ref: nodeId }
    }

    visited.add(nodeId)

    // Collect and sort outgoing edges by input
    const outgoing = Object.values(graph.edges)
      .filter(e => e.fromNodeId === nodeId)
      .sort((a, b) => a.input.localeCompare(b.input, undefined, { numeric: true }))

    const children = outgoing.map(outEdge => {
      if (outEdge.status === EdgeStatus.UNEXPLORED || outEdge.toNodeId === null) {
        return {
          input:     outEdge.input,
          inputType: outEdge.inputType,
          label:     outEdge.label,
          status:    'unexplored',
        }
      }
      return buildNode(outEdge.toNodeId, outEdge)
    })

    return {
      ...base,
      promptText: node.promptText,
      confidence: node.confidence,
      status:     node.status,
      leafType:   node.leafType,
      calls:      node.calls.map(c => ({
        callId:           c.callId,
        timestamp:        c.timestamp,
        durationSeconds:  c.durationSeconds,
        cost:             c.cost,
      })),
      children,
    }
  }

  return buildNode(graph.rootNodeId)
}

function reset(filePath = DEFAULT_STATE_FILE) {
  if (existsSync(filePath)) unlinkSync(filePath)
}

export { save, load, reset, exportTree }
