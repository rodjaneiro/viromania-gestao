import { supabase } from "@/lib/supabase";
import { lerAjuste, ehDesconto, totalPessoas, valorPessoa, textoSemTag } from "@/lib/despesas";
import { inicioDaSemana, fimDaSemana, dataISO, diaAnteriorISO } from "@/lib/semana";

type AnyRow = Record<string, any>;

/** Uma linha do extrato do caixa. */
export type Movimento = {
  data: string;
  tipo: "Entrada" | "Saída";
  categoria:
    | "evento_fechamento"
    | "evento_antes"
    | "musico"
    | "rodrigo"
    | "marlon"
    | "despesa"
    | "bonus"
    | "manual"
    | "ajuste";
  descricao: string;
  observacao: string;
  valor: number;
  eventDate?: string;
};

export const MANUAL_PREFIX = "MANUAL_CAIXA";

/** Descrição gravada nos pagamentos lançados pela aba Eventos. */
export const PAGAMENTO_DESC = "Pagamento";

/**
 * Marca dos recebimentos de eventos antigos quitados de uma vez: o dinheiro
 * já estava no saldo inicial do caixa, então eles NÃO entram no cálculo.
 */
export const QUITACAO_SEM_CAIXA = "QUITACAO_SEM_CAIXA";

export function foraDoCaixa(notes: string | null | undefined) {
  return String(notes || "").startsWith(QUITACAO_SEM_CAIXA);
}

/**
 * Rodrigo e Marlon são pagos no fechamento, igual aos músicos: todo
 * fechamento salvo conta como pago. Data = a gravada ou a segunda do
 * fechamento (week_end). Retorna null se não houver valor.
 */
export function dataPagamentoSocio(
  fechamento: Record<string, any>,
  quem: "rodrigo" | "marlon"
): string | null {
  if (Number(fechamento[`${quem}_amount`] || 0) <= 0) return null;
  const data = String(fechamento[`${quem}_payment_date`] || fechamento.week_end || "").slice(0, 10);
  return data || null;
}

/**
 * AULA DE CANTO DO RODRIGO
 * Todo dia 1º o Rodrigo recebe R$ 200 da aula de canto. É pago junto com
 * o fechamento da semana (terça a segunda) que contém o dia 1º, igual à
 * bonificação: soma ao valor a pagar ao Rodrigo e sai do Caixa como uma
 * saída própria. Não entra no rodrigo_amount (a divisão 50/50 fica igual).
 * Novembro e dezembro/2026 já foram pagos por movimentação manual.
 */
export const AULA_CANTO_VALOR = 200;
export const AULA_CANTO_DESDE = "2027-01-01";

/** Aula de canto paga no fechamento desta semana (ou null). */
export function aulaCantoDaSemana(semanaInicio: string, semanaFim: string) {
  const inicio = String(semanaInicio || "").slice(0, 10);
  const fim = String(semanaFim || "").slice(0, 10);
  if (!inicio || !fim) return null;
  const dia1 = `${fim.slice(0, 7)}-01`;
  if (dia1 < inicio || dia1 > fim || dia1 < AULA_CANTO_DESDE) return null;
  const [a, m] = dia1.split("-");
  return { valor: AULA_CANTO_VALOR, mes: `${m}/${a}`, dia1 };
}

/** Parcela "Sinal" informada no cadastro do evento. */
export function ehSinal(description: string) {
  const d = String(description || "").trim().toLowerCase();
  return d === "sinal" || d.startsWith("sinal ");
}

/** Pagamento (parcela, quitação antecipada) lançado na aba Eventos. */
export function ehPagamentoEvento(description: string) {
  const d = String(description || "").trim().toLowerCase();
  return d === "pagamento" || d.startsWith("pagamento ");
}

/**
 * Recebido ANTES do fechamento (sinal ou pagamentos lançados na aba
 * Eventos). Entra no caixa na data do pagamento e o fechamento não
 * mexe nele.
 */
export function isSignal(description: string) {
  return ehSinal(description) || ehPagamentoEvento(description);
}

/**
 * A antiga sincronização da tela de Eventos chegou a gravar o mesmo
 * recebimento automático 2 ou 3 vezes. Aqui consideramos cada cópia
 * idêntica (mesma receita, descrição, valor e data, criada
 * automaticamente) apenas uma vez.
 */
