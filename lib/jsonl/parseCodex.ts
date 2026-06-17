import type {
  EventDetail,
  ParseOptions,
  ParseResult,
  RawPreservedRecord,
  TranscriptEvent,
  TranscriptImage,
} from './types'

interface ParsedLine {
  lineNumber: number
  rawLine: string
  record?: any
  error?: string
}

interface RenderedCodexContent {
  body: string
  chips: string[]
  details: EventDetail[]
  images: TranscriptImage[]
}

const CODEX_TOP_LEVEL_TYPES = new Set(['session_meta', 'event_msg', 'response_item', 'turn_context'])
const LOW_VALUE_EVENT_MSG_TYPES = new Set(['task_started', 'token_count', 'task_complete'])
const LOW_VALUE_RESPONSE_ITEM_TYPES = new Set(['reasoning'])

export function looksLikeCodexJsonl(input: string): boolean {
  let inspected = 0

  for (const rawLine of input.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    inspected += 1

    try {
      if (isCodexRecord(JSON.parse(rawLine))) return true
    } catch {
      // Keep scanning a few lines; invalid JSON is handled by the parser.
    }

    if (inspected >= 20) break
  }

  return false
}

export function parseCodexJsonl(input: string, _options: ParseOptions = {}): ParseResult {
  const parsedLines = parseLines(input)
  const events: TranscriptEvent[] = []
  const rawRecords: RawPreservedRecord[] = []
  const warnings: string[] = []
  let session: ParseResult['session']

  const hasUiMessages = parsedLines.some((line) => {
    const payloadType = line.record?.payload?.type
    return line.record?.type === 'event_msg' && (payloadType === 'user_message' || payloadType === 'agent_message')
  })

  parsedLines.forEach((parsed) => {
    if (!parsed.record) {
      rawRecords.push({
        lineNumber: parsed.lineNumber,
        recordType: 'invalid-json',
        reason: parsed.error || 'Invalid JSON line',
        raw: parsed.rawLine,
      })
      return
    }

    const record = parsed.record
    session = mergeSession(session, extractCodexSession(record))
    const event = recordToEvent(record, parsed.lineNumber, hasUiMessages)

    if (event) {
      events.push(event)
      return
    }

    rawRecords.push({
      lineNumber: parsed.lineNumber,
      recordType: codexRecordType(record),
      reason: hiddenMetadataReason(record, hasUiMessages) || 'Unknown Codex record type preserved raw',
      raw: record,
    })
  })

  const validRecords = parsedLines.filter((line) => line.record).length
  const totalRecords = parsedLines.length

  return {
    format: 'codex',
    events,
    rawRecords,
    sidecars: [],
    warnings,
    stats: {
      totalRecords,
      validRecords,
      invalidRecords: totalRecords - validRecords,
      accountedRecords: events.length + rawRecords.length,
      visibleEvents: events.length,
      hiddenMetadataRecords: rawRecords.filter((record) => record.reason.startsWith('Low-value Codex metadata')).length,
      rawPreservedRecords: rawRecords.length,
      missingSidecars: 0,
      resolvedSidecars: 0,
    },
    session,
  }
}

function parseLines(input: string): ParsedLine[] {
  return input
    .split(/\r?\n/)
    .map((rawLine, index) => ({ rawLine, lineNumber: index + 1 }))
    .filter((line) => line.rawLine.trim().length > 0)
    .map((line) => {
      try {
        return { ...line, record: JSON.parse(line.rawLine) }
      } catch (error) {
        return {
          ...line,
          error: error instanceof Error ? error.message : 'Invalid JSON',
        }
      }
    })
}

function isCodexRecord(record: any): boolean {
  if (!record || typeof record !== 'object') return false
  if (!CODEX_TOP_LEVEL_TYPES.has(record.type)) return false
  if (record.type === 'session_meta' || record.type === 'turn_context') return !!record.payload
  return !!record.payload?.type
}

function extractCodexSession(record: any): ParseResult['session'] | undefined {
  const payload = record.payload
  if (!payload || typeof payload !== 'object') return undefined

  if (record.type === 'session_meta') {
    return {
      sessionId: stringOrUndefined(payload.id),
      cwd: stringOrUndefined(payload.cwd),
      cliVersion: stringOrUndefined(payload.cli_version),
      source: stringOrUndefined(payload.source),
      originator: stringOrUndefined(payload.originator),
      model: stringOrUndefined(payload.model),
    }
  }

  if (record.type === 'turn_context') {
    return {
      cwd: stringOrUndefined(payload.cwd),
      model: stringOrUndefined(payload.model),
      source: stringOrUndefined(payload.thread_source),
    }
  }

  return undefined
}

