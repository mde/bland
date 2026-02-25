import {
  NodeStatus,
  EdgeStatus,
  InputType,
  normalizePrompt,
  createNode,
  createEdge,
  createCallMeta,
  todayDateString,
} from './schema.js'

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function touch(graph) {
  graph.meta.lastUpdatedAt = new Date().toISOString()
}


/**
 * Create edges for each discovered option.
 * @param {import('./schema').IVRGraph} graph
 * @param {string} fromNodeId
 * @param {Record<string, string>} options   — e.g. { "1": "Sales", "2": "Support" }
 */
function addOptionsAsEdges(graph, fromNodeId, options) {
  for (const [input, label] of Object.entries(options)) {
    const inputType = /^\d+$/.test(input) ? InputType.DTMF : InputType.SPEECH
    const edge = createEdge({ fromNodeId, input, inputType, label })

    if (graph.edges[edge.id]) continue // edge already known

    graph.edges[edge.id] = edge
  }
}

/**
 * Trace the navigation path from root to a given node.
 * Walks incoming edges back to root. Returns null if unreachable.
 *
 * @param {import('./schema').IVRGraph} graph
 * @param {string} nodeId
 * @returns {string[]|null}
 */
function getPathToNode(graph, nodeId) {
  if (nodeId === graph.rootNodeId) return []

  const incoming = Object.values(graph.edges)
    .find(e => e.toNodeId === nodeId && e.status === EdgeStatus.EXPLORED)
  if (!incoming) return null

  const parentPath = getPathToNode(graph, incoming.fromNodeId)
  if (parentPath === null) return null

  return [...parentPath, incoming.input]
}

/**
 * Find all unexplored edges and compute their navigation paths.
 * Used for resume — returns the frontier of edges still needing exploration.
 *
 * @param {import('./schema').IVRGraph} graph
 * @returns {{ edgeId: string, navigationPath: string[] }[]}
 */
