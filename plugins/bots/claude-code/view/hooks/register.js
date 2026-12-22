// OptChat for a DinoBot bot on Claude Code (UniiChat shape): every turn is
//   [tools][OptChat system prompt][<chat>view</chat>][previous exchange][new message]; nothing else is carried over.
// The turn context (view, previous exchange) is the daemon's (/view: the bots plugin's engine/turn-context.ts, built
// from the memory's log as for every engine), never this session's transcript: a new session (a restart, a switch from
// another engine) has it on its first prompt too.
// After each turn the trigger mod (../trigger) calls $.session.compact(). This mod's session.compact hook
// logs the turn's messages into the bot's OptChat memory (the bots plugin's engine, pi-optchat's Memory), waits until
// they are summarised (the inbox mod runs the compactions on this session), and answers the compaction with the view.
// It also gives the session OptChat's system prompt, the memory tools (zoom, date, search_memory), short tool texts,
// and reports each step (its thinking too) and tool call to the engine, which shows them in the DinoBot app.

let conn = null
async function engine($, method, path, body) {
  for (let k = 0; k < 2; k++) {
    if (!conn || k) conn = JSON.parse(await $.fs.read(await $.env.get('OPTCHAT_ENGINE_FILE')))
    let res
    try {
      res = await $.http.fetch(conn.url + path, {
        method,
        headers: { authorization: 'Bearer ' + conn.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (err) {
      if (k) throw err
      continue
    }
    if ((res.status === 401 || res.status === 404) && !k) continue
    return { status: res.status, json: JSON.parse(res.text || '{}') }
  }
}
const post = ($, path, body) => engine($, 'POST', path, body).catch(() => null)

// Optional debug log (OPTCHAT_MOD_LOG): the last 500 events as JSON lines.
let logPath
const logLines = []
async function log($, obj) {
  if (logPath === undefined) logPath = (await $.env.get('OPTCHAT_MOD_LOG')) || ''
  if (!logPath) return
  logLines.push(JSON.stringify({ t: new Date().toISOString(), ...obj }))
  if (logLines.length > 500) logLines.splice(0, logLines.length - 500)
  try {
    await $.fs.write(logPath, logLines.join('\n') + '\n')
  } catch {}
}

// OPTCHAT_STRIP (default on): drop what Claude Code adds around the view every turn (CLAUDE.md, memory and date
// context blocks, reminders and other injected attachments, the env message), so a turn's prefix only grows.
let strip = null
const stripOn = async ($) => (strip ??= (await $.env.get('OPTCHAT_STRIP')) !== '0')

async function systemPrompt($) {
  const r = await engine($, 'GET', '/prompt')
  const base = r && r.status === 200 ? r.json.text : ''
  if (!base) return ''
  const cwd = (await $.env.get('PWD')) || ''
  const home = (await $.env.get('HOME')) || ''
  const platform = home.startsWith('/Users/') ? 'macOS' : 'Linux'
  return `${base}\n\n# Environment\nWorking directory: ${cwd}\nPlatform: ${platform}, shell bash.\nToday's date: ${new Date().toISOString().slice(0, 10)}.`
}

const stripReminders = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').trim()
// The turn context put in front of a new session's first prompt (prompt.submit): exactly what was put there when this
// mod did it, else the view and a <previous_exchange> block after it (a mod reloaded since).
let shownPrefix = ''
const afterView = (t) => {
  if (shownPrefix && t.startsWith(shownPrefix)) return t.slice(shownPrefix.length).trim()
  if (!t.startsWith('<chat>')) return t
  let rest = t.slice(t.indexOf('</chat>') + 7).trimStart()
  const end = rest.startsWith('<previous_exchange>') ? rest.indexOf('</previous_exchange>') : -1
  if (end >= 0) rest = rest.slice(end + '</previous_exchange>'.length)
  return rest.trim()
}
// Claude Code's own record of a slash command run in the session (the SDK runtime's `/compact` after each turn, see
// server/cc/sdk-runtime.ts): its <command-name> row and the command's output. Bookkeeping, never the person's words:
// not logged, not a previous exchange. Claude Code writes these rows itself, in this form, at the row's start.
const localCommand = (t) => /^<(command-name|local-command-stdout|local-command-stderr|local-command-caveat)>/.test(t)

// Claude Code's notice that a background task ended (<task-notification>…</task-notification>, submitted as a turn of
// its own) is not the person's words: memory logs it as a tool result (echo), never as `user`.
// Same parser as the bots plugin's server/cc/task-notification.ts.
const ntag = (t, name) => {
  const m = new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`, 'i').exec(t)
  return (m && m[1].trim()) || ''
}
function notificationEcho(text) {
  if (!/^\s*<task-notification>/.test(text)) return null
  const id = ntag(text, 'task-id') || ntag(text, 'task_id')
  const call = ntag(text, 'tool-use-id') || ntag(text, 'tool_use_id')
  const status = ntag(text, 'status')
  const summary = ntag(text, 'summary')
  const file = ntag(text, 'output-file') || ntag(text, 'output_file')
  const head = `Background task${id ? ' ' + id : ''}${call ? ` (call ${call})` : ''}${status ? ' ' + status : ''}`
  return head + (summary ? `: ${summary}` : '') + (file ? `. Output file: ${file}` : '')
}

// SessionMessage[] -> OptChat log entries (kinds as pi-optchat: user, talk, tool, echo). Skipped: the messages the
// last compaction handed back (view + previous exchange) and any an `auto` compaction mid-turn logged already. A call
// and its result carry the call's id, name, input and result, for the engine's tool digest (the profile's setting).
// `carried` is null until this process's first compaction. A session the SDK runtime resumed (DINOBOT_CC_RESUMED)
// starts from another process's last compaction: its hand-back is told by its shape (the view, with the previous
// exchange's requests after </chat>, then that exchange's answer), so the first compaction here does not log it again.
let carried = null
let resumed = false
const loggedHandles = new Set()
function carriedOf(all) {
  if (!/^<chat>/.test(all[0]?.text || '')) return 0
  if (carried !== null) return carried
  if (!resumed) return 0
  const answer = all[1]
  return afterView(all[0].text) && answer?.role === 'assistant' && !answer.toolUses?.length && answer.text?.trim() ? 2 : 1
}
function toEntries(all) {
  const out = []
  const messages = all.slice(carriedOf(all)).filter((m) => !(m.handle && loggedHandles.has(m.handle)))
  const toolOf = new Map()
  for (const m of all) for (const u of m.toolUses ?? []) toolOf.set(u.tool_use_id, u.tool)
  for (const m of messages) {
    if (m.handle) loggedHandles.add(m.handle)
    if (m.role === 'user') {
      for (const r of m.toolResults ?? []) {
        const name = toolOf.get(r.tool_use_id)
        const result = r.text ?? JSON.stringify(r.result ?? '')
        out.push({ kind: 'echo', text: (name ? `${name}: ` : '') + (r.isError ? '[error] ' : '') + result, name: name || '', call: r.tool_use_id, result, isError: !!r.isError })
      }
      const text = afterView(stripReminders(m.text || ''))
      if (localCommand(text)) continue
      const echo = text && notificationEcho(text)
      if (echo) out.push({ kind: 'echo', text: echo })
      else if (text) out.push({ kind: 'user', text })
    } else {
      if (m.text?.trim()) out.push({ kind: 'talk', text: m.text.trim() })
      for (const u of m.toolUses ?? []) out.push({ kind: 'tool', text: `${u.tool} ${JSON.stringify(u.input)}`, name: u.tool, input: u.input, call: u.tool_use_id })
    }
  }
  return out
}

// Short descriptions for Claude Code's tools (its own run to about 11.7K characters); schemas unchanged.
const TOOL_TEXT = {
  Read: 'Read a file by absolute path. Returns lines numbered from 1 (cat -n style); use offset/limit for long files. Reads images, PDFs (pages for big ones) and notebooks too. Read a file before editing it.',
  Write: 'Write a file by absolute path, replacing it whole. For an existing file, Read it first; prefer Edit for changes.',
  Edit: 'Replace old_string with new_string in a file (absolute path) you have Read. old_string must match exactly, indentation included, and be unique unless replace_all is set.',
  Bash: 'Run a bash command and return its output. The working directory persists between calls; the shell state does not. Quote paths with spaces. Optional timeout in ms (max 600000); run_in_background for long jobs. Prefer Read/Edit/Write/Grep/Glob over cat, sed, grep and find.',
  Grep: 'Search file contents with ripgrep regex. output_mode: files_with_matches (default), content (with -n, -A/-B/-C context) or count. Filter with glob or type; multiline for patterns across lines.',
  Glob: 'Find files by glob pattern (e.g. "src/**/*.ts"), newest first. Optional path to search under.',
}

// pi-optchat's memory tools (src/tools.ts): same names, words and bounds, as built-in tools of the session.
const MEMORY_TOOLS = [
  {
    name: 'zoom',
    description: 'Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', minimum: 0 }, n: { type: 'integer', minimum: 1 } }, required: ['id', 'n'] },
  },
  {
    name: 'search_memory',
    description:
      'Last resort, only once zooming has failed: find original messages containing every term (case-insensitive), newest first. Each hit is id+0|kind date: snippet; zoom id 1 for the whole message. The view is your memory and its latest word on a thing is the truth: first find the latest mention there and zoom.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['query'] },
  },
  {
    name: 'date',
    description: 'The date and time of message id.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', minimum: 0 } }, required: ['id'] },
  },
]
const MEMORY_TOOL_NAMES = new Set(MEMORY_TOOLS.map((t) => t.name))
const short = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '')
  return s.length > 4000 ? s.slice(0, 4000) + '…' : s
}

// The images a tool returned, as bytes for the engine (the app stores them as it does pi's): a Read of an image
// ({ type: 'image', file: { base64, type } }), an MCP tool's blocks ({ type: 'image', data, mimeType }, or the
// Messages API's { type: 'image', source: { data, media_type } }), Bash's image output (a data URL in stdout).
function toolImages(v, out = [], depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4 || out.length >= 8) return out
  if (Array.isArray(v)) {
    for (const x of v) toolImages(x, out, depth + 1)
    return out
  }
  const str = (s) => (typeof s === 'string' && s ? s : undefined)
  const image = (data, mimeType) => out.push(mimeType ? { data, mimeType } : { data })
  if (v.type === 'image') {
    if (str(v.file?.base64)) image(v.file.base64, str(v.file.type))
    else if (str(v.source?.data)) image(v.source.data, str(v.source.media_type))
    else if (str(v.data)) image(v.data, str(v.mimeType) ?? str(v.media_type))
    return out
  }
  if (v.isImage === true && /^data:image\/[^;,]+;base64,/.test(str(v.stdout)?.trim() ?? '')) {
    image(v.stdout.trim())
    return out
  }
  for (const x of Object.values(v)) toolImages(x, out, depth + 1)
  return out
}

// A foreground Bash call's output while it runs, as pi bots show it (pi's tool_execution_update). Claude Code writes the
// output of every shell command to <tmp>/claude-<uid>/<project>/<session id>/tasks/<task id>.output as it comes and
// deletes the file when the command returns; no mod hook reports it. So while the call runs, the file that appeared
// in the session's tasks folder is read every OPTCHAT_TOOL_POLL_MS (default 1000) and its tail goes to the engine.
const LIVE_MAX_BYTES = 512 * 1024
let tasksDirOf = { sid: null, dir: null }
const claimed = new Set()
async function tasksDir($) {
  const sid = await $.session.id()
  if (!sid) return null
  if (tasksDirOf.sid === sid && tasksDirOf.dir) return tasksDirOf.dir
  const bases = [...new Set([await $.env.get('CLAUDE_CODE_TMPDIR'), await $.env.get('TMPDIR'), '/tmp'].filter(Boolean))]
  for (const base of bases) {
    let roots = []
    try {
      roots = (await $.fs.list(base)).filter((x) => x.kind === 'dir' && /^claude-\d*$/.test(x.name))
    } catch {}
    for (const root of roots) {
      let projects = []
      try {
        projects = (await $.fs.list(`${base}/${root.name}`)).filter((x) => x.kind === 'dir')
      } catch {}
      for (const p of projects) {
        const dir = `${base}/${root.name}/${p.name}/${sid}/tasks`
        if (await $.fs.exists(dir).catch(() => false)) return (tasksDirOf = { sid, dir }).dir
      }
    }
  }
  return null
}
const outputs = async ($, dir) => {
  try {
    return (await $.fs.list(dir)).filter((x) => x.kind === 'file' && x.name.endsWith('.output'))
  } catch {
    return []
  }
}

/** Runs the call (`run`), posting its output so far while it runs; resolves to the call's result. */
async function withLiveOutput($, e, id, args, run) {
  const ms = Number(await $.env.get('OPTCHAT_TOOL_POLL_MS')) || 1000
  // The command started a moment ago at most: the files there already are other commands' (background tasks).
  const dir = await tasksDir($).catch(() => null)
  const before = new Set(dir ? (await outputs($, dir)).map((x) => x.name) : [])
  let done = false
  let inflight = Promise.resolve()
  let mine = null
  let size = -1
  const loop = (async () => {
    while (!done) {
      await new Promise((r) => setTimeout(r, ms))
      if (done) break
      const d = dir ?? (await tasksDir($).catch(() => null))
      if (!d) continue
      const files = await outputs($, d)
      if (!mine) {
        const f = files.find((x) => !before.has(x.name) && !claimed.has(`${d}/${x.name}`))
        if (!f) continue
        mine = `${d}/${f.name}`
        claimed.add(mine)
      }
      const st = files.find((x) => `${d}/${x.name}` === mine)
      if (!st || typeof st.size !== 'number' || st.size === size) continue
      size = st.size
      let output
      if (size > LIVE_MAX_BYTES) output = `[${size} bytes of output so far]`
      else {
        const text = await $.fs.read(mine).catch(() => null)
        if (typeof text !== 'string' || !text) continue
        output = text.length > 4000 ? '…' + text.slice(-4000) : text
      }
      if (done) break
      inflight = post($, '/event', { type: 'tool', phase: 'running', id, name: e.tool, input: args, output })
      await inflight
    }
  })().catch(() => {})
  try {
    return await run()
  } finally {
    done = true
    if (mine) claimed.delete(mine)
    await inflight
    void loop
  }
}

const THINK_MS = 250
let viewShown = false
// The main loop's step posts (thinking, the answer so far) still on their way: a tool's row waits for them, so the
// app shows a step's text before the tool call that followed it, whole (not cut where the call arrived).
let stepPosts = Promise.resolve()
export function register(on) {
  on('tool.list', async ($, e, next) => {
    const listed = await next(e)
    if (listed.value === undefined) return listed
    const have = new Set(listed.value.map((t) => t.name))
    return { value: [...listed.value, ...MEMORY_TOOLS.filter((t) => !have.has(t.name)).map((t) => ({ ...t, mcp: false }))] }
  })

  on('tool.call', async ($, e, next) => {
    const { tool, tool_use_id, consent, ...args } = e
    const id = tool_use_id || `${tool}-${Date.now()}`
    if (!e.agentId) {
      await stepPosts
      await post($, '/event', { type: 'tool', phase: 'running', id, name: tool, input: args })
    }
    let r
    if (MEMORY_TOOL_NAMES.has(tool)) {
      try {
        const a = await engine($, 'POST', '/tool', { name: tool, arguments: args })
        r = a.json.isError ? { deny: a.json.text } : { result: a.json.text }
      } catch (err) {
        r = { deny: `OptChat memory unavailable: ${err}` }
      }
    } else if (!e.agentId && tool === 'Bash' && args.run_in_background !== true) {
      r = await withLiveOutput($, e, id, args, () => next(e))
    } else {
      r = await next(e)
    }
    if (!e.agentId) {
      const failed = r.deny !== undefined || r.isError === true
      const images = failed ? [] : toolImages(r.result)
      await post($, '/event', { type: 'tool', phase: 'done', id, name: tool, input: args, output: short(r.deny ?? r.text ?? r.result), isError: failed, ...(images.length ? { images } : {}) })
    }
    return r
  })

  on('tool.describe', async ($, e, next) => {
    const r = await next(e)
    const text = (await $.env.get('OPTCHAT_SHORT_TOOLS')) !== '0' && TOOL_TEXT[e.tool]
    return text ? { ...r, description: text } : r
  })

  // The system prompt is OptChat's only: every core section goes, one of ours stays.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    try {
      const text = await systemPrompt($)
      if (text) return { sections: [{ id: 'optchat:prompt', text, scope: 'session' }] }
    } catch (err) {
      await log($, { ev: 'prompt.error', err: String(err) })
    }
    return r
  })

  on('prompt.context', async ($, e, next) => ((await stripOn($)) ? { blocks: [] } : next(e)))

  on('prompt.attachment', async ($, e, next) => {
    if (!(await stripOn($))) return next(e)
    const r = await next(e)
    // Kept: what the person sent or pointed at (a prompt queued into a running turn, a mentioned or edited file).
    return /queued|command|mention|file|edited|selection/i.test(e.type || '') ? r : { text: null }
  })

  // A new session's first prompt has no compaction before it: the turn context (the view, then the previous exchange
  // from the memory's log) goes in front of it, as text. An older daemon sends the view alone. A session the SDK
  // runtime resumed (DINOBOT_CC_RESUMED) goes on from its last compaction, which holds the turn context already; but
  // the text its last turn was cut off at is in no transcript, only in the memory (`cutOff`): it gets it once more.
  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    if (!viewShown && (await Promise.resolve($.env.get('DINOBOT_CC_RESUMED')).catch(() => '')) === '1') {
      const v = await engine($, 'GET', '/view').catch(() => null)
      if (!v?.json.cutOff) viewShown = true
    }
    const inbox = e.origin && e.origin.kind === 'plugin' && e.origin.name === 'optchat-inbox'
    // 'sdk': a message the daemon's SDK runtime sent (server/cc/sdk-runtime.ts), as typed text is on the TUI.
    if (viewShown || (e.origin && e.origin.kind !== 'composer' && e.origin.kind !== 'sdk' && !inbox)) return next(e)
    viewShown = true
    try {
      const v = await engine($, 'GET', '/view?settle=20000')
      if (v.status === 200 && v.json.total > 0) {
        const context = typeof v.json.context === 'string' ? v.json.context : v.json.view
        await log($, { ev: 'first-prompt-view', bytes: v.json.bytes, previousExchange: !!v.json.previous })
        shownPrefix = context + '\n\n'
        return next({ ...e, text: shownPrefix + e.text })
      }
    } catch (err) {
      await log($, { ev: 'first-prompt-view.error', err: String(err) })
    }
    return next(e)
  })

  // The step's thinking goes to the engine as it streams (the whole block so far, at most every THINK_MS, and once
  // more when the block ends), then its answer. Empty thinking (Claude Code asked for none shown) sends nothing.
  // The answer streams the same way (`partial`: the answer so far, trimmed) while it is one text block; the step's
  // whole answer goes when it ends. A tool call that starts sends the answer so far at once (what is left of the text
  // block, which came before the call), so the tool's row never lands inside it.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    const thinking = new Map() // block index -> { text, sent, at }
    let chain = Promise.resolve()
    const answer = { index: null, text: '', sent: '', at: Date.now(), off: false }
    const flushAnswer = () => {
      const text = answer.text.trim()
      if (answer.off || !text || text === answer.sent) return
      answer.sent = text
      answer.at = Date.now()
      chain = chain.then(() => post($, '/event', { type: 'step', answer: text, partial: true }))
      stepPosts = chain
    }
    const flush = (index) => {
      const b = thinking.get(index)
      if (!b || b.sent === b.text.length || !b.text.trim()) return
      b.sent = b.text.length
      b.at = Date.now()
      const body = { type: 'thinking', block: `${e.turnId}:${e.index}:${index}`, text: b.text }
      chain = chain.then(() => post($, '/event', body))
      stepPosts = chain
    }
    const it = next(e)
    let result
    let done = false
    try {
      for (;;) {
        const step = await it.next()
        if (step.done) {
          done = true
          result = step.value
          break
        }
        const c = step.value
        if (c && c.kind === 'thinking' && typeof c.text === 'string') {
          const b = thinking.get(c.index) ?? { text: '', sent: 0, at: Date.now() }
          b.text += c.text
          thinking.set(c.index, b)
          if (Date.now() - b.at >= THINK_MS) flush(c.index)
        } else if (c && c.kind === 'text' && typeof c.text === 'string') {
          for (const i of thinking.keys()) flush(i)
          // A second text block: how the step joins them is Claude Code's, so the rest waits for the whole answer.
          if (answer.index !== null && answer.index !== c.index) answer.off = true
          answer.index = c.index
          answer.text += c.text
          if (Date.now() - answer.at >= THINK_MS) flushAnswer()
        } else if (c && c.kind !== 'engine') {
          for (const i of thinking.keys()) flush(i)
          // The text block ended before this call: its tail goes now, ahead of the tool's row (tool.call waits on it).
          if (c.kind === 'tool') flushAnswer()
        }
        yield c
      }
    } finally {
      // Left mid-stream (the chain above stopped reading): the step beneath is closed as yield* would.
      if (!done) await it.return?.()
    }
    for (const i of thinking.keys()) flush(i)
    await chain
    if (result.answer && result.answer.trim()) await post($, '/event', { type: 'step', answer: answer.sent ? result.answer.trim() : result.answer })
    return result
  })

  on('session.compact', async ($, e, next) => {
    await log($, { ev: 'session.compact', trigger: e.trigger, agentId: e.agentId ?? null, inMessages: e.messages.length })
    if (e.agentId) return next(e)
    if (e.trigger === 'precompute') return { skip: 'OptChat owns compaction' }
    viewShown = true
    if (carried === null) resumed = (await Promise.resolve($.env.get('DINOBOT_CC_RESUMED')).catch(() => '')) === '1'
    try {
      // `auto` fires mid-turn (context full): log what the turn did so far, then hand back the fresh view and the
      // turn's own prompt, so the turn goes on from its summaries. The turn-end compaction skips what is logged here.
      const midTurn = e.trigger === 'auto'
      let prompt = midTurn ? [...e.messages].reverse().find((m) => m.role === 'user' && !(m.toolResults || []).length && (m.handle || m.text)) : null
      // A new session's first prompt carries the old view in front of it: hand back only the prompt.
      if (prompt && (prompt.text || '').startsWith('<chat>')) {
        const rest = afterView(prompt.text)
        prompt = rest ? { role: 'user', text: rest, toolUses: [] } : null
      }
      const entries = toEntries(e.messages)
      const a = await engine($, 'POST', '/append', { messages: entries })
      await log($, { ev: 'logged', ids: a.json.ids, kinds: entries.map((x) => x.kind) })
      let v
      for (let k = 0; k < 30; k++) {
        v = await engine($, 'GET', '/view?settle=20000')
        if (v.status === 200) break
        $.ui.log('optchat: waiting for summaries (' + v.json.pending + ' pending)')
      }
      if (v.status !== 200) return { skip: 'OptChat summaries are not ready' }
      // The previous exchange from the memory's log, the turn just logged (the daemon's turn context; pi-optchat
      // previous-exchange.ts): the same one every engine's next turn gets.
      const ex = midTurn ? null : v.json.previous || null
      await log($, { ev: 'view', bytes: v.json.bytes, total: v.json.total, midTurn, previousExchange: !!ex })
      // The previous exchange goes after </chat>, so the view comes first.
      const messages =
        midTurn && prompt
          ? [{ role: 'user', text: v.json.view, toolUses: [] }, { role: 'assistant', text: '(Context was full mid-turn: my steps so far are in the view above; continuing.)', toolUses: [] }, prompt]
          : ex
            ? [{ role: 'user', text: v.json.view + '\n\n' + ex.requests.join('\n\n'), toolUses: [] }, { role: 'assistant', text: ex.answer, toolUses: [] }]
            : [{ role: 'user', text: v.json.view, toolUses: [] }]
      carried = messages.length
      return { messages }
    } catch (err) {
      await log($, { ev: 'compact.error', err: String(err) })
      return { skip: 'OptChat memory unavailable: ' + err }
    }
  })
}
