# IVR Mapper

Maps IVR (phone tree) structures by making calls through the [Bland AI](https://docs.bland.ai/) API. Dials a number, listens to menus, presses keys, and builds a graph of every reachable node. Results stream to a browser-based tree visualization in real time.

## How it works

1. Calls the target number and records the root menu prompt.
2. Extracts menu options (e.g. "press 1 for Sales") from the transcript.
3. For each discovered option, places a new call that navigates to that submenu and records what it finds.
4. Repeats depth-first until every branch has been explored or the daily call budget is exhausted.
5. Persists state to disk after every call, so a crashed or budget-limited run resumes where it left off.

Extraction tries three methods in order: Bland's `analysis_schema`, the `/analyze` endpoint, and finally regex on the raw transcript. Results from all three are merged so nothing gets missed.

## Requirements

- Node.js 18+
- A [Bland AI](https://www.bland.ai/) account with API credits

## Setup

```
npm install
```

Create a `.env` file:

```
BLAND_API_KEY=your_api_key_here
```

## Usage

### Browser mode (recommended)

Start the server without a phone number:

```
node src/index.js
```

Open `http://localhost:3000`, enter a phone number, and click **Start Crawl**. The tree builds out in the browser as calls complete. Use **Reset** to clear saved state and start over.

### CLI mode

Pass the phone number directly to start crawling immediately:

```
node src/index.js +18005551234
```

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `--max-calls N` | 100 | Max calls per day |
| `--max-duration N` | 5 | Max call duration in minutes |
| `--delay N` | 5000 | Delay between calls in ms |
| `--poll-interval N` | 3000 | How often to poll for call results in ms |
| `--state FILE` | `ivr-state.json` | State file path |
| `--port N` | 3000 | HTTP server port |

Example:

```
node src/index.js +18005551234 --max-calls 10 --delay 3000
```

## Resume

If a crawl is interrupted (crash, budget limit, Ctrl+C), just run it again with the same number. The crawler walks the saved graph, skips explored branches, and picks up from the first unexplored edge. Changing the phone number auto-discards the old state.

## Project structure

```
src/
  index.js       Entry point, CLI arg parsing, console logger
  server.js      HTTP server, SSE streaming, /crawl and /reset endpoints
  crawler.js     Crawl loop, task builders, transcript extraction
  dispatcher.js  Bland API client (dispatch, poll, analyze, stop)
  graph.js       Graph mutations, dedup, stats
  schema.js      Data types, node/edge factories, normalizePrompt
  state.js       Persistence (atomic save/load) and tree export
  events.js      EventEmitter + event type constants
public/
  index.html     Browser UI shell and styles
  tree.js        D3 tree rendering, SSE client, log panel
```

## State file

The crawl state is saved as `ivr-state.json` (or whatever `--state` specifies). It contains the full graph: nodes, edges, call metadata, and cost tracking. Delete it to start fresh, or use the Reset button in the browser.

## Limitations

- Bland's `analysis_schema` rarely returns useful data for silent-agent calls. The regex fallback handles most cases, but unusual menu phrasing may be missed.
- `*` and `#` keys are filtered out as navigation controls. If an IVR uses them as actual menu options, they won't be captured.
- Cycle detection uses normalized transcript text as a node identity. Two menus with identical wording will be treated as the same node.
