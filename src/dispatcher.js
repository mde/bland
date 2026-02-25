const BLAND_API_BASE = 'https://api.bland.ai/v1'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function headers() {
  const key = process.env.BLAND_API_KEY
  if (!key) throw new Error('BLAND_API_KEY environment variable is required')
  return { Authorization: key, 'Content-Type': 'application/json' }
}

/**
 * Fetch wrapper with exponential backoff for transient errors (429, 5xx).
 */
async function fetchRetry(url, options, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options)
    if (res.ok) return res

    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      await sleep(2 ** attempt * 1000)
      continue
    }

    const body = await res.text()
    throw new Error(`Bland API ${res.status}: ${body}`)
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Dispatch a call via Bland.
 *
 * @param {string} phoneNumber
 * @param {string} task          — agent instructions
 * @param {object} [opts]
 * @param {number} [opts.maxDuration]     — minutes (default 3)
 * @param {object} [opts.analysisSchema]  — auto-extraction schema
 * @param {string} [opts.firstSentence]   — agent's opening line (null = silent)
 * @returns {Promise<{ callId: string }>}
 */
async function dispatchCall(phoneNumber, task, opts = {}) {
  const body = {
    phone_number:      phoneNumber,
    task,
    wait_for_greeting: true,
    record:            true,
    max_duration:      opts.maxDuration ?? 3,
    voicemail_action:  'ignore',
  }

  if (opts.analysisSchema) body.analysis_schema = opts.analysisSchema
  if (opts.firstSentence)  body.first_sentence  = opts.firstSentence

  const res = await fetchRetry(`${BLAND_API_BASE}/calls`, {
    method:  'POST',
    headers: headers(),
    body:    JSON.stringify(body),
  })

  const data = await res.json()

  if (!data.call_id) {
    throw new Error(`Bland dispatch failed: ${JSON.stringify(data)}`)
  }

  return { callId: data.call_id }
}

/**
 * Poll until a call completes, then return the full call record.
 *
 * @param {string} callId
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]      — max wait (default: 4 min)
 * @param {number} [opts.pollIntervalMs] — polling interval (default: 3 s)
 * @returns {Promise<object>}            — raw Bland call record
 */
async function pollCallResult(callId, opts = {}) {
  const timeoutMs      = opts.timeoutMs      ?? 4 * 60 * 1000
  const pollIntervalMs = opts.pollIntervalMs ?? 3_000
  const deadline       = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const res = await fetch(`${BLAND_API_BASE}/calls/${callId}`, {
      headers: headers(),
    })

    // 404 = call record not persisted yet, keep polling
    if (res.status === 404) {
      await sleep(pollIntervalMs)
      continue
    }

    if (!res.ok) {
      // Transient server error — keep polling rather than crashing
      if (res.status === 429 || res.status >= 500) {
        await sleep(pollIntervalMs)
        continue
      }
      const body = await res.text()
      throw new Error(`Bland API ${res.status} polling ${callId}: ${body}`)
    }

    const data = await res.json()
    if (data.completed) return data

    await sleep(pollIntervalMs)
  }

  // Timed out — force-stop the call
  await stopCall(callId)
  throw new Error(`Call ${callId} timed out after ${timeoutMs / 1000}s`)
}

/**
 * Post-hoc analysis fallback — ask Bland to re-analyze the transcript.
 *
 * @param {string} callId
 * @param {string} goal
 * @param {string[]} questions
 * @returns {Promise<object>}    — { answers: [...] }
 */
async function analyzeCall(callId, goal, questions) {
  const res = await fetchRetry(`${BLAND_API_BASE}/calls/${callId}/analyze`, {
    method:  'POST',
    headers: headers(),
    body:    JSON.stringify({ goal, questions: questions.map(([q, type]) => [q, type]) }),
  })

  return res.json()
}

/**
 * Force-stop an active call.
 * @param {string} callId
 */
async function stopCall(callId) {
  await fetchRetry(`${BLAND_API_BASE}/calls/${callId}/stop`, {
    method:  'POST',
    headers: headers(),
  }).catch(() => {}) // best-effort
}

export { dispatchCall, pollCallResult, analyzeCall, stopCall }