function mergeSession(
  current: ParseResult['session'] | undefined,
  incoming: ParseResult['session'] | undefined,
): ParseResult['session'] | undefined {
  if (!incoming) return current

  return {
    sessionId: current?.sessionId ?? incoming.sessionId,
    gitBranch: current?.gitBranch ?? incoming.gitBranch,
    cwd: current?.cwd ?? incoming.cwd,
    cliVersion: current?.cliVersion ?? incoming.cliVersion,
    source: current?.source ?? incoming.source,
    model: current?.model ?? incoming.model,
    originator: current?.originator ?? incoming.originator,
  }
}

function recordToEvent(record: any, lineNumber: number, hasUiMessages: boolean): TranscriptEvent | null {
  const payload = record.payload
  const base = codexBase(record, lineNumber)

  if (record.type === 'session_meta') {
    return {
      ...base,
      role: 'metadata',
      title: 'Session metadata',
      body: [
        payload.id ? `Session: ${payload.id}` : '',
        payload.cwd ? `Working Directory: ${payload.cwd}` : '',
        payload.cli_version ? `Codex CLI: ${payload.cli_version}` : '',
        payload.originator ? `Originator: ${payload.originator}` : '',
        payload.source ? `Source: ${payload.source}` : '',
        payload.model_provider ? `Model provider: ${payload.model_provider}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      chips: unique(['codex', payload.source, payload.originator, payload.cli_version].map(stringOrUndefined)),
      details: [rawDetail('Raw session metadata', record)],
      isCollapsedByDefault: true,
    }
  }

  if (record.type === 'event_msg') {
    return eventMessageToEvent(record, lineNumber)
  }

  if (record.type === 'response_item') {
    return responseItemToEvent(record, lineNumber, hasUiMessages)
  }

  return null
}

function eventMessageToEvent(record: any, lineNumber: number): TranscriptEvent | null {
  const payload = record.payload || {}
  const base = codexBase(record, lineNumber)

  if (payload.type === 'user_message') {
    const rendered = renderUserEventMessage(payload)
    return {
      ...base,
      role: 'user',
      title: 'User',
      body: rendered.body || emptyMessageText('user'),
      chips: rendered.chips,
      details: [...rendered.details, rawDetail('Raw user event', record)],
      images: rendered.images,
    }
  }

  if (payload.type === 'agent_message') {
    return {
      ...base,
      role: 'assistant',
      title: 'Assistant',
      body: String(payload.message || emptyMessageText('assistant')),
      chips: unique(['agent_message', payload.phase].map(stringOrUndefined)),
      details: [rawDetail('Raw assistant event', record)],
    }
  }

  if (payload.type === 'patch_apply_end') {
    return {
      ...base,
      role: 'progress',
      title: 'Patch applied',
      body: renderPatchApplyEnd(payload),
      chips: unique(['apply_patch', payload.status, payload.success === false ? 'failed' : 'completed'].map(stringOrUndefined)),
      details: [
        ...(payload.changes ? [{ label: 'Patch changes', content: stringifySafe(redactLargeFields(payload.changes)), language: 'json' }] : []),
        rawDetail('Raw patch event', record),
      ],
      isCollapsedByDefault: false,
    }
  }

  if (payload.type === 'turn_aborted') {
    return {
      ...base,
      role: 'system',
      title: 'Turn aborted',
      body: [
        `Reason: ${payload.reason || 'unknown'}`,
        typeof payload.duration_ms === 'number' ? `Duration: ${formatDurationMs(payload.duration_ms)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      chips: unique(['turn_aborted', payload.reason].map(stringOrUndefined)),
      details: [rawDetail('Raw turn event', record)],
      isCollapsedByDefault: true,
    }
  }

  return null
}

function responseItemToEvent(record: any, lineNumber: number, hasUiMessages: boolean): TranscriptEvent | null {
  const payload = record.payload || {}
  const base = codexBase(record, lineNumber)

  if (payload.type === 'message') {
    if (payload.role === 'developer') return null
    if (hasUiMessages && (payload.role === 'user' || payload.role === 'assistant')) return null

    const rendered = renderCodexMessageContent(payload.content)
    const role = payload.role === 'user' || payload.role === 'assistant' || payload.role === 'system' ? payload.role : 'unknown'
    return {
      ...base,
      role,
      title: role === 'assistant' ? 'Assistant' : role === 'user' ? 'User' : 'System',
      body: rendered.body || emptyMessageText(role),
      chips: unique([payload.role, payload.phase, ...rendered.chips].map(stringOrUndefined)),
      details: [...rendered.details, rawDetail('Raw message item', record)],
      images: rendered.images,
      isCollapsedByDefault: role === 'system',
    }
  }

  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    return renderToolCallEvent(record, lineNumber)
  }

  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    return renderToolOutputEvent(record, lineNumber)
  }

  return null
}

