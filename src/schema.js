import { randomUUID } from 'crypto'

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

const NodeStatus = Object.freeze({
  UNEXPLORED:   'unexplored',
  IN_PROGRESS:  'in_progress',
  EXPLORED:     'explored',
  LEAF:         'leaf',
  FAILED:       'failed',
  NEEDS_REVIEW: 'needs_review',
})

const LeafType = Object.freeze({
  HUMAN_AGENT: 'human_agent',
  VOICEMAIL:   'voicemail',
  DEAD_END:    'dead_end',
  ERROR:       'error',
})

const InputType = Object.freeze({
  DTMF:   'dtmf',
  SPEECH: 'speech',
})

const EdgeStatus = Object.freeze({
  UNEXPLORED: 'unexplored',
  EXPLORED:   'explored',
  FAILED:     'failed',
})

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Normalize prompt text for use as a node ID.
 * Two prompts that differ only in whitespace or casing resolve to the same node.
 * @param {string} text
 * @returns {string}
 */
function normalizePrompt(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} CallMeta
 * @property {string}      callId
 * @property {number|null} cost             — USD, from Bland's `price` field
 * @property {number|null} durationSeconds  — from Bland's `call_length`
 * @property {string}      timestamp        — ISO 8601
 * @property {string[]}    navigationPath   — DTMF/speech inputs used to reach this node
 */

/**
 * @param {{ callId: string, cost?: number, durationSeconds?: number, navigationPath?: string[] }} opts
 * @returns {CallMeta}
 */
function createCallMeta({ callId, cost = null, durationSeconds = null, navigationPath = [] }) {
  return { callId, cost, durationSeconds, timestamp: new Date().toISOString(), navigationPath }
}

/**
 * @typedef {Object} IVRNode
 * @property {string}          id             — normalizePrompt(promptText), or a UUID for leaf nodes
 * @property {string|null}     promptText     — original prompt text as transcribed
 * @property {number|null}     confidence     — 0.0–1.0 avg transcript confidence
 * @property {NodeStatus}      status
 * @property {LeafType|null}   leafType
 * @property {number}          retryCount
 * @property {string}          firstSeenAt    — ISO 8601
 * @property {string}          lastSeenAt     — ISO 8601
 * @property {CallMeta[]}      calls
 */

/**
 * @param {{ promptText?: string, confidence?: number }} opts
 * @returns {IVRNode}
 */
function createNode({ promptText = null, confidence = null } = {}) {
  const now = new Date().toISOString()
  const id = promptText ? normalizePrompt(promptText) : randomUUID()
  return {
    id,
    promptText,
    confidence,
    status:      NodeStatus.UNEXPLORED,
    leafType:    null,
    retryCount:  0,
    firstSeenAt: now,
    lastSeenAt:  now,
    calls:       [],
  }
}

/**
 * @typedef {Object} IVREdge
 * @property {string}          id              — `${fromNodeId}::${input}`
 * @property {string}          fromNodeId
 * @property {string|null}     toNodeId        — null until explored
 * @property {string}          input           — DTMF digit or spoken phrase
 * @property {InputType}       inputType
 * @property {string|null}     label           — human-readable description, e.g. "Sales"
 * @property {EdgeStatus}      status
 */

/**
 * @param {{ fromNodeId: string, input: string, inputType?: InputType, label?: string }} opts
 * @returns {IVREdge}
 */
function createEdge({ fromNodeId, input, inputType = InputType.DTMF, label = null }) {
  return {
    id:         `${fromNodeId}::${input}`,
    fromNodeId,
    toNodeId:   null,
    input,
    inputType,
    label,
    status:     EdgeStatus.UNEXPLORED,
  }
}

/**
 * @typedef {Object} IVRGraph
 * @property {string}                            phoneNumber
 * @property {string|null}                       rootNodeId
 * @property {Record<string, IVRNode>}           nodes
 * @property {Record<string, IVREdge>}           edges
 * @property {{ startedAt: string, lastUpdatedAt: string, callsUsedToday: number, callsResetAt: string, totalCost: number }} meta
 */

/**
 * @param {string} phoneNumber
 * @returns {IVRGraph}
 */
function createGraph(phoneNumber) {
  const now = new Date().toISOString()
  return {
    phoneNumber,
    rootNodeId:       null,
    nodes:            {},
    edges:            {},
    meta: {
      startedAt:       now,
      lastUpdatedAt:   now,
      callsUsedToday:  0,
      callsResetAt:    todayDateString(),
      totalCost:       0,
    },
  }
}

/** @returns {string} YYYY-MM-DD in local time */
function todayDateString() {
  return new Date().toLocaleDateString('en-CA') // yields YYYY-MM-DD
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  NodeStatus,
  LeafType,
  InputType,
  EdgeStatus,
  normalizePrompt,
  createCallMeta,
  createNode,
  createEdge,
  createGraph,
  todayDateString,
}
