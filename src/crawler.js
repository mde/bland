import { createGraph, createCallMeta } from './schema.js'
import {
  addRootNode,
  mergeCallResult,
  recordEdgeFailure,
  incrementCallCount,
  resetDailyCountIfNeeded,
  getStats,
} from './graph.js'
import { save, load } from './state.js'
import { dispatchCall, pollCallResult, analyzeCall } from './dispatcher.js'
import { emitter, Event } from './events.js'

// ---------------------------------------------------------------------------
// Analysis schema — sent with every call for auto-extraction
// ---------------------------------------------------------------------------

const ANALYSIS_SCHEMA = {
  menu_options:           'object mapping DTMF key to description, e.g. {"1":"Sales","2":"Billing"}',
  prompt_text:            'string, the full verbatim menu prompt text',
  is_leaf:                'boolean, true if a human answered or voicemail reached',
  leaf_type:              'string, one of: human_agent, voicemail, dead_end, error, or null',
  navigation_successful:  'boolean, true if all key presses were accepted',
}

// ---------------------------------------------------------------------------
// Task builders
// ---------------------------------------------------------------------------

function buildRootTask() {
  return [
    'You are calling a phone number to map its automated phone menu.',
    'CRITICAL: You must NEVER speak, say anything, or make any vocal sounds during this call. Do not say hello, do not greet, do not respond verbally. You are completely silent. Your ONLY action is listening.',
    'Wait for the greeting and menu prompt to finish speaking completely.',
    'The menu may be long and may have pauses between options — do NOT hang up during pauses.',
    'Wait until the ENTIRE menu has been read, including any "repeat" or "main menu" options at the end.',
    'Many menus repeat themselves after a pause — wait through at least one full repeat to make sure you caught everything.',
    'Listen carefully and remember every option mentioned, including the number to press for each option.',
    'Do NOT press any keys.',
    'If a human answers directly, hang up immediately without speaking.',
  ].join(' ')
}