function renderToolCallEvent(record: any, lineNumber: number): TranscriptEvent {
  const payload = record.payload || {}
  const toolName = String(payload.name || 'tool')
  const input = payload.arguments ?? payload.input ?? ''
  const formatted = formatToolInput(input)

  return {
    ...codexBase(record, lineNumber),
    role: 'assistant',
    title: `Tool call: ${toolName}`,
    body: [`Tool call: ${toolName}`, formatted.content ? fenced(formatted.language, formatted.content) : 'No tool input recorded.']
      .filter(Boolean)
      .join('\n\n'),
    chips: unique([toolName, payload.type].map(stringOrUndefined)),
    details: [
      ...(payload.call_id ? [{ label: 'Call ID', content: String(payload.call_id) }] : []),
      ...(formatted.content ? [{ label: 'Tool input', content: formatted.content, language: formatted.language }] : []),
      rawDetail('Raw tool call', record),
    ],
  }
}

function renderToolOutputEvent(record: any, lineNumber: number): TranscriptEvent {
  const payload = record.payload || {}
  const output = typeof payload.output === 'string' ? payload.output : stringifySafe(payload.output ?? '')

  return {
    ...codexBase(record, lineNumber),
    role: 'progress',
    title: 'Tool output',
    body: output || 'Tool output recorded.',
    chips: unique(['tool_output', payload.type, payload.call_id].map(stringOrUndefined)),
    details: [
      ...(payload.call_id ? [{ label: 'Call ID', content: String(payload.call_id) }] : []),
      rawDetail('Raw tool output', record),
    ],
  }
}

function renderUserEventMessage(payload: any): RenderedCodexContent {
  const chunks = [typeof payload.message === 'string' ? payload.message : '']
  const chips: string[] = ['user_message']
  const details: EventDetail[] = []
  const images: TranscriptImage[] = []

  if (Array.isArray(payload.text_elements) && payload.text_elements.length > 0) {
    const rendered = renderCodexMessageContent(payload.text_elements)
    if (rendered.body) chunks.push(rendered.body)
    chips.push(...rendered.chips)
    details.push(...rendered.details)
    images.push(...rendered.images)
  }

  if (Array.isArray(payload.images) && payload.images.length > 0) {
    chips.push(`${payload.images.length} image${payload.images.length === 1 ? '' : 's'}`)
    details.push({ label: 'Images', content: stringifySafe(redactLargeFields(payload.images)), language: 'json' })
  }

  if (Array.isArray(payload.local_images) && payload.local_images.length > 0) {
    chips.push(`${payload.local_images.length} local image${payload.local_images.length === 1 ? '' : 's'}`)
    details.push({ label: 'Local images', content: stringifySafe(redactLargeFields(payload.local_images)), language: 'json' })
  }

  return {
    body: cleanMarkdown(chunks.filter(Boolean).join('\n\n')),
    chips: unique(chips),
    details,
    images,
  }
}

function renderCodexMessageContent(content: unknown): RenderedCodexContent {
  const chunks: string[] = []
  const chips: string[] = []
  const details: EventDetail[] = []
  const images: TranscriptImage[] = []

  if (Array.isArray(content)) {
    content.forEach((block) => {
      const rendered = renderCodexBlock(block)
      if (rendered.body) chunks.push(rendered.body)
      chips.push(...rendered.chips)
      details.push(...rendered.details)
      images.push(...rendered.images)
    })
  } else if (typeof content === 'string') {
    chunks.push(content)
  } else if (content && typeof content === 'object') {
    chunks.push(fenced('json', stringifySafe(redactLargeFields(content))))
  }

  return {
    body: cleanMarkdown(chunks.join('\n\n')),
    chips: unique(chips),
    details,
    images,
  }
}

function renderCodexBlock(block: any): RenderedCodexContent {
  if (typeof block === 'string') {
    return { body: block, chips: [], details: [], images: [] }
  }

  if (!block || typeof block !== 'object') {
    return { body: String(block ?? ''), chips: [], details: [], images: [] }
  }

  if (block.type === 'input_text' || block.type === 'output_text' || block.type === 'text') {
    return { body: String(block.text || ''), chips: [], details: [], images: [] }
  }

  const image = extractBase64Image(block)
  if (image) {
    return {
      body: '',
      chips: ['image'],
      details: [{ label: 'Image metadata', content: stringifySafe(redactLargeFields(block)), language: 'json' }],
      images: [image],
    }
  }

  if (String(block.type || '').includes('image')) {
    return {
      body: `[Image: ${block.type || 'image'}]`,
      chips: ['image'],
      details: [{ label: 'Image metadata', content: stringifySafe(redactLargeFields(block)), language: 'json' }],
      images: [],
    }
  }

  return {
    body: fenced('json', stringifySafe(redactLargeFields(block))),
    chips: [String(block.type || 'content')],
    details: [{ label: 'Unknown content block', content: stringifySafe(redactLargeFields(block)), language: 'json' }],
    images: [],
  }
}

