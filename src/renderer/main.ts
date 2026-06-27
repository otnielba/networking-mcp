import type { DashboardApi, DashboardStatus, LogRow } from '../preload'

declare global {
  interface Window {
    dashboard: DashboardApi
  }
}

const api = window.dashboard
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const SESSION_LABEL: Record<DashboardStatus['session'], string> = {
  connected: 'Networking — connected',
  'awaiting-login': 'Networking — waiting for login…',
  'not-launched': 'Networking — not connected'
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** A compact one-line summary of a log row's fields (drops noise). */
function fmtFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join('  ')
}

async function refreshStatus(): Promise<void> {
  try {
    const s = await api.getStatus()
    $('dot').className = `dot ${s.session}`
    $('session').textContent = SESSION_LABEL[s.session]
    $('endpoint').textContent = `MCP ${s.mcp} · v${s.version}`
    $('counts').textContent = `${s.cacheCount} cached read${s.cacheCount === 1 ? '' : 's'} · ${s.logCount} logged event${s.logCount === 1 ? '' : 's'} — all stored locally`
  } catch {
    /* main not ready yet */
  }
}

let lastRows: LogRow[] = []

function render(): void {
  const term = ($('filter') as HTMLInputElement).value.trim().toLowerCase()
  const rows = term
    ? lastRows.filter((r) => r.event.toLowerCase().includes(term) || fmtFields(r.fields).toLowerCase().includes(term))
    : lastRows
  const tbody = $('rows')
  tbody.innerHTML = ''
  for (const r of rows) {
    const tr = document.createElement('tr')
    const time = document.createElement('td')
    time.className = 'time'
    time.textContent = fmtTime(r.ts)
    const ev = document.createElement('td')
    ev.innerHTML = `<span class="event-tag">${escapeHtml(r.event)}</span>`
    const fields = document.createElement('td')
    fields.className = 'fields'
    fields.textContent = fmtFields(r.fields)
    tr.append(time, ev, fields)
    tbody.append(tr)
  }
  ;($('empty') as HTMLElement).hidden = rows.length > 0
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
}

async function refreshLogs(): Promise<void> {
  try {
    lastRows = await api.getLogs(300)
    render()
    $('updated').textContent = `updated ${fmtTime(Date.now())}`
  } catch {
    /* ignore */
  }
}

$('btn-networking').addEventListener('click', () => void api.connectNetworking())
$('btn-claude').addEventListener('click', () => void api.connectClaude())
$('filter').addEventListener('input', render)

void refreshStatus()
void refreshLogs()
setInterval(() => void refreshStatus(), 2000)
setInterval(() => void refreshLogs(), 2000)