export function semDuplicadosAutomaticos<T extends Record<string, any>>(lista: T[]): T[] {
  const vistos = new Set<string>();
  return lista.filter((r) => {
    const notas = String(r.notes || "");
    const automatico =
      notas.startsWith("Recebimento sincronizado") ||
      notas.startsWith("Complemento automático");
    if (!automatico) return true;
    const chave = [
      r.event_revenue_id,
      String(r.description || "").trim().toLowerCase(),
      Number(r.actual_amount || 0).toFixed(2),
      r.actual_receipt_date || "",
      r.status,
    ].join("|");
    if (vistos.has(chave)) return false;
    vistos.add(chave);
    return true;
  });
}

export type CaixaSetup = {
  id: string | null;
  initialBalance: number;
  startDate: string;
};

export async function carregarCaixaSetup(): Promise<CaixaSetup> {
  const { data, error } = await supabase
    .from("cash_setup")
    .select("*")
    .limit(1)
    .maybeSingle();

  if (error) throw error;

  return {
    id: data?.id != null ? String(data.id) : null,
    initialBalance: Number(data?.initial_balance || 0),
    startDate: String(data?.start_date || "1900-01-01"),
  };
}

/**
 * Define o saldo de partida do caixa.
 * Só altera a tabela cash_setup: eventos, músicos, bonificações,
 * fechamentos e movimentações continuam intactos.
 */
export async function salvarCaixaSetup(initialBalance: number, startDate: string) {
  const atual = await carregarCaixaSetup();

  const payload = {
    initial_balance: initialBalance,
    start_date: startDate,
  };

  const { error } = atual.id
    ? await supabase.from("cash_setup").update(payload).eq("id", atual.id)
    : await supabase.from("cash_setup").insert(payload);

  if (error) throw error;
}

/**
 * Calcula o saldo do caixa de forma acumulada desde a data de início
 * configurada em cash_setup (ou desde o override informado).
 *
 * Regras:
 * - Sinais entram no caixa na data em que foram recebidos.
 * - O restante do evento entra na data em que foi recebido.
 * - O valor previsto (cobrado) nunca entra no caixa.
 * - Saídas (músicos, sócios, despesas, manuais) contam pela data de pagamento.
 * - Só conta o que tem data igual ou posterior à data de início.
 */