function buildNavigationTask(navigationPath) {
  const steps = navigationPath.map((key, i) => {
    if (i === 0) return `Step ${i + 1}: Wait for the menu to finish speaking ALL options. Then press ${key} EXACTLY ONCE.`
    return `Step ${i + 1}: Wait for the next menu to finish speaking ALL of its options. Then press ${key} EXACTLY ONCE.`
  })

  const lastStep = navigationPath.length + 1

  return [
    'You are calling a phone number to discover its automated phone menu structure.',
    'CRITICAL RULES:',
    '1. NEVER speak, say anything, or make any vocal sounds. You are completely silent.',
    '2. Press each key EXACTLY ONCE. Never press the same key twice.',
    '3. Wait for each menu to completely finish speaking before pressing a key.',
    `You have exactly ${navigationPath.length} key(s) to press:`,
    ...steps,
    `Step ${lastStep}: After pressing the final key, STOP. Do not press any more keys. Listen to the entire response and remember every menu option mentioned.`,
    'If a human answers at any point, hang up immediately without speaking.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Result extraction
// ---------------------------------------------------------------------------

/**
 * Parse the analysis from a completed Bland call into our graph format.
 * Falls back to the /analyze endpoint if analysis_schema returned empty data.
 */
async function extractResult(callId, callData) {
  let analysis = callData.analysis ?? {}
  let extractionSource = 'analysis_schema'

  // Fallback: if analysis_schema extraction came back empty, re-analyze
  if (!analysis.prompt_text && !analysis.is_leaf) {
    emitter.emit(Event.EXTRACTION_FALLBACK, { callId })
    extractionSource = 'analyze_api'
    let fallback = null
    try {
      fallback = await analyzeCall(
        callId,
        'Extract the IVR phone menu structure from this call transcript.',
        [
          ['What menu options were presented? List each as the key to press and its description.', 'string'],
          ['What was the full text of the menu prompt?', 'string'],
          ['Did a human answer, or was voicemail reached?', 'boolean'],
        ],
      )
    } catch (_) {
      // /analyze can fail — fall through to transcript parsing
    }
    analysis = parseFallbackAnalysis(fallback, callData.concatenated_transcript)
  }

  let options = normalizeOptions(analysis.menu_options)

  // Always try regex on transcript and merge — API extractions often miss options
  if (callData.concatenated_transcript) {
    const regexOptions = parseOptionsFromTranscript(callData.concatenated_transcript)
    const regexKeys = Object.keys(regexOptions)
    if (regexKeys.length > 0) {
      if (Object.keys(options).length === 0) extractionSource = 'transcript_regex'
      // Merge: regex fills in any keys the API missed
      for (const key of regexKeys) {
        if (!options[key]) options[key] = regexOptions[key]
      }
    }
  }

  const hasOptions = Object.keys(options).length > 0

  // Options take precedence — if the menu listed options, it's not a leaf
  // regardless of what is_leaf says (Bland often misclassifies IVRs as human/voicemail)
  const isLeaf  = !hasOptions && (analysis.is_leaf === true || analysis.is_leaf === 'true')

  return {
    promptText:             analysis.prompt_text || null,
    options,
    leafType:               isLeaf ? (analysis.leaf_type || 'dead_end') : null,
    // Only trust navigation_successful if analysis_schema actually returned menu data;
    // otherwise the field is unreliable (Bland guessing with no context)
    navigationSuccessful:   hasOptions
                         || (analysis.navigation_successful !== false
                         &&  analysis.navigation_successful !== 'false'),
    confidence:             null, // TODO: derive from transcript confidence scores
    extractionSource,
  }
}

function parseFallbackAnalysis(fallback, transcript) {
  const answers = fallback?.answers ?? []
  return {
    prompt_text:            transcript ?? null,
    menu_options:           parseOptionsFromTranscript(transcript),
    is_leaf:                false,
    leaf_type:              null,
    navigation_successful:  true,
  }
}

/**
 * Extract DTMF options from raw transcript text.
 * Matches patterns like:
 *   "For sales, press 1"
 *   "press 1 for sales"
 *   "To speak to an agent, press 0"
 *   "press star for more options"
 */
const WORD_DIGITS = {
  zero: '0', one: '1', two: '2', three: '3', four: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9',
}

function parseOptionsFromTranscript(transcript) {
  if (!transcript) return {}

  const options = {}
  const text = transcript.toLowerCase()

  const keyPattern = '(\\d+|\\*|#|star|pound|zero|one|two|three|four|five|six|seven|eight|nine)'

  // "for X, press N" / "to X, press N" / "if X, press N"
  const forPress = new RegExp(`(?:for|to|if)\\s+(.+?),?\\s*press\\s+${keyPattern}`, 'gi')
  for (const match of text.matchAll(forPress)) {
    const key = normalizeKey(match[2])
    if (key && !NAV_KEYS.has(key)) options[key] = match[1].trim()
  }

  // "press N for X" / "dial N for X"
  const pressFor = new RegExp(`(?:press|dial)\\s+${keyPattern}\\s+(?:for|to)\\s+(.+?)(?:\\.|,|$)`, 'gi')
  for (const match of text.matchAll(pressFor)) {
    const key = normalizeKey(match[1])
    if (key && !NAV_KEYS.has(key) && !options[key]) options[key] = match[2].trim()
  }

  return options
}

function normalizeKey(raw) {
  const s = raw.trim().toLowerCase()
  if (s === 'star' || s === '*') return '*'
  if (s === 'pound' || s === '#') return '#'
  if (WORD_DIGITS[s]) return WORD_DIGITS[s]
  return /^\d+$/.test(s) ? s : null
}

// Keys that are IVR navigation controls, not menu destinations
const NAV_KEYS = new Set(['*', '#'])

function normalizeOptions(raw) {
  if (!raw || typeof raw !== 'object') return {}

  const clean = {}
  for (const [key, val] of Object.entries(raw)) {
    const k = String(key).trim()
    if (!k || NAV_KEYS.has(k)) continue
    clean[k] = String(val ?? '').trim()
  }
  return clean
}

// ---------------------------------------------------------------------------
// Exploration steps
// ---------------------------------------------------------------------------

async function exploreRoot(graph, phoneNumber, opts) {
  const task = buildRootTask()

  emitter.emit(Event.CALL_DISPATCH, {
    phoneNumber,
    navigationPath: [],
    task,
  })

  const { callId } = await dispatchCall(phoneNumber, task, {
    maxDuration:    opts.maxDuration ?? 3,
    analysisSchema: ANALYSIS_SCHEMA,
  })

  emitter.emit(Event.CALL_POLL, { callId })

  const callData = await pollCallResult(callId, {
    timeoutMs:      (opts.maxDuration ?? 3) * 60 * 1000 + 60_000,
    pollIntervalMs: opts.pollIntervalMs,
  })

  incrementCallCount(graph, callData.price ?? 0)

  emitter.emit(Event.CALL_COMPLETE, {
    callId,
    price:      callData.price,
    callLength: callData.call_length,
    answeredBy: callData.answered_by,
    transcript: callData.concatenated_transcript,
  })

  const result = await extractResult(callId, callData)
  const callMeta = createCallMeta({
    callId,
    cost:            callData.price ?? null,
    durationSeconds: callData.call_length ?? null,
    navigationPath:  [],
  })

  if (result.leafType) {
    addRootNode(graph, { promptText: result.promptText, options: {}, callMeta })
    const rootNode = graph.nodes[graph.rootNodeId]
    rootNode.status   = 'leaf'
    rootNode.leafType = result.leafType
    emitter.emit(Event.NODE_LEAF, {
      nodeId:   graph.rootNodeId,
      leafType: result.leafType,
      path:     [],
      extractionSource: result.extractionSource,
    })
    return
  }

  addRootNode(graph, {
    promptText: result.promptText,
    confidence: result.confidence,
    options:    result.options,
    callMeta,
  })

  emitter.emit(Event.NODE_ADDED, {
    nodeId:     graph.rootNodeId,
    promptText: result.promptText,
    options:    result.options,
    path:       [],
    extractionSource: result.extractionSource,
  })
}

/**
 * Single recursive walk that handles both fresh exploration and resume.
 * For explored edges: skip the call, recurse into the child node.
 * For unexplored edges: make the call, then recurse into the result.
 */
async function walkAndExplore(graph, nodeId, pathSoFar, phoneNumber, opts, visited = new Set()) {
  if (visited.has(nodeId)) return
  visited.add(nodeId)

  const outgoing = Object.values(graph.edges)
    .filter(e => e.fromNodeId === nodeId)
    .sort((a, b) => a.input.localeCompare(b.input, undefined, { numeric: true }))

  for (const edge of outgoing) {
    const childPath = [...pathSoFar, edge.input]

    if (edge.status === 'explored' && edge.toNodeId) {
      // Already explored — recurse deeper to find any unexplored descendants
      const childNode = graph.nodes[edge.toNodeId]
      if (childNode && childNode.status !== 'leaf') {
        await walkAndExplore(graph, edge.toNodeId, childPath, phoneNumber, opts, visited)
      }
      continue
    }

    if (edge.status === 'failed') continue

    // --- Unexplored edge: make the call ---

    if (graph.meta.callsUsedToday >= (opts.maxCallsPerDay ?? 100)) {
      emitter.emit(Event.BUDGET_LIMIT, { callsUsed: graph.meta.callsUsedToday })
      return
    }

    await new Promise(r => setTimeout(r, opts.delayBetweenMs ?? 5_000))

    const task = buildNavigationTask(childPath)
    const maxDuration = Math.min(2 + childPath.length * 0.5, opts.maxDuration ?? 5)

    emitter.emit(Event.CALL_DISPATCH, {
      edgeId: edge.id,
      navigationPath: childPath,
      label: edge.label,
    })

    let callId, callData
    try {
      ({ callId } = await dispatchCall(phoneNumber, task, {
        maxDuration,
        analysisSchema: ANALYSIS_SCHEMA,
      }))

      emitter.emit(Event.CALL_POLL, { callId, edgeId: edge.id })

      callData = await pollCallResult(callId, {
        timeoutMs:      maxDuration * 60 * 1000 + 60_000,
        pollIntervalMs: opts.pollIntervalMs,
      })
    } catch (err) {
      emitter.emit(Event.CRAWL_ERROR, {
        edgeId: edge.id,
        navigationPath: childPath,
        error: err.message,
      })
      recordEdgeFailure(graph, edge.id, childPath)
      save(graph, opts.stateFile)
      continue
    }

    incrementCallCount(graph, callData.price ?? 0)

    emitter.emit(Event.CALL_COMPLETE, {
      callId,
      edgeId: edge.id,
      price:      callData.price,
      callLength: callData.call_length,
      answeredBy: callData.answered_by,
      transcript: callData.concatenated_transcript,
    })

    const result = await extractResult(callId, callData)
    const callMeta = createCallMeta({
      callId,
      cost:            callData.price ?? null,
      durationSeconds: callData.call_length ?? null,
      navigationPath:  childPath,
    })

    if (!result.navigationSuccessful) {
      emitter.emit(Event.NAV_FAILED, { edgeId: edge.id, navigationPath: childPath, callId })
      recordEdgeFailure(graph, edge.id, childPath)
      save(graph, opts.stateFile)
      continue
    }

    const node = mergeCallResult(graph, {
      edgeId: edge.id,
      promptText: result.promptText,
      confidence: result.confidence,
      options:    result.options,
      callMeta,
      leafType:   result.leafType,
    })

    const isDedup = node.calls.length > 1 && !result.leafType
    if (isDedup) {
      emitter.emit(Event.NODE_DEDUP, {
        edgeId: edge.id,
        existingNodeId: node.id,
        navigationPath: childPath,
      })
    }

    save(graph, opts.stateFile)
    emitter.emit(Event.STATS, getStats(graph))

    if (result.leafType) {
      emitter.emit(Event.NODE_LEAF, {
        nodeId:   node.id,
        leafType: result.leafType,
        path:     childPath,
        extractionSource: result.extractionSource,
      })
      continue
    }

    if (!isDedup) {
      emitter.emit(Event.NODE_ADDED, {
        nodeId:     node.id,
        promptText: result.promptText,
        options:    result.options,
        path:       childPath,
        extractionSource: result.extractionSource,
      })
    }

    emitter.emit(Event.EDGE_EXPLORED, { edgeId: edge.id, toNodeId: node.id })

    // Recurse into the newly explored node (skip if dedup — already explored)
    if (!isDedup) {
      await walkAndExplore(graph, node.id, childPath, phoneNumber, opts, visited)
    }
  }
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/**
 * @param {string} phoneNumber
 * @param {object} [opts]
 * @param {number} [opts.maxCallsPerDay]  — default 100
 * @param {number} [opts.maxDuration]     — per-call cap in minutes (default 5)
 * @param {number} [opts.delayBetweenMs]  — pause between calls (default 5000)
 * @param {number} [opts.pollIntervalMs]  — polling interval (default 3000)
 * @param {string} [opts.stateFile]       — path to persist graph
 */
async function crawl(phoneNumber, opts = {}) {
  let graph = load(opts.stateFile)

  // If saved state is for a different number, start fresh
  if (graph && graph.phoneNumber !== phoneNumber) {
    graph = null
  }

  graph = graph ?? createGraph(phoneNumber)
  resetDailyCountIfNeeded(graph)

  emitter.emit(Event.CRAWL_START, {
    phoneNumber,
    resumed: !!graph.rootNodeId,
    stats:   getStats(graph),
  })

  // Root call
  if (!graph.rootNodeId) {
    await exploreRoot(graph, phoneNumber, opts)
    save(graph, opts.stateFile)
    emitter.emit(Event.STATS, getStats(graph))
  }

  // Single recursive walk — skips explored branches, explores unexplored ones
  await walkAndExplore(graph, graph.rootNodeId, [], phoneNumber, opts)

  emitter.emit(Event.CRAWL_DONE, { stats: getStats(graph) })
  return graph
}

export { crawl, ANALYSIS_SCHEMA }
