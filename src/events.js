import { EventEmitter } from 'events'

const emitter = new EventEmitter()

const Event = Object.freeze({
  CRAWL_START:        'crawl:start',
  CRAWL_DONE:         'crawl:done',
  CRAWL_ERROR:        'crawl:error',
  CALL_DISPATCH:      'call:dispatch',
  CALL_POLL:          'call:poll',
  CALL_COMPLETE:      'call:complete',
  CALL_TIMEOUT:       'call:timeout',
  NODE_ADDED:         'node:added',
  NODE_LEAF:          'node:leaf',
  NODE_DEDUP:         'node:dedup',
  EDGE_EXPLORED:      'edge:explored',
  EDGE_FAILED:        'edge:failed',
  NAV_FAILED:         'nav:failed',
  EXTRACTION_FALLBACK:'extraction:fallback',
  BUDGET_LIMIT:       'budget:limit',
  STATS:              'stats',
})

export { emitter, Event }