export async function calcularCaixa(override?: {
  initialBalance: number;
  startDate: string;
  /**
   * Relatórios de períodos antigos: inclui recebimentos de eventos antigos
   * quitados de uma vez (QUITACAO_SEM_CAIXA). O dinheiro entrou de verdade
   * na data do evento; só não conta no caixa atual porque já estava no
   * saldo conferido.
   */
  incluirForaDoCaixa?: boolean;
}, opcoes?: {
  /** Qualquer dia da semana (terça a segunda) mostrada no resumo. Padrão: semana de hoje. */
  semana?: string;
}) {
  const incluirForaDoCaixa = !!override?.incluirForaDoCaixa;
  const setup = override
    ? { id: null, initialBalance: override.initialBalance, startDate: override.startDate }
    : await carregarCaixaSetup();

  const initialBalance = setup.initialBalance;
  const startDate = setup.startDate;

  const [closingsRes, receiptsRes, revenuesRes, musiciansRes, expensesRes, manualRes] =
    await Promise.all([
      supabase
        .from("weekly_closings")
        .select(
          "id,week_start,week_end,rodrigo_amount,marlon_amount,rodrigo_paid,marlon_paid,rodrigo_payment_date,marlon_payment_date,group_cash_amount"
        )
        .order("week_end", { ascending: false }),
      supabase
        .from("event_revenue_receipts")
        .select("id,event_revenue_id,description,actual_amount,actual_receipt_date,status,notes")
        .eq("status", "recebido"),
      supabase.from("event_revenues").select("id,event_id"),
      supabase
        .from("event_musicians")
        .select("event_cache,payment_status,payment_date,event_id,musician_id")
        .eq("payment_status", "pago")
        .not("payment_date", "is", null)
        .gte("payment_date", startDate),
      supabase
        .from("event_expenses")
        .select("id,event_id,description,amount,payment_date,notes")
        .not("payment_date", "is", null),
      supabase
        .from("cash_transactions")
        .select("id,transaction_date,description,transaction_type,amount,direction,notes,created_at")
        .eq("transaction_type", "receita")
        .is("event_id", null)
        .is("musician_id", null)
        .gte("transaction_date", startDate)
        .order("transaction_date", { ascending: false })
        .order("created_at", { ascending: false }),
    ]);

  for (const r of [closingsRes, receiptsRes, revenuesRes, musiciansRes, expensesRes, manualRes]) {
    if (r.error) throw r.error;
  }

  const closings = (closingsRes.data || []) as AnyRow[];
  const receipts = semDuplicadosAutomaticos((receiptsRes.data || []) as AnyRow[]).filter(
    (r) => incluirForaDoCaixa || !foraDoCaixa(r.notes)
  );
  const revenues = (revenuesRes.data || []) as AnyRow[];

  // Semana do resumo (terça a segunda): a escolhida na tela ou a de hoje
  const refSemana = opcoes?.semana ? new Date(`${opcoes.semana}T12:00:00`) : new Date();
  const weekStart = dataISO(inicioDaSemana(refSemana));
  const weekEnd = dataISO(fimDaSemana(refSemana));
  // Fechamento dessa semana (os antigos começavam na segunda anterior)
  const lastClosing =
    closings.find(
      (c) => String(c.week_start) === weekStart || String(c.week_start) === diaAnteriorISO(weekStart)
    ) || null;

  // ---------------------------------------------------------
  // Recebimentos de eventos
  //
  // Todo valor realmente recebido entra no caixa na data do
  // recebimento: o sinal na data em que foi pago e o restante
  // na data em que foi recebido (normalmente o fechamento).
  // O valor previsto nunca entra no caixa.
  // ---------------------------------------------------------
  const revenueToEvent = new Map<string, string>();
  for (const r of revenues) revenueToEvent.set(String(r.id), String(r.event_id));

  const eventIds = [...new Set(receipts.map((r) => revenueToEvent.get(String(r.event_revenue_id))).filter(Boolean))] as string[];

  const eventsById = new Map<string, AnyRow>();
  if (eventIds.length) {
    const eventsRes = await supabase
      .from("events")
      .select("id,name,event_date")
      .in("id", eventIds);
    if (eventsRes.error) throw eventsRes.error;
    for (const e of (eventsRes.data || []) as AnyRow[]) eventsById.set(String(e.id), e);
  }

  // Recebimentos antigos sem data usam a data do evento
  const receiptDate = (r: AnyRow) => {
    if (r.actual_receipt_date) return String(r.actual_receipt_date).slice(0, 10);
    const ev = eventsById.get(revenueToEvent.get(String(r.event_revenue_id)) || "");
    return ev ? String(ev.event_date) : "";
  };

  const receiptsInPeriod = receipts.filter((r) => {
    const d = receiptDate(r);
    return !!d && d >= startDate;
  });

  const signals = receiptsInPeriod.filter((r) => isSignal(String(r.description || "")));
  const signalsTotal = signals.reduce((s, r) => s + Number(r.actual_amount || 0), 0);

  const eventEntries = receiptsInPeriod
    .filter((r) => !isSignal(String(r.description || "")))
    .reduce((s, r) => s + Number(r.actual_amount || 0), 0);

  const breakdownMap = new Map<string, AnyRow>();
  for (const r of receiptsInPeriod) {
    const eventId = revenueToEvent.get(String(r.event_revenue_id)) || "";
    const ev = eventsById.get(eventId);
    const item = breakdownMap.get(eventId) || {
      event: ev?.name || "Evento",
      date: ev?.event_date || "",
      signals: 0,
      rest: 0,
      received: 0,
    };
    const v = Number(r.actual_amount || 0);
    if (isSignal(String(r.description || ""))) item.signals += v;
    else item.rest += v;
    item.received += v;
    breakdownMap.set(eventId, item);
  }
  const eventBreakdown = [...breakdownMap.values()].sort((x, y) =>
    String(y.date).localeCompare(String(x.date))
  );

  // ---------------------------------------------------------
  // Saídas
  // ---------------------------------------------------------
  const musicianRows = (musiciansRes.data || []) as AnyRow[];
  const allExpenses = (expensesRes.data || []) as AnyRow[];

  // Reembolsos (+) e descontos (−) dos músicos: acertados quando o
  // músico é pago em algum evento da mesma semana (terça a segunda).
  const expensesWithMusicians = allExpenses.filter(
    (d) => Object.keys(lerAjuste(d.notes).musicos).length > 0
  );

  const weekByEvent = new Map<string, string>();
  const eventIdsForWeeks = [
    ...new Set([
      ...expensesWithMusicians.map((d) => String(d.event_id)),
      ...musicianRows.map((m) => String(m.event_id)),
    ]),
  ];
  if (expensesWithMusicians.length && eventIdsForWeeks.length) {
    const evRes = await supabase
      .from("events")
      .select("id,event_date")
      .in("id", eventIdsForWeeks);
    if (evRes.error) throw evRes.error;
    for (const e of (evRes.data || []) as AnyRow[]) {
      weekByEvent.set(
        String(e.id),
        dataISO(inicioDaSemana(new Date(`${e.event_date}T12:00:00`)))
      );
    }
  }

  let musicianReimbursements = 0;
  // Reembolsos/descontos acertados no pagamento do músico (para o extrato)
  const reembolsos: { musicianId: string; valor: number; data: string; descricao: string }[] = [];
  for (const d of expensesWithMusicians) {
    const semana = weekByEvent.get(String(d.event_id));
    for (const musicianId of Object.keys(lerAjuste(d.notes).musicos)) {
      const pago = musicianRows.find(
        (m) =>
          String(m.musician_id) === musicianId &&
          weekByEvent.get(String(m.event_id)) === semana
      );
      if (pago) {
        const v = valorPessoa(d.notes, musicianId);
        musicianReimbursements += v;
        reembolsos.push({
          musicianId,
          valor: v,
          data: String(pago.payment_date).slice(0, 10),
          descricao: String(d.description || "Despesa"),
        });
      }
    }
  }

  const musiciansPaid =
    musicianRows.reduce((s, p) => s + Number(p.event_cache || 0), 0) +
    musicianReimbursements;

  let rodrigoPaid = 0;
  let marlonPaid = 0;

  for (const c of closings) {
    if ((dataPagamentoSocio(c, "rodrigo") || "") >= startDate) {
      rodrigoPaid += Number(c.rodrigo_amount || 0);
    }
    if ((dataPagamentoSocio(c, "marlon") || "") >= startDate) {
      marlonPaid += Number(c.marlon_amount || 0);
    }
  }

  // Aula de canto do Rodrigo: paga no fechamento da semana que tem o dia 1º
  const aulasCanto = closings
    .map((c) => {
      const aula = aulaCantoDaSemana(String(c.week_start), String(c.week_end));
      if (!aula) return null;
      const data = String(c.rodrigo_payment_date || c.week_end).slice(0, 10);
      return data >= startDate ? { ...aula, data, closing: c } : null;
    })
    .filter(Boolean) as { valor: number; mes: string; data: string; closing: AnyRow }[];
  const aulaCantoPaid = aulasCanto.reduce((s, a) => s + a.valor, 0);

  const partnersPaid = rodrigoPaid + marlonPaid + aulaCantoPaid;

  const expensesPaid = allExpenses
    .filter((d) => String(d.payment_date) >= startDate)
    .reduce(
      // Descontos não são despesa. A parte reembolsada a sócios/músicos
      // sai do caixa no pagamento deles.
      (s, d) =>
        ehDesconto(d.notes)
          ? s
          : s + Math.max(Number(d.amount || 0) - totalPessoas(d.notes), 0),
      0
    );

  // ---------------------------------------------------------
  // Movimentações manuais
  // ---------------------------------------------------------
  const manualTransactions = ((manualRes.data || []) as AnyRow[]).filter((t) =>
    String(t.notes || "").startsWith(MANUAL_PREFIX)
  );

  // Ajustes de saldo (rendimento, correção...) ficam registrados com data,
  // autor e motivo, e aparecem separados no resumo.
  const adjustments = manualTransactions.filter((t) => ehAjusteSaldo(t.notes));
  const commonManual = manualTransactions.filter((t) => !ehAjusteSaldo(t.notes));

  const manualEntries = commonManual
    .filter((t) => String(t.direction) === "entrada")
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const manualExits = commonManual
    .filter((t) => String(t.direction) === "saida")
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const adjustmentsTotal = adjustments.reduce(
    (s, t) =>
      s + (String(t.direction) === "entrada" ? 1 : -1) * Number(t.amount || 0),
    0
  );

  // ---------------------------------------------------------
  // Total
  // ---------------------------------------------------------
  const totalEntries = eventEntries + signalsTotal + manualEntries;
  // Bonificação mensal paga (junto com o fechamento da última semana do mês)
  const bonusRes = await supabase
    .from("monthly_bonuses")
    .select("id,reference_month,total_amount,paid,payment_date")
    .eq("paid", true)
    .gte("payment_date", startDate);
  if (bonusRes.error) throw bonusRes.error;
  const bonusesPaid = ((bonusRes.data || []) as AnyRow[]).reduce(
    (s, b) => s + Number(b.total_amount || 0),
    0
  );

  const totalExits =
    musiciansPaid + partnersPaid + expensesPaid + manualExits + bonusesPaid;
  const currentBalance = initialBalance + totalEntries - totalExits + adjustmentsTotal;

  // ---------------------------------------------------------
  // Extrato: todas as entradas e saídas desde o início do caixa
  // ---------------------------------------------------------
  const idsMusicos = [...new Set(musicianRows.map((m) => String(m.musician_id)))];
  const idsEventosExtra = [
    ...new Set([
      ...musicianRows.map((m) => String(m.event_id)),
      ...allExpenses.map((d) => String(d.event_id)),
    ]),
  ].filter((id) => !eventsById.has(id));

  const [musNomesRes, evExtraRes] = await Promise.all([
    idsMusicos.length
      ? supabase.from("musicians").select("id,name").in("id", idsMusicos)
      : Promise.resolve({ data: [], error: null }),
    idsEventosExtra.length
      ? supabase.from("events").select("id,name,event_date").in("id", idsEventosExtra)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (musNomesRes.error) throw musNomesRes.error;
  if (evExtraRes.error) throw evExtraRes.error;
  const nomeMusico = new Map<string, string>();
  for (const m of (musNomesRes.data || []) as AnyRow[]) nomeMusico.set(String(m.id), String(m.name));
  for (const e of (evExtraRes.data || []) as AnyRow[]) eventsById.set(String(e.id), e);

  const br = (d: string) => (d ? String(d).slice(0, 10).split("-").reverse().join("/") : "");
  const extrato: Movimento[] = [];

  for (const r of receiptsInPeriod) {
    const ev = eventsById.get(revenueToEvent.get(String(r.event_revenue_id)) || "");
    const desc = String(r.description || "");
    extrato.push({
      data: receiptDate(r),
      tipo: "Entrada",
      categoria: isSignal(desc) ? "evento_antes" : "evento_fechamento",
      descricao: ev?.name || "Evento",
      observacao: `${
        ehSinal(desc) ? "Sinal" : ehPagamentoEvento(desc) ? "Pagamento do cliente" : "Recebido no fechamento"
      }${ev?.event_date ? ` · evento de ${br(ev.event_date)}` : ""}`,
      valor: Number(r.actual_amount || 0),
      eventDate: ev?.event_date ? String(ev.event_date) : "",
    });
  }

  // Cachês: um lançamento por músico por dia de pagamento
  const cacheGrupos = new Map<string, { musicianId: string; data: string; valor: number; eventos: string[] }>();
  for (const m of musicianRows) {
    const data = String(m.payment_date).slice(0, 10);
    const chave = `${m.musician_id}|${data}`;
    const g = cacheGrupos.get(chave) || { musicianId: String(m.musician_id), data, valor: 0, eventos: [] };
    g.valor += Number(m.event_cache || 0);
    const ev = eventsById.get(String(m.event_id));
    if (ev) g.eventos.push(`${ev.name} (${br(ev.event_date)})`);
    cacheGrupos.set(chave, g);
  }
  for (const g of cacheGrupos.values()) {
    extrato.push({
      data: g.data,
      tipo: "Saída",
      categoria: "musico",
      descricao: `Cachê ${nomeMusico.get(g.musicianId) || "músico"}`,
      observacao: g.eventos.join(", "),
      valor: g.valor,
    });
  }
  for (const r of reembolsos) {
    if (Math.abs(r.valor) < 0.01) continue;
    extrato.push({
      data: r.data,
      tipo: r.valor > 0 ? "Saída" : "Entrada",
      categoria: "musico",
      descricao: `${r.valor > 0 ? "Reembolso" : "Desconto"} ${nomeMusico.get(r.musicianId) || "músico"}`,
      observacao: r.descricao,
      valor: Math.abs(r.valor),
    });
  }

  for (const c of closings) {
    const semana = `Fechamento ${br(String(c.week_start))} a ${br(String(c.week_end))}`;
    const dataRodrigo = dataPagamentoSocio(c, "rodrigo");
    const dataMarlon = dataPagamentoSocio(c, "marlon");
    if (dataRodrigo && dataRodrigo >= startDate)
      extrato.push({
        data: dataRodrigo,
        tipo: "Saída",
        categoria: "rodrigo",
        descricao: "Pagamento Rodrigo",
        observacao: semana,
        valor: Number(c.rodrigo_amount || 0),
      });
    if (dataMarlon && dataMarlon >= startDate)
      extrato.push({
        data: dataMarlon,
        tipo: "Saída",
        categoria: "marlon",
        descricao: "Pagamento Marlon",
        observacao: semana,
        valor: Number(c.marlon_amount || 0),
      });
  }

  for (const a of aulasCanto) {
    extrato.push({
      data: a.data,
      tipo: "Saída",
      categoria: "rodrigo",
      descricao: "Aula de canto Rodrigo",
      observacao: `Referente a ${a.mes} · paga junto com o Rodrigo no fechamento ${br(
        String(a.closing.week_start)
      )} a ${br(String(a.closing.week_end))}`,
      valor: a.valor,
    });
  }

  for (const d of allExpenses) {
    if (String(d.payment_date) < startDate || ehDesconto(d.notes)) continue;
    const v = Math.max(Number(d.amount || 0) - totalPessoas(d.notes), 0);
    if (v < 0.01) continue;
    const ev = eventsById.get(String(d.event_id));
    extrato.push({
      data: String(d.payment_date).slice(0, 10),
      tipo: "Saída",
      categoria: "despesa",
      descricao: String(d.description || "Despesa"),
      observacao: [ev ? `${ev.name} (${br(ev.event_date)})` : "", textoSemTag(d.notes)].filter(Boolean).join(" · "),
      valor: v,
    });
  }

  for (const b of (bonusRes.data || []) as AnyRow[]) {
    const [a, m] = String(b.reference_month || "").split("-");
    extrato.push({
      data: String(b.payment_date).slice(0, 10),
      tipo: "Saída",
      categoria: "bonus",
      descricao: "Bonificação mensal",
      observacao: a && m ? `Referente a ${m}/${a}` : "",
      valor: Number(b.total_amount || 0),
    });
  }

  for (const t of manualTransactions) {
    const ajuste = ehAjusteSaldo(t.notes);
    extrato.push({
      data: String(t.transaction_date).slice(0, 10),
      tipo: String(t.direction) === "entrada" ? "Entrada" : "Saída",
      categoria: ajuste ? "ajuste" : "manual",
      descricao: String(t.description || (ajuste ? "Ajuste de saldo" : "Movimentação")),
      observacao: ajuste
        ? lerAjusteSaldo(t.notes).motivo
        : String(t.notes || "").replace(`${MANUAL_PREFIX} | `, "").replace(MANUAL_PREFIX, "").trim(),
      valor: Number(t.amount || 0),
    });
  }

  // Mais recente primeiro; no mesmo dia: entradas, Rodrigo, Marlon, músicos, demais saídas
  const ordemCategoria: Movimento["categoria"][] = [
    "evento_fechamento",
    "evento_antes",
    "rodrigo",
    "marlon",
    "musico",
    "manual",
    "bonus",
    "despesa",
    "ajuste",
  ];
  const peso = (m: Movimento) =>
    (m.tipo === "Entrada" ? 0 : 100) + ordemCategoria.indexOf(m.categoria);
  extrato.sort((x, y) => y.data.localeCompare(x.data) || peso(x) - peso(y));

  // ---------------------------------------------------------
  // Semana do resumo (terça a segunda)
  // ---------------------------------------------------------
  const naSemana = (d: string) => !!weekStart && d >= weekStart && d <= weekEnd;
  const soma = (lista: Movimento[]) => lista.reduce((s, x) => s + x.valor, 0);
  const sinal = (x: Movimento) => (x.tipo === "Entrada" ? 1 : -1) * x.valor;

  // Bonificação do mês passado
  const hoje = new Date();
  const mesPassado = new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1);
  const refMesPassado = `${mesPassado.getFullYear()}-${String(mesPassado.getMonth() + 1).padStart(2, "0")}`;
  const bonusMesRes = await supabase
    .from("monthly_bonuses")
    .select("reference_month,total_amount,paid,payment_date")
    .gte("reference_month", `${refMesPassado}-01`)
    .lt("reference_month", dataISO(new Date(hoje.getFullYear(), hoje.getMonth(), 1)));
  if (bonusMesRes.error) throw bonusMesRes.error;
  const bonusMes = ((bonusMesRes.data || []) as AnyRow[])[0] || null;

  const semana = {
    inicio: weekStart,
    fim: weekEnd,
    fechada: !!lastClosing,
    eventos: soma(
      extrato.filter(
        (x) => x.categoria === "evento_fechamento" && (naSemana(x.eventDate || "") || naSemana(x.data))
      )
    ),
    sinais: soma(extrato.filter((x) => x.categoria === "evento_antes" && naSemana(x.data))),
    manuaisEntrada: soma(extrato.filter((x) => x.categoria === "manual" && x.tipo === "Entrada" && naSemana(x.data))),
    manuaisSaida: soma(extrato.filter((x) => x.categoria === "manual" && x.tipo === "Saída" && naSemana(x.data))),
    musicos: extrato
      .filter((x) => x.categoria === "musico" && naSemana(x.data))
      .reduce((s, x) => s - sinal(x), 0),
    rodrigo: lastClosing ? Number(lastClosing.rodrigo_amount || 0) : 0,
    // Aula de canto paga junto com o Rodrigo neste fechamento (0 se não tiver dia 1º)
    rodrigoAulaCanto: lastClosing
      ? aulaCantoDaSemana(String(lastClosing.week_start), String(lastClosing.week_end))?.valor || 0
      : 0,
    marlon: lastClosing ? Number(lastClosing.marlon_amount || 0) : 0,
    despesas: soma(extrato.filter((x) => x.categoria === "despesa" && naSemana(x.data))),
    // O que ficou para o caixa do grupo nesta semana: 2/4 do que sobrou dos
    // eventos depois de pagar músicos (e despesas), gravado no fechamento.
    caixaGrupo: lastClosing ? Number(lastClosing.group_cash_amount || 0) : 0,
    // Bonificação paga nesta semana (0 se não teve)
    bonus: soma(extrato.filter((x) => x.categoria === "bonus" && naSemana(x.data))),
    // Saldo do caixa no fim desta semana: o saldo atual menos tudo o que
    // entrou/saiu depois da segunda-feira que fecha a semana.
    saldoFim:
      Math.round(
        (initialBalance +
          totalEntries -
          totalExits +
          adjustmentsTotal -
          extrato.filter((x) => x.data > weekEnd).reduce((s, x) => s + sinal(x), 0)) *
          100
      ) / 100,
    bonusMesPassado: {
      referencia: `${refMesPassado.slice(5, 7)}/${refMesPassado.slice(0, 4)}`,
      valor: bonusMes ? Number(bonusMes.total_amount || 0) : 0,
      pago: !!bonusMes?.paid,
      data: bonusMes?.payment_date ? String(bonusMes.payment_date).slice(0, 10) : "",
      existe: !!bonusMes,
    },
  };

  return {
    extrato,
    semana,
    initialBalance,
    startDate,
    weekStart,
    weekEnd,
    eventEntries,
    signalsTotal,
    manualEntries,
    manualExits,
    musiciansPaid,
    rodrigoPaid,
    marlonPaid,
    aulaCantoPaid,
    partnersPaid,
    expensesPaid,
    bonusesPaid,
    totalEntries,
    totalExits,
    currentBalance,
    eventBreakdown,
    signals,
    manualTransactions,
    adjustments: adjustments.map((t) => ({ ...t, ...lerAjusteSaldo(t.notes) })),
    adjustmentsTotal,
  };
}

// ---------------------------------------------------------
// Ajuste de saldo
// ---------------------------------------------------------
export const AJUSTE_SALDO = "AJUSTE_SALDO";

export function ehAjusteSaldo(notes: string | null | undefined) {
  return String(notes || "").includes(AJUSTE_SALDO);
}

/**
 * Lê as informações gravadas no ajuste:
 * MANUAL_CAIXA | AJUSTE_SALDO | por=email | de=123.45 | para=678.90 | motivo
 */
export function lerAjusteSaldo(notes: string | null | undefined) {
  const partes = String(notes || "").split(" | ");
  const valor = (chave: string) =>
    partes.find((p) => p.startsWith(`${chave}=`))?.slice(chave.length + 1) || "";
  const motivo = partes
    .filter(
      (p) =>
        p !== MANUAL_PREFIX &&
        p !== AJUSTE_SALDO &&
        !/^(por|de|para)=/.test(p)
    )
    .join(" | ");
  return {
    autor: valor("por"),
    saldoAnterior: Number(valor("de") || 0),
    saldoNovo: Number(valor("para") || 0),
    motivo,
  };
}

/**
 * Registra um ajuste no saldo do caixa como lançamento datado.
 * Nada é sobrescrito: o histórico mostra quem ajustou, quando,
 * de quanto para quanto e por quê.
 */
export async function registrarAjusteSaldo(params: {
  saldoNovo: number;
  motivo: string;
}) {
  const atual = await calcularCaixa();
  const saldoAnterior = Math.round(atual.currentBalance * 100) / 100;
  const diferenca = Math.round((params.saldoNovo - saldoAnterior) * 100) / 100;

  if (Math.abs(diferenca) < 0.01) {
    throw new Error("O saldo informado é igual ao saldo atual. Nada a ajustar.");
  }

  // Sem histórico de ajustes (decisão do usuário): a diferença vai direto
  // para o saldo de partida do caixa (cash_setup). Movimentações, eventos e
  // fechamentos continuam iguais; só o saldo atual passa a ser o informado.
  const setup = await carregarCaixaSetup();
  const novoInicial = Math.round((setup.initialBalance + diferenca) * 100) / 100;
  await salvarCaixaSetup(novoInicial, setup.startDate);

  const depois = await calcularCaixa();
  if (Math.abs(depois.currentBalance - params.saldoNovo) > 0.009) {
    await salvarCaixaSetup(setup.initialBalance, setup.startDate);
    throw new Error("Não foi possível ajustar o saldo. Nada foi alterado.");
  }

  return { saldoAnterior, diferenca };
}

/**
 * Apaga o histórico de ajustes de saldo SEM mudar o saldo atual:
 * o total dos ajustes é somado ao saldo de partida (cash_setup)
 * e depois os lançamentos de ajuste são removidos.
 */
export async function limparAjustesSaldo() {
  const atual = await calcularCaixa();
  const ids = atual.adjustments.map((a: AnyRow) => a.id);
  if (ids.length === 0) return { quantidade: 0, saldo: atual.currentBalance };

  const setup = await carregarCaixaSetup();
  const novoInicial =
    Math.round((setup.initialBalance + atual.adjustmentsTotal) * 100) / 100;

  await salvarCaixaSetup(novoInicial, setup.startDate);

  const { data: apagados, error } = await supabase
    .from("cash_transactions")
    .delete()
    .in("id", ids)
    .select("id");

  if (error || (apagados || []).length === 0) {
    // Nada foi apagado: volta o saldo de partida para não contar o ajuste duas vezes
    await salvarCaixaSetup(setup.initialBalance, setup.startDate);
    throw error || new Error("Sem permissão para apagar os ajustes. Nada foi alterado.");
  }

  const depois = await calcularCaixa();
  if (Math.abs(depois.currentBalance - atual.currentBalance) > 0.009) {
    throw new Error(
      `Atenção: o saldo mudou de ${atual.currentBalance.toFixed(2)} para ${depois.currentBalance.toFixed(2)} ao limpar os ajustes. Confira o caixa.`
    );
  }
  return { quantidade: ids.length, saldo: depois.currentBalance };
}

export type CaixaResultado =Awaited<ReturnType<typeof calcularCaixa>>;
