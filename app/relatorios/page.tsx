"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  calcularCaixa,
  dataPagamentoSocio,
  aulaCantoDaSemana,
  type Movimento,
} from "@/lib/caixa";

/*
 * RELATÓRIOS
 *
 * Dinheiro que entrou e que saiu no período usa EXATAMENTE a mesma conta
 * do Caixa (lib/caixa.ts → extrato). Por isso:
 *   saldo inicial do caixa + entradas − saídas (desde o início do caixa)
 *   = saldo atual do caixa.
 *
 * Músicos, Rodrigo e Marlon são pagos no fechamento: não existe "pendente".
 * O que cada um ganhou conta pela data do pagamento (segunda do fechamento),
 * igual ao Caixa.
 */

type AnyRow = Record<string, any>;

/**
 * O relatório só conta a partir desta data (decisão de 01/12/2026):
 * meses anteriores não aparecem. Qualquer período escolhido antes disso
 * começa aqui.
 */
const RELATORIO_DESDE = "2026-12-01";

type Musico = { id: string; name: string; type: string; active: boolean };

type Ganho = {
  id: string;
  nome: string;
  fixo: boolean;
  cache: number;
  bonus: number;
  total: number;
  eventos: number;
};

type Desempenho = {
  id: string;
  nome: string;
  eventos: number;
  ensaios: number;
  total: number;
  cache: number;
};