function getUnexploredEdges(graph) {
  return Object.values(graph.edges)
    .filter(e => e.status === EdgeStatus.UNEXPLORED)
    .map(edge => {
      const pathToParent = getPathToNode(graph, edge.fromNodeId)
      if (pathToParent === null) return null
      return {
        edgeId:         edge.id,
        navigationPath: [...pathToParent, edge.input],
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.navigationPath.length - b.navigationPath.length) // shallowest first
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Seed the graph with the root node after the very first call.
 *
 * @param {import('./schema').IVRGraph} graph
 * @param {{
 *   promptText:  string,
 *   confidence?: number,
 *   options:     Record<string, string>,
 *   callMeta:    import('./schema').CallMeta,
 * }} result
 */
function addRootNode(graph, { promptText, confidence = null, options, callMeta }) {
  const existingRoot = graph.rootNodeId ? graph.nodes[graph.rootNodeId] : null

  if (existingRoot) {
    // Root already set — just record the call (e.g. a retry)
    existingRoot.calls.push(callMeta)
    existingRoot.lastSeenAt = new Date().toISOString()
    touch(graph)
    return existingRoot
  }

  const node = createNode({ promptText, confidence })
  node.status = NodeStatus.EXPLORED
  node.calls.push(callMeta)

  graph.nodes[node.id] = node
  graph.rootNodeId = node.id

  addOptionsAsEdges(graph, node.id, options)
  touch(graph)
  return node
}

/**
 * Merge the result of an exploration call into the graph.
 *
 * Handles dedup: if promptText matches an existing node, we link the edge to
 * that node instead of creating a new one (no re-exploration needed).
 *
 * @param {import('./schema').IVRGraph} graph
 * @param {{
 *   edgeId:       string,
 *   promptText?:  string,     — null for leaf nodes (human answered, voicemail, etc.)
 *   confidence?:  number,
 *   options?:     Record<string, string>,
 *   callMeta:     import('./schema').CallMeta,
 *   leafType?:    import('./schema').LeafType,
 * }} result
 */
function mergeCallResult(graph, {
  edgeId,
  promptText  = null,
  confidence  = null,
  options     = {},
  callMeta,
  leafType    = null,
}) {
  const edge = graph.edges[edgeId]
  if (!edge) throw new Error(`Unknown edge: ${edgeId}`)

  const navigationPath = callMeta.navigationPath

  // --- Leaf node (human agent, voicemail, etc.) ---
  if (leafType) {
    const leaf = createNode({ promptText: null, confidence: null })
    leaf.status   = NodeStatus.LEAF
    leaf.leafType = leafType
    leaf.calls.push(callMeta)

    graph.nodes[leaf.id] = leaf
    edge.toNodeId = leaf.id
    edge.status   = EdgeStatus.EXPLORED
    touch(graph)
    return leaf
  }

  // --- Menu node ---
  const existing = graph.nodes[normalizePrompt(promptText)]

  if (existing) {
    // Dedup: link edge to existing node, skip re-exploration
    edge.toNodeId = existing.id
    edge.status   = EdgeStatus.EXPLORED
    existing.calls.push(callMeta)
    existing.lastSeenAt = new Date().toISOString()
    touch(graph)
    return existing
  }

  // New node
  const node = createNode({ promptText, confidence })
  node.status = NodeStatus.EXPLORED
  node.calls.push(callMeta)

  graph.nodes[node.id] = node
  edge.toNodeId = node.id
  edge.status   = EdgeStatus.EXPLORED

  addOptionsAsEdges(graph, node.id, options)
  touch(graph)
  return node
}

/**
 * Mark an edge exploration as failed and increment the source node's retryCount.
 * Re-queues the edge if retries remain.
 *
 * @param {import('./schema').IVRGraph} graph
 * @param {string}   edgeId
 * @param {string[]} navigationPath
 * @param {number}   maxRetries
 */
function recordEdgeFailure(graph, edgeId, navigationPath, maxRetries = 2) {
  const edge = graph.edges[edgeId]
  if (!edge) return

  edge.retryCount = (edge.retryCount ?? 0) + 1

  if (edge.retryCount >= maxRetries) {
    edge.status = EdgeStatus.FAILED
  }
  // Otherwise stays 'unexplored' — will be picked up by getUnexploredEdges on resume

  touch(graph)
}


/**
 * Track a completed call against the daily budget.
 * @param {import('./schema').IVRGraph} graph
 * @param {number} cost
 */
function incrementCallCount(graph, cost = 0) {
  resetDailyCountIfNeeded(graph)
  graph.meta.callsUsedToday += 1
  graph.meta.totalCost = +(graph.meta.totalCost + cost).toFixed(4)
  touch(graph)
}

/**
 * Reset the daily call counter if the calendar date has rolled over.
 * @param {import('./schema').IVRGraph} graph
 */
function resetDailyCountIfNeeded(graph) {
  const today = todayDateString()
  if (graph.meta.callsResetAt !== today) {
    graph.meta.callsUsedToday = 0
    graph.meta.callsResetAt   = today
  }
}

/**
 * Summary stats for logging / UI.
 * @param {import('./schema').IVRGraph} graph
 * @returns {object}
 */
function getStats(graph) {
  const nodes = Object.values(graph.nodes)
  const edges = Object.values(graph.edges)
  return {
    nodes: {
      total:       nodes.length,
      explored:    nodes.filter(n => n.status === NodeStatus.EXPLORED).length,
      leaves:      nodes.filter(n => n.status === NodeStatus.LEAF).length,
      failed:      nodes.filter(n => n.status === NodeStatus.FAILED).length,
      needsReview: nodes.filter(n => n.status === NodeStatus.NEEDS_REVIEW).length,
    },
    edges: {
      total:      edges.length,
      unexplored: edges.filter(e => e.status === EdgeStatus.UNEXPLORED).length,
      explored:   edges.filter(e => e.status === EdgeStatus.EXPLORED).length,
      failed:     edges.filter(e => e.status === EdgeStatus.FAILED).length,
    },
    calls:    graph.meta.callsUsedToday,
    totalCost: graph.meta.totalCost,
  }
}

export {
  addRootNode,
  mergeCallResult,
  recordEdgeFailure,
  getPathToNode,
  getUnexploredEdges,
  incrementCallCount,
  resetDailyCountIfNeeded,
  getStats,
}
