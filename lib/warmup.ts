import { serieTributo, rankingTributos, bucketsIptu, arrecadadoIptuMes, qtdImoveisIptu, formaPagamentoIptu, dataAtualizacaoIptu, serieMensalIptu, isentoIptu } from '@/lib/tributo-engine'
import { bairrosIptu, rankingIptu, resumoIptu } from '@/lib/iptu-agg'
import { resumoDivida } from '@/lib/divida-engine'
import { resumoCobranca } from '@/lib/cobranca-engine'
import { contribuinteBase, contribuinteEstoque, devedoresPorSetor, vinculosContribuinte, scoreContribuinte, dataAtualizacaoContribuinte } from '@/lib/contribuinte-filtros'
import { invalidate } from '@/lib/cache'
import { agentQuery, idadeCacheConsulta } from '@/lib/agent'
import { carregarConsultasQuentes, listarConsultasQuentes } from '@/lib/consultas-quentes'
import type { GrupoTributo } from '@/lib/tributos'

const GRUPOS: GrupoTributo[] = ['iptu', 'itbi', 'isscc', 'iss', 'tfe', 'tfhs', 'outros']

// Roda as consultas pesadas SEQUENCIALMENTE para não sobrecarregar o túnel/agente.
// Cada falha é engolida — warmup é best-effort. IPTU primeiro (tela mais pesada/acessada).
async function runAll() {
  const anoAtual = new Date().getFullYear()

  // --- IPTU: Visão Geral ---
  try { await bucketsIptu() } catch { /* ignora */ }
  try { await arrecadadoIptuMes(new Date().getMonth() + 1) } catch { /* ignora */ } // arrecadado YTD
  try { await dataAtualizacaoIptu() } catch { /* ignora */ }
  try { await isentoIptu(anoAtual) } catch { /* ignora */ } // isento oficial (tb_extr_isencoes)
  try { await isentoIptu(anoAtual - 1) } catch { /* ignora */ }
  try { await serieMensalIptu(anoAtual) } catch { /* ignora */ }
  try { await serieMensalIptu(anoAtual - 1) } catch { /* ignora */ }
  try { await qtdImoveisIptu() } catch { /* ignora */ }
  try { await formaPagamentoIptu() } catch { /* ignora */ }

  // --- IPTU: seções pesadas do ano atual (Resumo, Bairros, Rankings) ---
  try { await resumoIptu({ ano: anoAtual, bairro: null }) } catch { /* ignora */ }
  try { await bairrosIptu({ ano: anoAtual, espolio: false, semNumero: false, bairro: null }) } catch { /* ignora */ }
  for (const tipo of ['imovel', 'proprietario'] as const) {
    for (const met of ['lancado', 'arrecadado', 'emAberto', 'inadimplencia'] as const) {
      try { await rankingIptu(tipo, anoAtual, met, null) } catch { /* ignora */ }
    }
  }

  // --- Contribuintes: filtros padrão da tela (sem filtro e ano atual) ---
  try { await contribuinteBase() } catch { /* ignora */ }
  try { await dataAtualizacaoContribuinte() } catch { /* ignora */ }
  // Score (junta parcelas x guias: a consulta mais pesada da tela) — o card de graficos espera por ele.
  for (const p of ['', 'F', 'J'] as const) {
    try { await scoreContribuinte(p) } catch { /* ignora */ }
  }
  for (const ano of ['', anoAtual] as const) {
    const f = { ano, pessoa: '' as const, mes: '' as const }
    try { await contribuinteEstoque(ano, '') } catch { /* ignora */ }
    try { await devedoresPorSetor(f) } catch { /* ignora */ }
    try { await vinculosContribuinte(f) } catch { /* ignora */ }
  }

  // --- Demais tributos e telas ---
  for (const g of GRUPOS) {
    try { await serieTributo(g) } catch { /* ignora */ }
  }
  // Ano atual (padrão da tela) e o anterior — antes estava fixo em 2025 e a tela abria em 2026 (cache frio).
  for (const a of [anoAtual, anoAtual - 1]) {
    try { await rankingTributos(false, a) } catch { /* ignora */ }
  }
  try { await resumoDivida() } catch { /* ignora */ }
  for (const a of [anoAtual, anoAtual - 1]) {
    try { await resumoCobranca(a) } catch { /* ignora */ }
  }
}

// Hora atual no fuso de Arujá (America/Sao_Paulo), independente do fuso do servidor.
function horaAruja(): { h: number; ymd: string } {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (t: string) => f.find(p => p.type === t)?.value ?? ''
  let h = Number(get('hour')); if (h === 24) h = 0
  return { h, ymd: `${get('year')}-${get('month')}-${get('day')}` }
}

// Horários de re-aquecimento (carga diária cai de madrugada; garantimos 8h e 12h).
const HORAS_REAQUECER = [8, 12]

// Reexecuta, uma a uma, as consultas lentas que o painel já fez (registro em
// lib/consultas-quentes.ts): mantém o banco "quente" e o cache de resultados cheio para
// QUALQUER tela, sem listar tela por tela. Só roda no horário comercial de Arujá e para
// depois de ~8 min para não competir com os usuários.
let reaquecendo = false
async function reaquecerConsultasQuentes() {
  if (reaquecendo) return
  const { h } = horaAruja()
  if (h < 6 || h >= 22) return
  reaquecendo = true
  const limiteTempo = Date.now() + 8 * 60 * 1000
  try {
    await carregarConsultasQuentes()
    for (const c of listarConsultasQuentes()) {
      if (Date.now() > limiteTempo) break
      const idade = idadeCacheConsulta(c.sql, c.limit)
      if (idade !== null && idade < 10 * 60 * 1000) continue // ainda fresca
      try { await agentQuery(c.sql, c.limit, true) } catch { /* ignora */ }
    }
  } finally {
    reaquecendo = false
  }
}

let iniciado = false

export function warmup() {
  if (iniciado) return
  iniciado = true

  // Primeira carga ~3s após o boot (deixa o servidor subir antes).
  setTimeout(() => { void runAll().then(() => reaquecerConsultasQuentes()) }, 3000)

  // A cada 12 min refaz as consultas lentas (TTL do cache de resultados é 20 min).
  setInterval(() => { void reaquecerConsultasQuentes() }, 12 * 60 * 1000)

  // Sentinela: a cada minuto verifica se bateu 8h ou 12h (Arujá). Ao bater, invalida
  // o cache e reabastece — pega a carga diária nova. Trava por hora para não repetir.
  let ultima = ''
  setInterval(() => {
    const { h, ymd } = horaAruja()
    if (!HORAS_REAQUECER.includes(h)) return
    const marca = `${ymd}-${h}`
    if (marca === ultima) return
    ultima = marca
    invalidate()
    void runAll().then(() => reaquecerConsultasQuentes())
  }, 60 * 1000)
}