function moeda(valor: number) {
  return Number(valor || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function dataBR(data: string | null | undefined) {
  if (!data) return "-";
  const [ano, mes, dia] = String(data).slice(0, 10).split("-");
  return `${dia}/${mes}/${ano}`;
}

function hojeISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function primeiroDiaMesAtual() {
  return `${hojeISO().slice(0, 7)}-01`;
}

function ultimoDiaMes(mes: string) {
  const [ano, m] = mes.split("-").map(Number);
  const ultimo = new Date(ano, m, 0).getDate();
  return `${ano}-${String(m).padStart(2, "0")}-${String(ultimo).padStart(2, "0")}`;
}

function musicoFixo(musico: { type?: string } | undefined) {
  return String(musico?.type || "").trim().toLowerCase() === "fixo";
}

/** Evento feito: realizado no fechamento ou com data que já passou (e não cancelado). */
function eventoFeito(e: AnyRow) {
  if (e.status === "nao_realizado") return false;
  return e.status === "realizado" || String(e.event_date) < hojeISO();
}

const ROTULOS: Record<string, string> = {
  evento_fechamento: "Eventos recebidos no fechamento",
  evento_antes: "Sinais e pagamentos de clientes",
  manual_entrada: "Entradas manuais",
  musico_desconto: "Descontos de músicos (consumo / empréstimo)",
  musico: "Músicos (cachês e reembolsos)",
  rodrigo: "Rodrigo",
  aula_canto: "Aula de canto do Rodrigo",
  marlon: "Marlon",
  despesa: "Despesas",
  bonus: "Bonificação mensal",
  manual_saida: "Saídas manuais",
  ajuste: "Ajustes",
};

function chaveCategoria(m: Movimento) {
  if (m.categoria === "manual") return m.tipo === "Entrada" ? "manual_entrada" : "manual_saida";
  if (m.categoria === "musico" && m.tipo === "Entrada") return "musico_desconto";
  if (m.categoria === "rodrigo" && m.descricao.startsWith("Aula de canto")) return "aula_canto";
  return m.categoria;
}

export default function RelatoriosPage() {
  const [modo, setModo] = useState<"mes" | "ano" | "personalizado">("mes");
  const [mes, setMes] = useState(primeiroDiaMesAtual().slice(0, 7));
  const [ano, setAno] = useState(new Date().getFullYear());
  const [inicio, setInicio] = useState(primeiroDiaMesAtual());
  const [fim, setFim] = useState(hojeISO());

  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState("");

  const [extrato, setExtrato] = useState<Movimento[]>([]);
  const [conferencia, setConferencia] = useState<{
    inicio: string;
    saldoInicial: number;
    entradas: number;
    saidas: number;
    saldoAtual: number;
  } | null>(null);

  const [musicos, setMusicos] = useState<Musico[]>([]);
  const [eventosPeriodo, setEventosPeriodo] = useState<AnyRow[]>([]);
  const [participacoes, setParticipacoes] = useState<AnyRow[]>([]);
  const [bonusPeriodo, setBonusPeriodo] = useState<AnyRow[]>([]);
  const [fechamentos, setFechamentos] = useState<AnyRow[]>([]);
  const [ensaios, setEnsaios] = useState<AnyRow[]>([]);
  const [presencas, setPresencas] = useState<AnyRow[]>([]);
  const [buscaMusico, setBuscaMusico] = useState("");

  const periodo = useMemo(() => {
    const p =
      modo === "mes"
        ? { inicio: `${mes}-01`, fim: ultimoDiaMes(mes) }
        : modo === "ano"
          ? { inicio: `${ano}-01-01`, fim: `${ano}-12-31` }
          : { inicio, fim };
    // Nada antes do início do relatório
    const ini = p.inicio < RELATORIO_DESDE ? RELATORIO_DESDE : p.inicio;
    const fi = p.fim < ini ? ini : p.fim;
    return { inicio: ini, fim: fi };
  }, [modo, mes, ano, inicio, fim]);

  async function carregarRelatorio() {
    try {
      setCarregando(true);
      setErro("");
      const { inicio: ini, fim: fi } = periodo;

      // Dinheiro: mesma conta do Caixa, a partir do início do período
      const [doPeriodo, caixa] = await Promise.all([
        calcularCaixa({ initialBalance: 0, startDate: ini, incluirForaDoCaixa: true }),
        calcularCaixa(),
      ]);
      setExtrato((doPeriodo.extrato as Movimento[]).filter((m) => m.data <= fi));

      // Conferência: do início do caixa até hoje
      const somaTipo = (lista: Movimento[], tipo: Movimento["tipo"]) =>
        lista.filter((m) => m.tipo === tipo).reduce((s, m) => s + m.valor, 0);
      setConferencia({
        inicio: caixa.startDate,
        saldoInicial: caixa.initialBalance,
        entradas: somaTipo(caixa.extrato as Movimento[], "Entrada"),
        saidas: somaTipo(caixa.extrato as Movimento[], "Saída"),
        saldoAtual: caixa.currentBalance,
      });

      const [musRes, evRes, bonusRes, fechRes, ensRes] = await Promise.all([
        supabase.from("musicians").select("id,name,type,active").order("name"),
        supabase
          .from("events")
          .select("id,name,event_date,status")
          .gte("event_date", ini)
          .lte("event_date", fi),
        supabase
          .from("monthly_bonuses")
          .select("id,reference_month,total_amount,paid,payment_date")
          .eq("paid", true)
          .gte("payment_date", ini)
          .lte("payment_date", fi),
        supabase
          .from("weekly_closings")
          .select("id,week_start,week_end,rodrigo_amount,marlon_amount,rodrigo_payment_date,marlon_payment_date"),
        supabase.from("rehearsals").select("id,rehearsal_date").gte("rehearsal_date", ini).lte("rehearsal_date", fi),
      ]);
      for (const r of [musRes, evRes, bonusRes, fechRes, ensRes]) if (r.error) throw r.error;

      const eventos = ((evRes.data || []) as AnyRow[]).filter(eventoFeito);
      const idsEventos = eventos.map((e) => e.id);
      const idsEnsaios = ((ensRes.data || []) as AnyRow[]).map((e) => e.id);
      const idsBonus = ((bonusRes.data || []) as AnyRow[]).map((b) => b.id);

      const [partRes, presRes, awardsRes] = await Promise.all([
        idsEventos.length
          ? supabase.from("event_musicians").select("event_id,musician_id,event_cache").in("event_id", idsEventos)
          : Promise.resolve({ data: [], error: null }),
        idsEnsaios.length
          ? supabase
              .from("rehearsal_attendance")
              .select("rehearsal_id,musician_id,present")
              .in("rehearsal_id", idsEnsaios)
          : Promise.resolve({ data: [], error: null }),
        idsBonus.length
          ? supabase
              .from("monthly_bonus_awards")
              .select("bonus_id,musician_id,individual_amount")
              .in("bonus_id", idsBonus)
          : Promise.resolve({ data: [], error: null }),
      ]);
      for (const r of [partRes, presRes, awardsRes]) if (r.error) throw r.error;

      setMusicos((musRes.data || []) as Musico[]);
      setEventosPeriodo(eventos);
      setParticipacoes((partRes.data || []) as AnyRow[]);
      setBonusPeriodo((awardsRes.data || []) as AnyRow[]);
      setFechamentos((fechRes.data || []) as AnyRow[]);
      setEnsaios((ensRes.data || []) as AnyRow[]);
      setPresencas(((presRes.data || []) as AnyRow[]).filter((p) => p.present));
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível carregar o relatório.");
    } finally {
      setCarregando(false);
    }
  }

  useEffect(() => {
    carregarRelatorio();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodo.inicio, periodo.fim]);

  // ---------------------------------------------------------
  // DINHEIRO
  // ---------------------------------------------------------
  const totalEntrou = extrato.filter((m) => m.tipo === "Entrada").reduce((s, m) => s + m.valor, 0);
  const totalSaiu = extrato.filter((m) => m.tipo === "Saída").reduce((s, m) => s + m.valor, 0);

  const porCategoria = useMemo(() => {
    const entradas = new Map<string, number>();
    const saidas = new Map<string, number>();
    for (const m of extrato) {
      const alvo = m.tipo === "Entrada" ? entradas : saidas;
      const k = chaveCategoria(m);
      alvo.set(k, (alvo.get(k) || 0) + m.valor);
    }
    const lista = (mapa: Map<string, number>) =>
      [...mapa.entries()]
        .filter(([, v]) => Math.abs(v) >= 0.01)
        .map(([k, v]) => ({ rotulo: ROTULOS[k] || k, valor: v }))
        .sort((a, b) => b.valor - a.valor);
    return { entradas: lista(entradas), saidas: lista(saidas) };
  }, [extrato]);

  // ---------------------------------------------------------
  // SÓCIOS (pela data do pagamento no fechamento)
  // ---------------------------------------------------------
  const socios = useMemo(() => {
    let rodrigo = 0;
    let marlon = 0;
    let aula = 0;
    const dentro = (d: string | null) => !!d && d >= periodo.inicio && d <= periodo.fim;
    for (const f of fechamentos) {
      if (dentro(dataPagamentoSocio(f, "rodrigo"))) rodrigo += Number(f.rodrigo_amount || 0);
      if (dentro(dataPagamentoSocio(f, "marlon"))) marlon += Number(f.marlon_amount || 0);
      const a = aulaCantoDaSemana(f.week_start, f.week_end);
      if (a && dentro(String(f.rodrigo_payment_date || f.week_end).slice(0, 10))) aula += a.valor;
    }
    return { rodrigo, marlon, aula };
  }, [fechamentos, periodo]);

  // ---------------------------------------------------------
  // QUANTO CADA MÚSICO GANHOU (cachês + bonificação)
  // ---------------------------------------------------------
  const ganhos = useMemo<Ganho[]>(() => {
    const porId = new Map(musicos.map((m) => [m.id, m]));
    const mapa = new Map<string, Ganho>();
    const linha = (id: string) => {
      let g = mapa.get(id);
      if (!g) {
        const m = porId.get(id);
        g = { id, nome: m?.name || "Músico", fixo: musicoFixo(m), cache: 0, bonus: 0, total: 0, eventos: 0 };
        mapa.set(id, g);
      }
      return g;
    };
    // Cachês dos eventos feitos no período (todo fechamento já é pago)
    for (const p of participacoes) {
      const g = linha(String(p.musician_id));
      g.cache += Number(p.event_cache || 0);
      g.eventos += 1;
    }
    for (const a of bonusPeriodo) linha(String(a.musician_id)).bonus += Number(a.individual_amount || 0);
    for (const g of mapa.values()) g.total = g.cache + g.bonus;
    const termo = buscaMusico.trim().toLowerCase();
    return [...mapa.values()]
      .filter((g) => g.total > 0)
      .filter((g) => !termo || g.nome.toLowerCase().includes(termo))
      .sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome));
  }, [musicos, participacoes, bonusPeriodo, buscaMusico]);

  const totalGanhoMusicos = ganhos.reduce((s, g) => s + g.total, 0);

  // ---------------------------------------------------------
  // DESEMPENHO (eventos feitos + ensaios)
  // ---------------------------------------------------------
  const desempenho = useMemo(() => {
    const porId = new Map(musicos.map((m) => [m.id, m]));
    const mapa = new Map<string, Desempenho>();
    const linha = (id: string) => {
      let d = mapa.get(id);
      if (!d) {
        d = { id, nome: porId.get(id)?.name || "Músico", eventos: 0, ensaios: 0, total: 0, cache: 0 };
        mapa.set(id, d);
      }
      return d;
    };
    // Todos os fixos ativos aparecem, mesmo sem participação
    for (const m of musicos) if (musicoFixo(m) && m.active) linha(m.id);
    for (const p of participacoes) {
      const d = linha(String(p.musician_id));
      d.eventos += 1;
      d.cache += Number(p.event_cache || 0);
    }
    for (const p of presencas) linha(String(p.musician_id)).ensaios += 1;
    for (const d of mapa.values()) d.total = d.eventos + d.ensaios;

    const todos = [...mapa.values()];
    const fixos = todos
      .filter((d) => musicoFixo(porId.get(d.id)))
      .sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome));
    const freelancers = todos
      .filter((d) => !musicoFixo(porId.get(d.id)) && d.eventos > 0)
      .sort((a, b) => b.eventos - a.eventos || b.cache - a.cache || a.nome.localeCompare(b.nome))
      .slice(0, 5);
    return { fixos, freelancers };
  }, [musicos, participacoes, presencas]);

  const eventosFeitos = eventosPeriodo.length;
  const confereCaixa =
    conferencia &&
    Math.abs(conferencia.saldoInicial + conferencia.entradas - conferencia.saidas - conferencia.saldoAtual) < 0.01;

  // ---------------------------------------------------------
  // TELA
  // ---------------------------------------------------------
  return (
    <main className="min-h-screen bg-slate-100 p-3 text-slate-900 sm:p-6">
      <div className="mx-auto max-w-7xl">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="text-xs font-bold uppercase text-blue-700">ViroMania Gestão</div>
            <h1 className="text-2xl font-bold sm:text-3xl">Relatórios</h1>
            <p className="text-sm text-slate-500">
              Dinheiro, músicos, sócios e eventos do período (a partir de {dataBR(RELATORIO_DESDE)}).
            </p>
          </div>
          <button
            onClick={carregarRelatorio}
            className="rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-bold text-white"
          >
            Atualizar
          </button>
        </div>

        {/* PERÍODO */}
        <section className="mb-4 rounded-xl border bg-white p-3 shadow-sm sm:p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Período</label>
              <select
                value={modo}
                onChange={(e) => setModo(e.target.value as "mes" | "ano" | "personalizado")}
                className="rounded-lg border px-3 py-2"
              >
                <option value="mes">Mês</option>
                <option value="ano">Ano</option>
                <option value="personalizado">Personalizado</option>
              </select>
            </div>
            {modo === "mes" && (
              <div>
                <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Mês</label>
                <input type="month" min={RELATORIO_DESDE.slice(0, 7)} value={mes} onChange={(e) => setMes(e.target.value)} className="rounded-lg border px-3 py-2" />
              </div>
            )}
            {modo === "ano" && (
              <div>
                <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Ano</label>
                <input
                  type="number"
                  min={Number(RELATORIO_DESDE.slice(0, 4))}
                  value={ano}
                  onChange={(e) => setAno(Number(e.target.value))}
                  className="w-28 rounded-lg border px-3 py-2"
                />
              </div>
            )}
            {modo === "personalizado" && (
              <>
                <div>
                  <label className="mb-1 block text-xs font-bold uppercase text-slate-500">De</label>
                  <input type="date" min={RELATORIO_DESDE} value={inicio} onChange={(e) => setInicio(e.target.value)} className="rounded-lg border px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Até</label>
                  <input type="date" min={RELATORIO_DESDE} value={fim} onChange={(e) => setFim(e.target.value)} className="rounded-lg border px-3 py-2" />
                </div>
              </>
            )}
            <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
              {dataBR(periodo.inicio)} até {dataBR(periodo.fim)}
            </div>
          </div>
        </section>

        {erro && (
          <div className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">{erro}</div>
        )}

        {carregando ? (
          <div className="rounded-xl border bg-white p-8 text-center">Carregando relatório...</div>
        ) : (
          <>
            {/* CARDS */}
            <section className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <div className="text-xs font-bold uppercase text-slate-500">Dinheiro que entrou</div>
                <div className="mt-1 text-xl font-bold text-green-700 sm:text-2xl">{moeda(totalEntrou)}</div>
              </div>
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <div className="text-xs font-bold uppercase text-slate-500">Dinheiro que saiu</div>
                <div className="mt-1 text-xl font-bold text-red-600 sm:text-2xl">{moeda(totalSaiu)}</div>
              </div>
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <div className="text-xs font-bold uppercase text-slate-500">Entrou − saiu</div>
                <div
                  className={`mt-1 text-xl font-bold sm:text-2xl ${
                    totalEntrou - totalSaiu >= 0 ? "text-slate-900" : "text-red-600"
                  }`}
                >
                  {moeda(totalEntrou - totalSaiu)}
                </div>
              </div>
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <div className="text-xs font-bold uppercase text-slate-500">Eventos feitos</div>
                <div className="mt-1 text-xl font-bold sm:text-2xl">{eventosFeitos}</div>
              </div>
            </section>

            {/* DETALHE ENTRADAS / SAÍDAS */}
            <section className="mt-3 grid gap-3 md:grid-cols-2">
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <h2 className="mb-2 font-bold text-green-800">O que entrou</h2>
                {porCategoria.entradas.length === 0 ? (
                  <p className="text-sm text-slate-500">Nada entrou no período.</p>
                ) : (
                  <ul className="divide-y text-sm">
                    {porCategoria.entradas.map((c) => (
                      <li key={c.rotulo} className="flex justify-between gap-2 py-1.5">
                        <span>{c.rotulo}</span>
                        <b className="text-green-700">+{moeda(c.valor)}</b>
                      </li>
                    ))}
                    <li className="flex justify-between gap-2 py-1.5 font-bold">
                      <span>Total</span>
                      <span className="text-green-700">+{moeda(totalEntrou)}</span>
                    </li>
                  </ul>
                )}
              </div>
              <div className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
                <h2 className="mb-2 font-bold text-red-700">O que saiu</h2>
                {porCategoria.saidas.length === 0 ? (
                  <p className="text-sm text-slate-500">Nada saiu no período.</p>
                ) : (
                  <ul className="divide-y text-sm">
                    {porCategoria.saidas.map((c) => (
                      <li key={c.rotulo} className="flex justify-between gap-2 py-1.5">
                        <span>{c.rotulo}</span>
                        <b className="text-red-600">−{moeda(c.valor)}</b>
                      </li>
                    ))}
                    <li className="flex justify-between gap-2 py-1.5 font-bold">
                      <span>Total</span>
                      <span className="text-red-600">−{moeda(totalSaiu)}</span>
                    </li>
                  </ul>
                )}
              </div>
            </section>

            {/* CONFERÊNCIA COM O CAIXA */}
            {conferencia && (
              <section
                className={`mt-3 rounded-xl border p-3 text-sm shadow-sm sm:p-4 ${
                  confereCaixa ? "border-green-300 bg-green-50" : "border-amber-300 bg-amber-50"
                }`}
              >
                <h2 className="font-bold">
                  {confereCaixa ? "✓ Confere com o Caixa" : "⚠ Não confere com o Caixa"}
                </h2>
                <p className="mt-1 text-slate-700">
                  Desde {dataBR(conferencia.inicio)}: saldo inicial {moeda(conferencia.saldoInicial)} + entradas{" "}
                  {moeda(conferencia.entradas)} − saídas {moeda(conferencia.saidas)} ={" "}
                  <b>{moeda(conferencia.saldoInicial + conferencia.entradas - conferencia.saidas)}</b> · saldo atual do
                  caixa <b>{moeda(conferencia.saldoAtual)}</b>
                </p>
              </section>
            )}

            {/* SÓCIOS */}
            <section className="mt-3 rounded-xl border bg-white p-3 shadow-sm sm:p-4">
              <h2 className="font-bold">Quanto cada sócio ganhou</h2>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <div className="rounded-lg bg-slate-50 p-3">
                  <div className="text-sm font-semibold">Rodrigo</div>
                  <div className="text-xl font-bold">{moeda(socios.rodrigo + socios.aula)}</div>
                  {socios.aula > 0 && (
                    <div className="text-xs text-slate-500">
                      {moeda(socios.rodrigo)} dos fechamentos + {moeda(socios.aula)} de aula de canto
                    </div>
                  )}
                </div>
                <div className="rounded-lg bg-slate-50 p-3">
                  <div className="text-sm font-semibold">Marlon</div>
                  <div className="text-xl font-bold">{moeda(socios.marlon)}</div>
                </div>
              </div>
            </section>

            {/* MÚSICOS */}
            <section className="mt-3 rounded-xl border bg-white shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3 sm:p-4">
                <div>
                  <h2 className="font-bold">Quanto cada músico ganhou</h2>
                  <p className="text-xs text-slate-500">
                    Cachês dos eventos feitos no período + bonificação paga no período. Total:{" "}
                    <b>{moeda(totalGanhoMusicos)}</b>
                  </p>
                </div>
                <input
                  value={buscaMusico}
                  onChange={(e) => setBuscaMusico(e.target.value)}
                  placeholder="Pesquisar músico..."
                  className="w-full rounded-lg border px-3 py-2 text-sm sm:w-64"
                />
              </div>
              {ganhos.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">Nenhum pagamento a músico no período.</div>
              ) : (
                <div className="divide-y">
                  {ganhos.map((g) => (
                    <div key={g.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
                      <div className="min-w-0">
                        <div className="font-bold">
                          {g.nome}{" "}
                          <span
                            className={`ml-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              g.fixo ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-700"
                            }`}
                          >
                            {g.fixo ? "Fixo" : "Freelancer"}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500">
                          {g.eventos} evento(s) · cachês {moeda(g.cache)}
                          {g.bonus > 0 ? ` · bonificação ${moeda(g.bonus)}` : ""}
                        </div>
                      </div>
                      <div className="text-lg font-bold">{moeda(g.total)}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* DESEMPENHO */}
            <section className="mt-3 rounded-xl border bg-white shadow-sm">
              <div className="border-b p-3 sm:p-4">
                <h2 className="font-bold">Desempenho dos músicos fixos</h2>
                <p className="text-xs text-slate-500">Eventos feitos + ensaios no período.</p>
              </div>
              <div className="grid gap-2 p-3 sm:grid-cols-2 xl:grid-cols-3">
                {desempenho.fixos.map((d) => (
                  <div key={d.id} className="rounded-xl border bg-slate-50 p-3">
                    <div className="font-bold">{d.nome}</div>
                    <div className="mt-2 grid grid-cols-3 gap-2 text-center">
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-xs text-slate-500">Eventos</div>
                        <div className="text-lg font-bold">{d.eventos}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-xs text-slate-500">Ensaios</div>
                        <div className="text-lg font-bold">{d.ensaios}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-xs text-slate-500">Total</div>
                        <div className="text-lg font-bold">{d.total}</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* FREELANCERS */}
            <section className="mt-3 mb-8 rounded-xl border bg-white shadow-sm">
              <div className="border-b p-3 sm:p-4">
                <h2 className="font-bold">Freelancers que mais tocaram com a gente</h2>
                <p className="text-xs text-slate-500">Top 5 do período, por número de eventos.</p>
              </div>
              {desempenho.freelancers.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">Nenhum freelancer tocou no período.</div>
              ) : (
                <ol className="divide-y">
                  {desempenho.freelancers.map((d, i) => (
                    <li key={d.id} className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
                      <div className="flex items-center gap-3">
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-100 text-sm font-extrabold text-amber-800">
                          {i + 1}
                        </span>
                        <span className="font-bold">{d.nome}</span>
                      </div>
                      <div className="text-right text-sm">
                        <div className="font-bold">{d.eventos} evento(s)</div>
                        <div className="text-xs text-slate-500">{moeda(d.cache)} em cachês</div>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  );
}