function renderPatchApplyEnd(payload: any): string {
  const chunks: string[] = []
  const status = payload.success === false ? 'Patch failed.' : 'Patch applied.'
  chunks.push(status)

  if (typeof payload.stdout === 'string' && payload.stdout.trim()) {
    chunks.push(payload.stdout.trim())
  }

  if (typeof payload.stderr === 'string' && payload.stderr.trim()) {
    chunks.push(`Error output:\n${payload.stderr.trim()}`)
  }

  const changedFiles = payload.changes && typeof payload.changes === 'object'
    ? Object.entries(payload.changes).map(([filePath, change]: [string, any]) => {
        const type = change && typeof change === 'object' && change.type ? ` (${change.type})` : ''
        return `- ${filePath}${type}`
      })
    : []

  if (changedFiles.length > 0) {
    chunks.push(['Changed files:', ...changedFiles].join('\n'))
  }

  return chunks.join('\n\n')
}

function formatToolInput(input: unknown): { content: string; language?: string } {
  if (typeof input === 'string') {
    const parsed = parseJsonString(input)
    if (parsed !== undefined) return { content: stringifySafe(redactLargeFields(parsed)), language: 'json' }
    return { content: input, language: input.trimStart().startsWith('*** Begin Patch') ? 'diff' : undefined }
  }

  if (input && typeof input === 'object') {
    return { content: stringifySafe(redactLargeFields(input)), language: 'json' }
  }

  return { content: input == null ? '' : String(input) }
}

function hiddenMetadataReason(record: any, hasUiMessages: boolean): string | undefined {
  const payloadType = record.payload?.type

  if (record.type === 'turn_context') return 'Low-value Codex metadata kept for full export'
  if (record.type === 'event_msg' && LOW_VALUE_EVENT_MSG_TYPES.has(payloadType)) {
    return 'Low-value Codex metadata kept for full export'
  }

  if (record.type === 'response_item') {
    if (LOW_VALUE_RESPONSE_ITEM_TYPES.has(payloadType)) return 'Low-value Codex metadata kept for full export'
    if (payloadType === 'message' && (record.payload?.role === 'developer' || hasUiMessages)) {
      return 'Low-value Codex metadata kept for full export'
    }
  }

  return undefined
}

function codexBase(record: any, lineNumber: number): Omit<TranscriptEvent, 'role' | 'title' | 'body' | 'chips' | 'details'> {
  const payload = record.payload || {}

  return {
    id: [
      record.type || 'codex',
      payload.type,
      payload.call_id || payload.turn_id || payload.id,
      lineNumber,
    ]
      .filter(Boolean)
      .map(String)
      .join('-'),
    lineNumber,
    recordType: codexRecordType(record),
    timestamp: record.timestamp || payload.timestamp,
    sessionId: payload.id,
    raw: record,
    images: [],
  }
}

function codexRecordType(record: any): string {
  return [record.type || 'unknown', record.payload?.type].filter(Boolean).join(':')
}

function rawDetail(label: string, value: unknown): EventDetail {
  return { label, content: stringifySafe(redactLargeFields(value)), language: 'json' }
}

function parseJsonString(value: string): unknown | undefined {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function extractBase64Image(block: any): TranscriptImage | null {
  if (!block || typeof block !== 'object') return null

  const source = block.source || block.image || block.input_image || block
  const data = source.data || source.image_data || source.base64
  if (typeof data !== 'string' || data.length === 0) return null

  const mediaType = source.media_type || source.mediaType || source.mime_type || 'image'
  return { mediaType, data }
}

function fenced(language: string | undefined, content: string): string {
  return ['```' + (language || ''), content, '```'].join('\n')
}

function formatDurationMs(value: number): string {
  if (value < 1000) return `${value}ms`
  return `${(value / 1000).toFixed(1)}s`
}

function emptyMessageText(type: string): string {
  return `${type} message with no displayable content. Raw details are preserved.`
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > 0 ? value : undefined
}

function redactLargeFields(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length > 4000) return `[large string omitted: ${value.length} chars]`
    return value
  }

  if (Array.isArray(value)) return value.map(redactLargeFields)
  if (!value || typeof value !== 'object') return value

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => {
      if (typeof child === 'string') {
        const lowerKey = key.toLowerCase()
        if ((lowerKey.includes('encrypted') || lowerKey.includes('base64') || lowerKey === 'data') && child.length > 120) {
          return [key, `[large string omitted: ${child.length} chars]`]
        }
      }
      return [key, redactLargeFields(child)]
    }),
  )
}

function stringifySafe(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function cleanMarkdown(value: string): string {
  return value.replace(/\n{3,}/g, '\n\n').trim()
}

function unique(values: Array<string | undefined>): string[] {
  return Array.from(new Set(values.filter(Boolean) as string[]))
}
