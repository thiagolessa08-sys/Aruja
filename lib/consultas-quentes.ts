// Registro das consultas LENTAS que o painel faz ao agente (>3s), para o warmup reexecutá-las
// em segundo plano (lib/warmup.ts). Assim qualquer tela passa a abrir com o banco "quente" e
// o resultado já no cache de consultas (lib/agent.ts), sem precisar listar tela por tela.
// Persiste em arquivo (Volume do Railway, se houver) para sobreviver a deploy/restart.
import { promises as fs } from 'fs'
import path from 'path'

export interface ConsultaQuente { sql: string; limit: number; ms: number; visto: number }

const LIMITE_LENTA_MS = 3000
const MAX_REGISTRO = 150
const registro = new Map<string, ConsultaQuente>()
let carregado = false
let gravando: ReturnType<typeof setTimeout> | null = null

const chave = (sql: string, limit: number) => `${limit}|${sql.replace(/\s+/g, ' ').trim()}`

function arquivo(): string {
  const dir = process.env.ACCESS_LOG_DIR
    || (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'logs') : path.join(process.cwd(), 'logs'))
  return path.join(dir, 'consultas-quentes.json')
}

// Só leituras genéricas; busca digitada pelo usuário (LIKE '%...%') não vale reaquecer.
function elegivel(sql: string): boolean {
  const s = sql.trim()
  return /^(select|with)\b/i.test(s) && !/like\s+'%/i.test(s)
}

export function registrarConsulta(sql: string, limit: number, ms: number) {
  if (ms < LIMITE_LENTA_MS || !elegivel(sql)) return
  const k = chave(sql, limit)
  const ant = registro.get(k)
  registro.set(k, { sql, limit, ms: Math.max(ms, ant?.ms ?? 0), visto: Date.now() })
  if (registro.size > MAX_REGISTRO) {
    const maisAntiga = Array.from(registro.entries()).sort((a, b) => a[1].visto - b[1].visto)[0]
    if (maisAntiga) registro.delete(maisAntiga[0])
  }
  agendarGravacao()
}

function agendarGravacao() {
  if (gravando) return
  gravando = setTimeout(async () => {
    gravando = null
    try {
      await fs.mkdir(path.dirname(arquivo()), { recursive: true })
      await fs.writeFile(arquivo(), JSON.stringify(Array.from(registro.values())), 'utf8')
    } catch { /* best-effort */ }
  }, 30_000)
}

export async function carregarConsultasQuentes() {
  if (carregado) return
  carregado = true
  try {
    const lista = JSON.parse(await fs.readFile(arquivo(), 'utf8')) as ConsultaQuente[]
    for (const c of lista) {
      if (c && typeof c.sql === 'string' && elegivel(c.sql)) registro.set(chave(c.sql, c.limit), c)
    }
  } catch { /* sem arquivo ainda */ }
}

// Mais lentas primeiro: são as que mais doem para o usuário quando o banco está frio.
export function listarConsultasQuentes(): ConsultaQuente[] {
  return Array.from(registro.values()).sort((a, b) => b.ms - a.ms)
}
