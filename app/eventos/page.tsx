"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { lerObservacoes, montarObservacoes, linkTelefone, textoHorario } from "@/lib/contato";
import {
  ehSinal,
  ehPagamentoEvento,
  isSignal,
  PAGAMENTO_DESC,
  QUITACAO_SEM_CAIXA,
  carregarCaixaSetup,
} from "@/lib/caixa";
import {
  semanaAtual,
  moverSemana,
  inicioDaSemana,
  fimDaSemana,
  dataISO,
  diaAnteriorISO,
} from "@/lib/semana";

/*
 * EVENTOS
 *
 * Cadastro e edição dos eventos: nome, data, horário, local, valor cobrado,
 * sinal (valor + data em que foi recebido), data prevista do restante
 * (ou do recebimento total, quando não há sinal) e contato do responsável.
 *
 * Botão "Receber": lança pagamentos feitos antes do fechamento (cliente que
 * quita antes do evento ou que paga um pouco por mês). Cada pagamento entra
 * no Caixa na data em que foi pago e o Fechamento não cobra de novo.
 *
 * O fechamento do evento, os músicos e o recebimento do restante ficam na
 * aba Fechamento. Tudo é sincronizado com a Agenda do Google.
 */

type Template = {
  id: string;
  name: string;
  weekday: number;
  default_amount: number;
  receipt_days_after: number;
  location: string | null;
  active: boolean;
};

type Evento = {
  id: string;
  template_id: string | null;
  name: string;
  event_date: string;
  event_time: string | null;
  location: string | null;
  expected_amount: number;
  expected_receipt_date: string | null;
  status: string;
  notes: string | null;
};

type Receita = {
  id: string;
  event_id: string;
  description: string;
  expected_amount: number;
  actual_amount: number;
  status: string;
};

type Parcela = {
  id: string;
  event_revenue_id: string;
  description: string;
  expected_amount: number;
  actual_amount: number;
  expected_receipt_date: string | null;
  actual_receipt_date: string | null;
  status: string;
};

function moeda(valor: number) {
  return Number(valor || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function numero(valor: string) {
  const s = String(valor || "").trim();
  if (!s) return 0;
  const n = Number(s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s);
  return Number.isFinite(n) ? n : NaN;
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

function adicionarDias(data: string, dias: number) {
  const [a, m, d] = data.split("-").map(Number);
  const dt = new Date(a, m - 1, d);
  dt.setDate(dt.getDate() + dias);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function diaSemana(data: string) {
  const [a, m, d] = data.split("-").map(Number);
  return new Date(a, m - 1, d).getDay();
}

// Miami: valor cobrado padrão de R$ 1.700 (cachê + locação de som, já somados)
const MIAMI_TOTAL = 1700;
const MIAMI = [{ description: "Evento", expected_amount: MIAMI_TOTAL }];
function ehMiami(nome: string | null | undefined) {
  return String(nome || "").toLowerCase().includes("miami");
}

const DIAS = ["Todo domingo", "Toda segunda", "Toda terça", "Toda quarta", "Toda quinta", "Toda sexta", "Todo sábado"];

const STATUS: Record<string, { rotulo: string; classe: string }> = {
  agendado: { rotulo: "Agendado", classe: "bg-blue-100 text-blue-700" },
  aguardando: { rotulo: "Aguardando fechamento", classe: "bg-amber-100 text-amber-800" },
  realizado: { rotulo: "Realizado", classe: "bg-green-100 text-green-700" },
  nao_realizado: { rotulo: "Não realizado", classe: "bg-red-100 text-red-700" },
};

const SITUACAO: Record<"quitado" | "encerrado" | "parcial" | "aberto", { rotulo: string; classe: string }> = {
  quitado: { rotulo: "Quitado", classe: "bg-green-600 text-white" },
  encerrado: { rotulo: "Fechado", classe: "bg-orange-100 text-orange-800" },
  parcial: { rotulo: "Pago em parte", classe: "bg-amber-100 text-amber-800" },
  aberto: { rotulo: "A receber", classe: "bg-slate-100 text-slate-600" },
};

const FORM_VAZIO = {
  templateId: "",
  nome: "",
  data: "",
  horario: "",
  termino: "",
  local: "",
  valor: "",
  dataRestante: "",
  responsavel: "",
  telefone: "",
  observacoes: "",
  novoValor: "",
  novaData: "",
};

export default function EventosPage() {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [eventos, setEventos] = useState<Evento[]>([]);
  const [receitas, setReceitas] = useState<Receita[]>([]);
  const [parcelas, setParcelas] = useState<Parcela[]>([]);

  const [ano, setAno] = useState(new Date().getFullYear());
  const [busca, setBusca] = useState("");
  // "semana" = eventos da semana escolhida (abre na semana de hoje)
  // "proximos" = tudo que ainda não foi fechado; "arquivados" = já fechados
  const [modo, setModo] = useState<"semana" | "proximos" | "arquivados">("semana");
  const verRealizados = modo === "arquivados";
  const [semana, setSemana] = useState(() => semanaAtual());
  const semanaIni = dataISO(inicioDaSemana(new Date(`${semana}T12:00:00`)));
  const semanaFim = dataISO(fimDaSemana(new Date(`${semana}T12:00:00`)));
  const [semanasFechadas, setSemanasFechadas] = useState<Set<string>>(new Set());

  const [formAberto, setFormAberto] = useState(false);
  const [editando, setEditando] = useState<Evento | null>(null);
  const [form, setForm] = useState(FORM_VAZIO);
  const [salvando, setSalvando] = useState(false);
  const formRef = useRef<HTMLElement | null>(null);
  const [carregado, setCarregado] = useState(false);

  const [mensagem, setMensagem] = useState("");
  const [erro, setErro] = useState("");
  const [gerando, setGerando] = useState(false);

  // Recebimentos digitados num evento novo (gravados ao cadastrar)
  const [novosPagamentos, setNovosPagamentos] = useState<{ valor: number; data: string }[]>([]);
  const [salvandoPgto, setSalvandoPgto] = useState(false);
  // Evento já quitado: mostra o campo para lançar valor a mais
  const [mostrarExtra, setMostrarExtra] = useState(false);
  // Recebimento sendo corrigido (valor e data)
  const [editandoRec, setEditandoRec] = useState<{ id: string; valor: string; data: string } | null>(null);

  // ---------------------------------------------------------
  // CARREGAMENTO
  // ---------------------------------------------------------
  async function carregarTemplates(): Promise<Template[]> {
    const { data, error } = await supabase
      .from("recurring_event_templates")
      .select("*")
      .eq("active", true)
      .order("weekday");
    if (error) {
      console.error(error);
      return [];
    }
    setTemplates(data || []);
    return data || [];
  }

  async function carregarEventos() {
    const { data, error } = await supabase
      .from("events")
      .select("id,template_id,name,event_date,event_time,location,expected_amount,expected_receipt_date,status,notes")
      .order("event_date", { ascending: true });

    if (error) {
      console.error(error);
      setErro("Erro ao carregar os eventos.");
      return;
    }

    const lista = (data || []) as Evento[];
    setEventos(lista);

    const { data: rec, error: recError } = await supabase
      .from("event_revenues")
      .select("id,event_id,description,expected_amount,actual_amount,status");
    if (recError) {
      console.error(recError);
      return;
    }
    setReceitas((rec || []) as Receita[]);

    const { data: par, error: parError } = await supabase
      .from("event_revenue_receipts")
      .select("id,event_revenue_id,description,expected_amount,actual_amount,expected_receipt_date,actual_receipt_date,status");
    if (parError) {
      console.error(parError);
      return;
    }
    setParcelas((par || []) as Parcela[]);

    // Semanas já fechadas: os eventos delas vão para "Arquivados"
    const { data: fech, error: fechError } = await supabase
      .from("weekly_closings")
      .select("week_start");
    if (fechError) {
      console.error(fechError);
      return;
    }
    setSemanasFechadas(new Set(((fech || []) as any[]).map((f) => String(f.week_start).slice(0, 10))));
    setCarregado(true);
  }

  // ---------------------------------------------------------
  // EVENTOS RECORRENTES (Lapa, Miami...)
  // Mantém as próximas ocorrências criadas automaticamente.
  // ---------------------------------------------------------
  async function receitasDoTemplate(template: Template, eventId: string, data: string) {
    // Miami é fixo: R$ 1.300 de cachê + R$ 400 de aluguel de som
    if (ehMiami(template.name)) {
      return MIAMI.map((r) => ({
        event_id: eventId,
        ...r,
        actual_amount: 0,
        confirmed: true,
        status: "pendente",
        expected_receipt_date: adicionarDias(data, 1),
      }));
    }

    const { data: modelos, error } = await supabase
      .from("recurring_event_revenue_templates")
      .select("description, default_amount, receipt_days_after")
      .eq("template_id", template.id)
      .eq("active", true)
      .order("created_at", { ascending: true });

    if (error) throw error;

    if (modelos && modelos.length > 0) {
      return modelos.map((r) => ({
        event_id: eventId,
        description: r.description,
        expected_amount: Number(r.default_amount || 0),
        actual_amount: 0,
        confirmed: true,
        status: "pendente",
        expected_receipt_date: adicionarDias(data, Number(r.receipt_days_after || 0)),
      }));
    }

    return [
      {
        event_id: eventId,
        description: "Evento",
        expected_amount: Number(template.default_amount || 0),
        actual_amount: 0,
        confirmed: true,
        status: "pendente",
        expected_receipt_date: adicionarDias(data, Number(template.receipt_days_after || 0)),
      },
    ];
  }

  async function gerarProximasOcorrencias(modelos = templates, anoAlvo?: number) {
    if (modelos.length === 0) return;

    setGerando(true);

    try {
      const anoAtual = new Date().getFullYear();
      const futuro = !!anoAlvo && anoAlvo > anoAtual;
      const inicio = futuro ? `${anoAlvo}-01-01` : hojeISO();
      const fim = futuro ? `${anoAlvo}-12-31` : adicionarDias(inicio, 35);

      const { data: existentes, error } = await supabase
        .from("events")
        .select("template_id, event_date")
        .in("template_id", modelos.map((t) => t.id))
        .gte("event_date", inicio)
        .lte("event_date", fim);

      if (error) throw error;

      const jaExiste = new Set((existentes || []).map((e) => `${e.template_id}|${e.event_date}`));

      for (const template of modelos) {
        let encontrados = 0;

        for (let i = 0; i <= (futuro ? 364 : 35) && encontrados < 5; i++) {
          const data = adicionarDias(inicio, i);
          if (diaSemana(data) !== Number(template.weekday)) continue;

          const chave = `${template.id}|${data}`;
          if (jaExiste.has(chave)) {
            encontrados += 1;
            continue;
          }

          // UNIQUE (template_id, event_date) evita duplicar
          const { data: criado, error: criarErro } = await supabase
            .from("events")
            .upsert(
              {
                template_id: template.id,
                name: template.name,
                event_date: data,
                location: template.location || null,
                expected_amount: ehMiami(template.name) ? MIAMI_TOTAL : Number(template.default_amount || 0),
                actual_amount: null,
                expected_receipt_date: adicionarDias(data, Number(template.receipt_days_after || 0)),
                actual_receipt_date: null,
                status: "agendado",
                notes: "Ocorrência criada automaticamente pelo sistema.",
              },
              { onConflict: "template_id,event_date", ignoreDuplicates: true }
            )
            .select("id")
            .maybeSingle();

          if (criarErro) throw criarErro;

          if (criado) {
            const linhas = await receitasDoTemplate(template, criado.id, data);
            const { error: recErro } = await supabase.from("event_revenues").insert(linhas);
            if (recErro) {
              await supabase.from("events").delete().eq("id", criado.id);
              throw recErro;
            }
          }

          jaExiste.add(chave);
          encontrados += 1;
        }
      }

      await carregarEventos();
    } catch (e: any) {
      console.error(e);
      setErro(`Erro ao gerar eventos recorrentes: ${e?.message || "erro desconhecido"}`);
    } finally {
      setGerando(false);
    }
  }

  useEffect(() => {
    (async () => {
      const modelos = await carregarTemplates();
      await carregarEventos();
      if (modelos.length > 0) await gerarProximasOcorrencias(modelos);
    })();
  }, []);

  useEffect(() => {
    if (templates.length === 0) return;
    if (ano > new Date().getFullYear()) gerarProximasOcorrencias(templates, ano);
  }, [ano, templates.length]);

  useEffect(() => {
    if (!formAberto) return;
    const t = window.setTimeout(
      () => formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      60
    );
    return () => window.clearTimeout(t);
  }, [formAberto, editando]);

  // ---------------------------------------------------------
  // DADOS DE CADA EVENTO (valor, sinal, restante)
  // ---------------------------------------------------------
  function resumoFinanceiro(evento: Evento) {
    const rec = receitas.filter((r) => r.event_id === evento.id);
    const ids = new Set(rec.map((r) => r.id));
    const par = parcelas.filter((p) => ids.has(p.event_revenue_id));
    const sinais = par.filter((p) => ehSinal(p.description) && p.status === "recebido");
    const sinal = sinais.reduce((s, p) => s + Number(p.actual_amount || p.expected_amount || 0), 0);
    const dataSinal = sinais.map((p) => p.actual_receipt_date).filter(Boolean).sort()[0] || null;
    // Tudo o que já foi recebido (sinal, pagamentos e o que entrou no fechamento)
    const ativas = rec.filter((r) => r.status !== "cancelado");

    // Evento com mais de uma receita (ex.: Miami = evento + aluguel de som): soma todas
    const valor =
      ativas.length > 1
        ? ativas.reduce((s, r) => s + Number(r.expected_amount || 0), 0)
        : Number(evento.expected_amount || 0);
    const idsAtivas = new Set(ativas.map((r) => r.id));
    let recebido = 0;
    for (const r of ativas) {
      const recebidas = par.filter((p) => p.event_revenue_id === r.id && p.status === "recebido");
      const soma = recebidas.reduce((s, p) => s + Number(p.actual_amount || 0), 0);
      // Receita antiga marcada como recebida, sem as parcelas gravadas
      const legado = r.status === "recebido" && !recebidas.some((p) => !ehSinal(p.description));
      recebido += legado ? Math.max(soma, Number(r.actual_amount || 0)) : soma;
    }

    const historico = par
      .filter((p) => p.status === "recebido" && idsAtivas.has(p.event_revenue_id))
      .map((p) => ({
        id: p.id,
        rotulo: ehSinal(p.description)
          ? "Sinal"
          : ehPagamentoEvento(p.description)
            ? "Pagamento"
            : "Recebido no fechamento",
        valor: Number(p.actual_amount || 0),
        data: p.actual_receipt_date,
        excluivel: true,
      }))
      .sort((a, b) => String(a.data || "").localeCompare(String(b.data || "")));

    // Receita marcada como recebida (no Fechamento ou em "Encerrar com o que
    // recebi"): o evento está fechado mesmo que tenha vindo menos que o cobrado.
    // Evento fechado = semana fechada no Fechamento (ou receita dada como
    // recebida). Fechado é fechado: o que não veio não fica como "falta".
    const encerrado =
      arquivado(evento) || (ativas.length > 0 && ativas.every((r) => r.status === "recebido"));
    const diferenca = Math.round((valor - recebido) * 100) / 100;
    const falta = encerrado ? 0 : Math.max(diferenca, 0);
    // Fechado recebendo menos que o cobrado (ex.: Lapa pagou 800 de 1.000)
    const menos = encerrado ? Math.max(diferenca, 0) : 0;
    // Recebido a mais que o cobrado (agrado do cliente, Miami/Lapa que pagou a mais)
    const extra = Math.max(-diferenca, 0);

    return {
      receitas: rec,
      parcelas: par,
      valor,
      sinal,
      dataSinal,
      recebido,
      falta,
      menos,
      extra,
      encerrado,
      historico,
      situacao: (menos > 0.009
        ? "encerrado"
        : valor > 0 && falta < 0.01
          ? "quitado"
          : recebido > 0
            ? "parcial"
            : "aberto") as "quitado" | "encerrado" | "parcial" | "aberto",
    };
  }

  /**
   * Data de recebimento antes do início do caixa (ex.: 07/07 digitado no
   * lugar de 07/12) faria o valor sumir do Caixa sem aviso. Só vale para
   * eventos do caixa atual; eventos antigos podem ter datas antigas.
   */
  function avisoDataRecebimento(data: string, dataEvento: string) {
    if (!inicioCaixa || !data || (dataEvento && dataEvento < inicioCaixa)) return "";
    if (data < inicioCaixa)
      return `A data ${dataBR(data)} é antes do início do caixa (${dataBR(
        inicioCaixa
      )}) e o valor não entraria no Caixa. Confira o dia e o mês.`;
    return "";
  }

  // Evento arquivado = a semana dele já foi fechada (ou é de antes do caixa
  // conferido). Enquanto a semana não for fechada ele fica esperando a baixa.
  function arquivado(e: { event_date: string }) {
    const ini = dataISO(inicioDaSemana(new Date(`${e.event_date}T12:00:00`)));
    if (semanasFechadas.has(ini) || semanasFechadas.has(diaAnteriorISO(ini))) return true;
    return !!inicioCaixa && e.event_date < inicioCaixa;
  }

  // Data em que o saldo do caixa foi conferido: o que foi recebido antes
  // disso já está dentro do saldo inicial.
  const [inicioCaixa, setInicioCaixa] = useState<string | null>(null);
  const [quitando, setQuitando] = useState(false);
  useEffect(() => {
    carregarCaixaSetup()
      .then((c) => setInicioCaixa(c.startDate))
      .catch((e) => console.error(e));
  }, []);

  // Eventos já realizados que ainda têm valor a receber (ex.: cliente pagando por mês)
  const emAberto = useMemo(() => {
    const lista = eventos
      .filter((e) => e.status !== "nao_realizado" && arquivado(e))
      .filter((e) => !inicioCaixa || e.event_date >= inicioCaixa)
      .map((e) => resumoFinanceiro(e));
    const comFalta = lista.filter((f) => f.falta > 0);
    return { qtd: comFalta.length, total: comFalta.reduce((s, f) => s + f.falta, 0) };
  }, [eventos, receitas, parcelas, inicioCaixa, semanasFechadas]);

  // Eventos que já passaram e esperam o fechamento da semana
  const aguardandoFechamento = useMemo(
    () => eventos.filter((e) => e.event_date < hojeISO() && !arquivado(e)),
    [eventos, inicioCaixa, semanasFechadas]
  );

  // Eventos de antes do caixa conferido que ainda aparecem em aberto,
  // e recebimentos deles lançados com data nova (entraram no caixa sem dever).
  const antigos = useMemo(() => {
    if (!inicioCaixa) return { eventos: [] as { evento: Evento; falta: number }[], total: 0, corrigir: [] as Parcela[] };
    const lista: { evento: Evento; falta: number }[] = [];
    const corrigir: Parcela[] = [];
    for (const e of eventos) {
      if (e.status === "nao_realizado" || e.event_date >= inicioCaixa) continue;
      const fin = resumoFinanceiro(e);
      if (fin.valor > 0 && fin.falta > 0) lista.push({ evento: e, falta: fin.falta });
      for (const p of fin.parcelas) {
        if (
          p.status === "recebido" &&
          ehPagamentoEvento(p.description) &&
          String(p.actual_receipt_date || "") >= inicioCaixa
        )
          corrigir.push(p);
      }
    }
    return { eventos: lista, total: lista.reduce((s, x) => s + x.falta, 0), corrigir };
  }, [eventos, receitas, parcelas, inicioCaixa]);

  async function quitarAntigos() {
    if (!inicioCaixa) return;
    const corrigirTotal = antigos.corrigir.reduce((s, p) => s + Number(p.actual_amount || 0), 0);
    if (
      !window.confirm(
        (antigos.eventos.length
          ? `Marcar ${antigos.eventos.length} evento(s) de antes de ${dataBR(inicioCaixa)} como pagos (${moeda(antigos.total)}).\n\n`
          : "") +
          (antigos.corrigir.length
            ? `Voltar para a data do evento ${antigos.corrigir.length} recebimento(s) lançado(s) com data nova (${moeda(corrigirTotal)}), tirando do Caixa.\n\n`
            : "") +
          "Esse dinheiro já está no saldo conferido do Caixa, então não entra de novo."
      )
    )
      return;

    setQuitando(true);
    setErro("");
    setMensagem("");
    try {
      // Recebimentos de eventos antigos lançados com data nova
      for (const p of antigos.corrigir) {
        const rec = receitas.find((r) => r.id === p.event_revenue_id);
        const ev = eventos.find((e) => e.id === rec?.event_id);
        if (!ev) continue;
        const { error } = await supabase
          .from("event_revenue_receipts")
          .update({
            actual_receipt_date: ev.event_date,
            expected_receipt_date: ev.event_date,
            notes: `${QUITACAO_SEM_CAIXA} | Evento antigo, já estava no saldo do caixa`,
          })
          .eq("id", p.id);
        if (error) throw error;
        await recalcularReceita(p.event_revenue_id);
      }

      for (const { evento, falta } of antigos.eventos) {
        await lancarPagamento(
          evento.id,
          falta,
          evento.event_date,
          `${QUITACAO_SEM_CAIXA} | Evento antigo, já estava no saldo do caixa`
        );
      }

      const idsGoogle = [
        ...new Set([
          ...antigos.eventos.map((x) => x.evento.id),
          ...antigos.corrigir
            .map((p) => receitas.find((r) => r.id === p.event_revenue_id)?.event_id)
            .filter(Boolean) as string[],
        ]),
      ];
      for (const id of idsGoogle) await sincronizarGoogle(id);

      setMensagem(
        [
          antigos.eventos.length > 0 ? `${antigos.eventos.length} evento(s) antigo(s) marcados como pagos.` : "",
          antigos.corrigir.length > 0
            ? `${antigos.corrigir.length} recebimento(s) voltaram para a data do evento e saíram do Caixa.`
            : "",
          "O Caixa volta ao saldo conferido.",
        ]
          .filter(Boolean)
          .join(" ")
      );
      await carregarEventos();
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível quitar os eventos antigos.");
      await carregarEventos();
    } finally {
      setQuitando(false);
    }
  }

  const anos = useMemo(() => {
    const atual = new Date().getFullYear();
    return Array.from(
      new Set([atual - 1, atual, atual + 1, ...eventos.map((e) => Number(e.event_date.slice(0, 4)))])
    ).sort((a, b) => a - b);
  }, [eventos]);

  const eventosDoAno = useMemo(() => {
    const termo = busca.trim().toLowerCase();

    const chave = (e: Evento) => `${e.event_date}T${e.event_time || "00:00"}`;
    return eventos
      .filter((e) =>
        modo === "semana"
          ? e.event_date >= semanaIni && e.event_date <= semanaFim
          : Number(e.event_date.slice(0, 4)) === ano &&
            (modo === "arquivados" ? arquivado(e) : !arquivado(e))
      )
      .filter((e) => {
        if (!termo) return true;
        const obs = lerObservacoes(e.notes);
        return [e.name, e.location || "", dataBR(e.event_date), obs.responsavel, obs.telefone]
          .join(" ")
          .toLowerCase()
          .includes(termo);
      })
      // Arquivados: o mais recente no topo; os demais em ordem de data
      .sort((a, b) =>
        modo === "arquivados" ? chave(b).localeCompare(chave(a)) : chave(a).localeCompare(chave(b))
      );
  }, [eventos, ano, busca, modo, semanaIni, semanaFim, semanasFechadas, inicioCaixa]);

  const qtdRealizados = eventos.filter(
    (e) => Number(e.event_date.slice(0, 4)) === ano && arquivado(e)
  ).length;

  // ---------------------------------------------------------
  // FORMULÁRIO
  // ---------------------------------------------------------
  function abrirNovo() {
    setEditando(null);
    setForm({ ...FORM_VAZIO, novaData: hojeISO() });
    setNovosPagamentos([]);
    setErro("");
    setMensagem("");
    setFormAberto(true);
  }

  function abrirEdicao(evento: Evento) {
    const fin = resumoFinanceiro(evento);
    const obs = lerObservacoes(evento.notes);

    setEditando(evento);
    setMostrarExtra(false);
    setForm({
      templateId: evento.template_id || "",
      nome: evento.name || "",
      data: evento.event_date || "",
      horario: evento.event_time ? String(evento.event_time).slice(0, 5) : "",
      termino: obs.termino,
      local: evento.location || "",
      valor: String(fin.valor || ""),
      dataRestante: evento.expected_receipt_date || "",
      responsavel: obs.responsavel,
      telefone: obs.telefone,
      observacoes: obs.texto,
      novoValor: "",
      novaData: hojeISO(),
    });
    setEditandoRec(null);
    setErro("");
    setMensagem("");
    setFormAberto(true);
  }

  function escolherTemplate(id: string) {
    const t = templates.find((x) => x.id === id);
    setForm((f) => ({
      ...f,
      templateId: id,
      nome: t ? t.name : f.nome,
      local: t?.location || f.local,
      valor: t ? String(t.default_amount || "") : f.valor,
      dataRestante:
        t && f.data ? adicionarDias(f.data, Number(t.receipt_days_after || 0)) : f.dataRestante,
    }));
  }

  // Eventos com mais de uma receita (ex.: Miami = Evento + Aluguel de som):
  // na tela há um campo só (o total). As outras partes (aluguel de som)
  // ficam com o valor delas e o cachê ("Evento") fica com o resto.
  const receitasForm = useMemo(() => {
    if (!editando) return [] as Receita[];
    return receitas.filter((r) => r.event_id === editando.id && r.status !== "cancelado");
  }, [editando, receitas]);
  const valorBloqueado = receitasForm.length > 1;
  const principalForm = receitasForm.find((r) => r.description === "Evento") || receitasForm[0] || null;
  const outrasForm = receitasForm.filter((r) => r.id !== principalForm?.id);
  const valorOutrasForm = outrasForm.reduce((s, r) => s + Number(r.expected_amount || 0), 0);

  async function sincronizarGoogle(eventId: string) {
    try {
      const r = await fetch("/api/google/calendar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId }),
      });
      const j = await r.json();
      if (j.notConnected) return " (Google Agenda não está conectado)";
      if (!r.ok || !j.success) return ` (não sincronizou com o Google: ${j.error || "erro"})`;
      return j.updated ? " e atualizado na Agenda do Google" : " e enviado para a Agenda do Google";
    } catch {
      return " (não foi possível sincronizar com o Google)";
    }
  }

  async function salvar() {
    setErro("");
    setMensagem("");

    const valor = Math.round(numero(form.valor) * 100) / 100;

    if (!form.nome.trim()) return setErro("Informe o nome do evento.");
    if (!form.data) return setErro("Informe a data do evento.");
    if (!Number.isFinite(valor) || valor <= 0) return setErro("Informe o valor cobrado.");
    if (valorBloqueado && valor < valorOutrasForm)
      return setErro(
        `O valor cobrado não pode ser menor que ${moeda(valorOutrasForm)} (${outrasForm
          .map((r) => r.description.toLowerCase())
          .join(", ")}).`
      );

    // Valor digitado em "Recebimentos" e não adicionado: entra junto
    const digitado = Math.round(numero(form.novoValor) * 100) / 100;
    const aLancar = [
      ...(editando ? [] : novosPagamentos),
      ...(Number.isFinite(digitado) && digitado > 0 ? [{ valor: digitado, data: form.novaData }] : []),
    ];
    if (aLancar.some((x) => !x.data)) return setErro("Informe a data em que recebeu.");
    for (const x of aLancar) { const msg = avisoDataRecebimento(x.data, form.data); if (msg) return setErro(msg); }

    if (form.termino && !form.horario) return setErro("Informe o horário de início.");

    const notas = montarObservacoes({
      termino: form.termino,
      responsavel: form.responsavel,
      telefone: form.telefone,
      texto: form.observacoes,
    });

    setSalvando(true);

    try {
      let eventId: string;

      if (!editando) {
        // ------------------- NOVO -------------------
        const template = templates.find((t) => t.id === form.templateId) || null;

        const { data: criado, error } = await supabase
          .from("events")
          .insert({
            template_id: template?.id || null,
            name: form.nome.trim(),
            event_date: form.data,
            event_time: form.horario || null,
            location: form.local.trim() || null,
            expected_amount: valor,
            actual_amount: null,
            expected_receipt_date: form.dataRestante || null,
            status: "agendado",
            notes: notas,
          })
          .select("id")
          .single();

        if (error || !criado) {
          throw new Error(
            error?.code === "23505"
              ? "Já existe esse evento recorrente nessa data."
              : error?.message || "Evento não criado."
          );
        }

        eventId = criado.id;

        try {
          const linhas = template
            ? await receitasDoTemplate(template, eventId, form.data)
            : [
                {
                  event_id: eventId,
                  description: "Evento",
                  expected_amount: valor,
                  actual_amount: 0,
                  confirmed: true,
                  status: "pendente",
                  expected_receipt_date: form.dataRestante || form.data,
                },
              ];

          if (!template && linhas.length === 1) linhas[0].expected_amount = valor;

          const { data: recCriadas, error: recErro } = await supabase
            .from("event_revenues")
            .insert(linhas)
            .select("id,description");
          if (recErro || !recCriadas?.length) throw recErro || new Error("Receita não criada.");

          const principal =
            recCriadas.find((r) => r.description === "Evento") || recCriadas[0];

          const novasParcelas: any[] = [];
          if (!template && valor > 0) {
            novasParcelas.push({
              event_revenue_id: principal.id,
              description: "Saldo final",
              expected_amount: valor,
              actual_amount: 0,
              expected_receipt_date: form.dataRestante || form.data,
              actual_receipt_date: null,
              status: "pendente",
              payment_method: null,
              notes: null,
            });
          }
          if (novasParcelas.length) {
            const { error: parErro } = await supabase.from("event_revenue_receipts").insert(novasParcelas);
            if (parErro) throw parErro;
          }

        } catch (e) {
          // Não deixa evento "pela metade"
          await supabase.from("events").delete().eq("id", eventId);
          throw e;
        }
      } else {
        // ------------------- EDIÇÃO -------------------
        eventId = editando.id;
        const fin = resumoFinanceiro(editando);

        const atualizacao: Record<string, any> = {
          name: form.nome.trim(),
          event_date: form.data,
          event_time: form.horario || null,
          location: form.local.trim() || null,
          expected_receipt_date: form.dataRestante || null,
          notes: notas,
        };
        atualizacao.expected_amount = valor;

        const { error } = await supabase.from("events").update(atualizacao).eq("id", eventId);
        if (error) throw error;

        // Miami: o aluguel de som fica igual e o cachê fica com o resto do total
        if (valorBloqueado && principalForm) {
          const v = Math.round((valor - valorOutrasForm) * 100) / 100;
          if (Math.abs(v - Number(principalForm.expected_amount || 0)) > 0.009) {
            const { error: eR } = await supabase
              .from("event_revenues")
              .update({ expected_amount: v })
              .eq("id", principalForm.id);
            if (eR) throw eR;
            await recalcularReceita(principalForm.id);
          }
        }

        const ativasFin = fin.receitas.filter((r) => r.status !== "cancelado");
        const principal =
          ativasFin.find((r) => r.description === "Evento") || ativasFin[0] || fin.receitas[0] || null;

        if (principal) {
          if (!valorBloqueado && ativasFin.length <= 1) {
            const { error: e1 } = await supabase
              .from("event_revenues")
              .update({ expected_amount: valor, expected_receipt_date: form.dataRestante || null })
              .eq("id", principal.id);
            if (e1) throw e1;
          }

          // Data prevista do restante ainda pendente
          const pendente = fin.parcelas.find(
            (p) =>
              p.event_revenue_id === principal.id &&
              !isSignal(p.description) &&
              p.status !== "recebido"
          );
          if (pendente) {
            await supabase
              .from("event_revenue_receipts")
              .update({ expected_receipt_date: form.dataRestante || null })
              .eq("id", pendente.id);
          }

          // Total recebido, status e valor que falta
          await recalcularReceita(principal.id);
        }
      }

      for (const x of aLancar) await lancarPagamento(eventId, x.valor, x.data);

      const google = await sincronizarGoogle(eventId);

      setMensagem(`Evento ${editando ? "atualizado" : "cadastrado"}${google}.`);
      setFormAberto(false);
      setEditando(null);
      setForm(FORM_VAZIO);
      setNovosPagamentos([]);
      await carregarEventos();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível salvar o evento.");
    } finally {
      setSalvando(false);
    }
  }

  /**
   * Atualiza a receita com o que realmente foi recebido: total, status
   * (pendente / parcial / recebido) e a parcela pendente do restante.
   */
  async function recalcularReceita(
    receitaId: string,
    ignorarLegado = false,
    // "encerrar" = dar como recebida com o que veio; "reabrir" = voltar a cobrar o que falta
    acao?: "encerrar" | "reabrir"
  ) {
    const { data: rec, error: e1 } = await supabase
      .from("event_revenues")
      .select("id,expected_amount,actual_amount,status")
      .eq("id", receitaId)
      .single();
    if (e1 || !rec) throw e1 || new Error("Receita não encontrada.");

    const { data: pars, error: e2 } = await supabase
      .from("event_revenue_receipts")
      .select("id,description,actual_amount,actual_receipt_date,status")
      .eq("event_revenue_id", receitaId);
    if (e2) throw e2;

    const lista = (pars || []) as any[];
    const recebidas = lista.filter((p) => p.status === "recebido");
    const soma = recebidas.reduce((s, p) => s + Number(p.actual_amount || 0), 0);

    // Receita antiga marcada como recebida sem parcelas gravadas: não mexe
    const legado =
      !ignorarLegado &&
      !acao &&
      rec.status === "recebido" &&
      !recebidas.some((p) => !ehSinal(p.description)) &&
      Number(rec.actual_amount || 0) > soma + 0.009;
    if (legado || rec.status === "cancelado") return;

    const previsto = Number(rec.expected_amount || 0);
    const falta = Math.max(Math.round((previsto - soma) * 100) / 100, 0);
    // Já estava fechada (no Fechamento ou em "Encerrar com o que recebi"):
    // editar um valor não reabre a cobrança; só o botão "Reabrir".
    const fechada =
      acao === "encerrar" || (acao !== "reabrir" && rec.status === "recebido" && soma > 0.009);

    // Parcela pendente do restante acompanha o que falta
    const pendentes = lista.filter((p) => p.status !== "recebido" && !isSignal(p.description));
    if (pendentes.length > 0) {
      if (falta < 0.01 || fechada) {
        const { error } = await supabase
          .from("event_revenue_receipts")
          .delete()
          .in("id", pendentes.map((p) => p.id));
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from("event_revenue_receipts")
          .update({ expected_amount: falta })
          .eq("id", pendentes[0].id);
        if (error) throw error;
      }
    }

    const quitado = (previsto > 0 && falta < 0.01) || fechada;
    const ultimaData =
      recebidas.map((p) => p.actual_receipt_date).filter(Boolean).sort().at(-1) || null;

    const { error } = await supabase
      .from("event_revenues")
      .update({
        actual_amount: soma,
        status: quitado ? "recebido" : soma > 0 ? "parcial" : "pendente",
        actual_receipt_date: quitado ? ultimaData : null,
      })
      .eq("id", receitaId);
    if (error) throw error;
  }

  /**
   * Grava um pagamento do evento (lê receitas e parcelas direto do banco).
   * Distribui entre as receitas (ex.: evento + aluguel de som), começando
   * pela principal, e atualiza o que falta.
   */
  /** Cria a receita "Evento" de um evento que ficou sem nenhuma. */
  async function criarReceitaPrincipal(eventId: string) {
    const { data: ev, error: eEv } = await supabase
      .from("events")
      .select("event_date,expected_amount,expected_receipt_date")
      .eq("id", eventId)
      .single();
    if (eEv || !ev) throw eEv || new Error("Evento não encontrado.");
    const { data: criada, error } = await supabase
      .from("event_revenues")
      .insert({
        event_id: eventId,
        description: "Evento",
        expected_amount: Number(ev.expected_amount || 0),
        actual_amount: 0,
        confirmed: true,
        status: "pendente",
        expected_receipt_date: ev.expected_receipt_date || ev.event_date,
      })
      .select("id,description,expected_amount,status")
      .single();
    if (error || !criada) throw error || new Error("Receita não criada.");
    return criada as any;
  }

  async function lancarPagamento(
    eventId: string,
    valor: number,
    data: string,
    notas = "Pagamento lançado na aba Eventos"
  ) {
    const { data: recs, error: e1 } = await supabase
      .from("event_revenues")
      .select("id,description,expected_amount,status")
      .eq("event_id", eventId)
      .order("created_at", { ascending: true });
    if (e1) throw e1;

    const ativas = ((recs || []) as any[]).filter((r) => r.status !== "cancelado");
    let principal = ativas.find((r) => r.description === "Evento") || ativas[0];
    // Evento sem receita (ex.: alguns Lapa antigos): cria com o valor cobrado
    if (!principal) {
      principal = await criarReceitaPrincipal(eventId);
      ativas.push(principal);
    }

    const { data: pars, error: e2 } = await supabase
      .from("event_revenue_receipts")
      .select("event_revenue_id,actual_amount,status")
      .in("event_revenue_id", ativas.map((r) => r.id))
      .eq("status", "recebido");
    if (e2) throw e2;

    const ordem = [principal, ...ativas.filter((r) => r.id !== principal.id)];
    const partes: { receitaId: string; valor: number }[] = [];
    let resto = valor;
    for (const r of ordem) {
      if (resto < 0.01) break;
      const jaRecebido = ((pars || []) as any[])
        .filter((p) => p.event_revenue_id === r.id)
        .reduce((s, p) => s + Number(p.actual_amount || 0), 0);
      const cabe = Math.max(Number(r.expected_amount || 0) - jaRecebido, 0);
      const parte = Math.round(Math.min(cabe, resto) * 100) / 100;
      if (parte > 0) {
        partes.push({ receitaId: r.id, valor: parte });
        resto = Math.round((resto - parte) * 100) / 100;
      }
    }
    if (resto >= 0.01) {
      const p0 = partes.find((x) => x.receitaId === principal.id);
      if (p0) p0.valor = Math.round((p0.valor + resto) * 100) / 100;
      else partes.push({ receitaId: principal.id, valor: resto });
    }

    const { error } = await supabase.from("event_revenue_receipts").insert(
      partes.map((x) => ({
        event_revenue_id: x.receitaId,
        description: PAGAMENTO_DESC,
        expected_amount: x.valor,
        actual_amount: x.valor,
        expected_receipt_date: data,
        actual_receipt_date: data,
        status: "recebido",
        payment_method: null,
        notes: notas,
      }))
    );
    if (error) throw error;

    for (const x of partes) await recalcularReceita(x.receitaId);
  }

  /** Botão "Adicionar" do quadro Recebimentos. */
  async function adicionarRecebimento() {
    setErro("");
    setMensagem("");
    const valor = Math.round(numero(form.novoValor) * 100) / 100;
    const data = form.novaData;

    if (!Number.isFinite(valor) || valor <= 0) return setErro("Digite o valor que recebeu.");
    if (!data) return setErro("Informe a data em que recebeu.");
    { const msg = avisoDataRecebimento(data, editando?.event_date || form.data); if (msg) return setErro(msg); }
    // Valor a mais (agrado / pagou a mais) é normal: o aviso já aparece abaixo do campo
    const aMais = Math.round((valor - restanteForm) * 100) / 100;

    // Evento novo: guarda e grava ao cadastrar
    if (!editando) {
      setNovosPagamentos((l) => [...l, { valor, data }]);
      setForm((f) => ({ ...f, novoValor: "" }));
      return;
    }

    setSalvandoPgto(true);
    try {
      await lancarPagamento(editando.id, valor, data);
      const google = await sincronizarGoogle(editando.id);
      const falta = Math.max(restanteForm - valor, 0);
      setMensagem(
        `${moeda(valor)} recebido em ${dataBR(data)} e lançado no Caixa${
          falta < 0.01 ? ". Evento quitado" : encerradoForm ? "" : `. Falta ${moeda(falta)}`
        }${aMais > 0.009 ? ` (${moeda(aMais)} a mais)` : ""}${google}.`
      );
      setForm((f) => ({ ...f, novoValor: "" }));
      setMostrarExtra(false);
      await carregarEventos();
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível registrar o recebimento.");
    } finally {
      setSalvandoPgto(false);
    }
  }

  async function excluirPagamento(evento: Evento, parcelaId: string, valor: number, data: string | null) {
    if (!window.confirm(`Apagar o recebimento de ${moeda(valor)} (${dataBR(data)})?\n\nEle sai do Caixa.`))
      return;

    setErro("");
    setMensagem("");
    const parcela = parcelas.find((p) => p.id === parcelaId);
    try {
      const { error } = await supabase.from("event_revenue_receipts").delete().eq("id", parcelaId);
      if (error) throw error;
      if (parcela) await recalcularReceita(parcela.event_revenue_id, true);
      const google = await sincronizarGoogle(evento.id);
      setMensagem(`Recebimento de ${moeda(valor)} apagado de "${evento.name}"${google}.`);
      await carregarEventos();
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível apagar o recebimento.");
    }
  }

  /** Corrige valor e/ou data de um recebimento já lançado (o Caixa acompanha). */
  async function salvarEdicaoRecebimento() {
    if (!editando || !editandoRec) return;
    const valor = Math.round(numero(editandoRec.valor) * 100) / 100;
    if (!Number.isFinite(valor) || valor <= 0) return setErro("Digite o valor recebido.");
    if (!editandoRec.data) return setErro("Informe a data em que recebeu.");
    { const msg = avisoDataRecebimento(editandoRec.data, editando.event_date); if (msg) return setErro(msg); }

    const parcela = parcelas.find((p) => p.id === editandoRec.id);
    if (!parcela) return;
    setErro("");
    setMensagem("");
    setSalvandoPgto(true);
    try {
      const { error } = await supabase
        .from("event_revenue_receipts")
        .update({
          actual_amount: valor,
          expected_amount: valor,
          actual_receipt_date: editandoRec.data,
          expected_receipt_date: editandoRec.data,
        })
        .eq("id", parcela.id);
      if (error) throw error;
      await recalcularReceita(parcela.event_revenue_id, true);
      const google = await sincronizarGoogle(editando.id);
      setMensagem(
        `Recebimento corrigido para ${moeda(valor)} em ${dataBR(editandoRec.data)}. O Caixa foi atualizado${google}.`
      );
      setEditandoRec(null);
      await carregarEventos();
    } catch (e: any) {
      console.error(e);
      setErro(e?.message || "Não foi possível corrigir o recebimento.");
    } finally {
      setSalvandoPgto(false);
    }
  }

  async function excluir(evento: Evento) {
    if (
      !window.confirm(
        `Excluir o evento "${evento.name}" de ${dataBR(evento.event_date)}?\n\nEle também será removido da Agenda do Google.`
      )
    )
      return;

    setErro("");
    setMensagem("");

    try {
      await fetch(`/api/google/calendar?eventId=${encodeURIComponent(evento.id)}`, {
        method: "DELETE",
      });
    } catch (e) {
      console.error("Erro ao remover do Google:", e);
    }

    const { error } = await supabase.from("events").delete().eq("id", evento.id);

    if (error) {
      console.error(error);
      setErro("Erro ao excluir o evento.");
      return;
    }

    setMensagem("Evento excluído.");
    await carregarEventos();
  }

  // ---------------------------------------------------------
  // TELA
  // ---------------------------------------------------------
  const valorNum = numero(form.valor);
  const finEditando = editando ? resumoFinanceiro(editando) : null;
  const historicoForm = editando
    ? finEditando?.historico || []
    : novosPagamentos.map((x, i) => ({
        id: `novo-${i}`,
        rotulo: "Recebido",
        valor: x.valor,
        data: x.data as string | null,
        excluivel: true,
      }));
  const valorForm = Number.isFinite(valorNum) ? valorNum : 0;
  const recebidoForm = historicoForm.reduce((s, h) => s + h.valor, 0) +
    (finEditando ? finEditando.recebido - finEditando.historico.reduce((s, h) => s + h.valor, 0) : 0);
  // Fechado recebendo menos (no Fechamento ou em "Encerrar com o que recebi")
  const encerradoForm = !!finEditando?.encerrado;
  const diferencaForm = Math.round((valorForm - recebidoForm) * 100) / 100;
  const faltaForm = encerradoForm ? 0 : Math.max(diferencaForm, 0);
  const menosForm = encerradoForm ? Math.max(diferencaForm, 0) : 0;
  const quitadoForm = (valorForm > 0 && faltaForm < 0.01) || encerradoForm;
  // O que ainda separa o recebido do cobrado (inclui o "a menos" de quem foi encerrado)
  const restanteForm = Math.max(diferencaForm, 0);
  const extraForm = Math.max(-diferencaForm, 0);
  const digitadoNum = numero(form.novoValor);
  const digitadoAMais =
    Number.isFinite(digitadoNum) && digitadoNum > restanteForm + 0.009 ? digitadoNum - restanteForm : 0;

  const campo =
    "w-full rounded-lg border border-slate-400 bg-white px-3 py-2.5 text-base text-slate-900 outline-none focus:border-slate-800 disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400";
  const rotulo = "mb-1 block text-sm font-semibold text-slate-800";

  return (
    <main className="min-h-screen bg-slate-100 p-3 text-slate-800 sm:p-6">
      <div className="mx-auto max-w-7xl">
        {/* CABEÇALHO */}
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold sm:text-3xl">Eventos</h1>
            <p className="text-sm text-slate-600">
              Agenda de shows, valores e contato do responsável.
            </p>
          </div>

          <div className="flex w-full gap-2 sm:w-auto">
            <a
              href="/api/google/auth"
              className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-center text-xs font-bold text-slate-700 sm:flex-none sm:text-sm"
            >
              Conectar Google Agenda
            </a>
            <button
              onClick={abrirNovo}
              className="flex-1 rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white sm:flex-none"
            >
              + Novo evento
            </button>
          </div>
        </div>

        {mensagem && (
          <div className="mb-3 rounded-lg border border-green-300 bg-green-50 p-3 text-sm font-semibold text-green-800">
            {mensagem}
          </div>
        )}
        {erro && !formAberto && (
          <div className="mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-700">
            {erro}
          </div>
        )}

        {/* FORMULÁRIO */}
        {formAberto && (
          <section
            ref={formRef}
            className="mb-4 scroll-mt-16 rounded-xl border border-slate-300 bg-white p-3 shadow-sm sm:p-5"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold">{editando ? "Editar evento" : "Novo evento"}</h2>
                <p className="text-xs text-slate-600">
                  {editando
                    ? "Corrija o que precisar e salve. A Agenda do Google é atualizada junto."
                    : "O evento é enviado automaticamente para a Agenda do Google."}
                </p>
              </div>
              <button
                onClick={() => {
                  setFormAberto(false);
                  setEditando(null);
                  setErro("");
                }}
                className="rounded-lg px-3 py-1.5 text-sm font-bold text-slate-500 hover:bg-slate-100"
              >
                Fechar
              </button>
            </div>

            {erro && (
              <div className="mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-700">
                {erro}
              </div>
            )}

            <div className="grid gap-3 md:grid-cols-2">
              {!editando && templates.length > 0 && (
                <div className="md:col-span-2">
                  <label className={rotulo}>Tipo de evento</label>
                  <select
                    value={form.templateId}
                    onChange={(e) => escolherTemplate(e.target.value)}
                    className={campo}
                  >
                    <option value="">Evento particular</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} (recorrente)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="md:col-span-2">
                <label className={rotulo}>Nome do evento</label>
                <input
                  value={form.nome}
                  onChange={(e) => setForm({ ...form, nome: e.target.value })}
                  placeholder="Ex.: Aniversário da Maria"
                  className={campo}
                />
              </div>

              <div>
                  <label className={rotulo}>Data</label>
                  <input
                    type="date"
                    value={form.data}
                    onChange={(e) => {
                      const data = e.target.value;
                      const t = templates.find((x) => x.id === form.templateId);
                      setForm((f) => ({
                        ...f,
                        data,
                        dataRestante:
                          !editando && t && data
                            ? adicionarDias(data, Number(t.receipt_days_after || 0))
                            : f.dataRestante || (!editando ? data : f.dataRestante),
                      }));
                    }}
                    className={campo}
                  />
              </div>

              <div>
                <label className={rotulo}>Horário</label>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    aria-label="Horário de início"
                    value={form.horario}
                    onChange={(e) => setForm({ ...form, horario: e.target.value })}
                    className={campo}
                  />
                  <span className="shrink-0 text-sm font-semibold text-slate-600">às</span>
                  <input
                    type="time"
                    aria-label="Horário de término"
                    value={form.termino}
                    onChange={(e) => setForm({ ...form, termino: e.target.value })}
                    className={campo}
                  />
                </div>
                {form.horario && form.termino && form.termino <= form.horario && (
                  <p className="mt-1 text-xs text-slate-600">Termina no dia seguinte.</p>
                )}
              </div>

              <div className="md:col-span-2">
                <label className={rotulo}>Local</label>
                <input
                  value={form.local}
                  onChange={(e) => setForm({ ...form, local: e.target.value })}
                  placeholder="Ex.: Salão do clube"
                  className={campo}
                />
              </div>

              {/* FINANCEIRO */}
              <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 md:col-span-2">
                <p className="mb-2 text-sm font-bold text-blue-900">Valores</p>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className={rotulo}>Valor cobrado</label>
                    <input
                      inputMode="decimal"
                      value={form.valor}
                      onChange={(e) => setForm({ ...form, valor: e.target.value })}
                      placeholder="Ex.: 2.500,00"
                      className={campo}
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className={rotulo}>Data prevista para receber o que falta</label>
                    <input
                      type="date"
                      value={form.dataRestante}
                      onChange={(e) => setForm({ ...form, dataRestante: e.target.value })}
                      className={campo}
                    />
                  </div>
                </div>

                {/* RESUMO */}
                {valorForm > 0 && (
                  <>
                    <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-slate-600">Cobrado</div>
                        <div className="text-sm font-bold">{moeda(valorForm)}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-slate-600">Recebido</div>
                        <div className="text-sm font-bold text-green-700">{moeda(recebidoForm)}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2">
                        <div className="text-slate-600">
                          {extraForm > 0 ? "A mais" : menosForm > 0 ? "A menos" : "Falta"}
                        </div>
                        <div
                          className={`text-sm font-bold ${
                            menosForm > 0 ? "text-orange-700" : quitadoForm ? "text-green-700" : "text-blue-700"
                          }`}
                        >
                          {extraForm > 0
                            ? `+${moeda(extraForm)}`
                            : menosForm > 0
                              ? `−${moeda(menosForm)}`
                              : moeda(faltaForm)}
                        </div>
                      </div>
                    </div>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-white">
                      <div
                        className="h-full rounded-full bg-green-600"
                        style={{ width: `${Math.min((recebidoForm / valorForm) * 100, 100)}%` }}
                      />
                    </div>
                  </>
                )}

                {/* RECEBIMENTOS */}
                <div className="mt-3 rounded-lg border border-green-300 bg-white p-3">
                  <p className="mb-2 text-sm font-bold text-green-900">Recebimentos</p>

                  {historicoForm.length > 0 ? (
                    <ul className="mb-3 divide-y divide-slate-100 rounded-lg border border-slate-200 text-sm">
                      {historicoForm.map((h) =>
                        editandoRec?.id === h.id ? (
                          <li key={h.id} className="bg-amber-50 px-3 py-2">
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-800">Valor</label>
                                <input
                                  inputMode="decimal"
                                  value={editandoRec.valor}
                                  onChange={(e) => setEditandoRec({ ...editandoRec, valor: e.target.value })}
                                  className={campo}
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-800">Data</label>
                                <input
                                  type="date"
                                  value={editandoRec.data}
                                  onChange={(e) => setEditandoRec({ ...editandoRec, data: e.target.value })}
                                  className={campo}
                                />
                              </div>
                            </div>
                            <div className="mt-2 flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => setEditandoRec(null)}
                                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700"
                              >
                                Cancelar
                              </button>
                              <button
                                type="button"
                                onClick={salvarEdicaoRecebimento}
                                disabled={salvandoPgto}
                                className="rounded-lg bg-green-700 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
                              >
                                {salvandoPgto ? "Salvando..." : "Salvar correção"}
                              </button>
                            </div>
                          </li>
                        ) : (
                        <li key={h.id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <span className="min-w-0">
                            <span className="font-semibold">{dataBR(h.data)}</span>
                            {h.rotulo !== "Pagamento" && h.rotulo !== "Recebido" && (
                              <span className="text-xs text-slate-500"> · {h.rotulo}</span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            <b className="text-green-700">{moeda(h.valor)}</b>
                            {editando && (
                              <button
                                type="button"
                                onClick={() =>
                                  setEditandoRec({
                                    id: h.id,
                                    valor: h.valor.toFixed(2).replace(".", ","),
                                    data: String(h.data || "").slice(0, 10),
                                  })
                                }
                                title="Corrigir valor ou data"
                                className="rounded px-1.5 text-xs font-bold text-blue-700 hover:bg-blue-50"
                              >
                                Editar
                              </button>
                            )}
                            {h.excluivel && (
                              <button
                                type="button"
                                onClick={() =>
                                  editando
                                    ? excluirPagamento(editando, h.id, h.valor, h.data)
                                    : setNovosPagamentos((l) => l.filter((_, i) => `novo-${i}` !== h.id))
                                }
                                title="Apagar este recebimento"
                                className="rounded px-1.5 text-xs font-bold text-red-600 hover:bg-red-50"
                              >
                                ✕
                              </button>
                            )}
                          </span>
                        </li>
                        )
                      )}
                    </ul>
                  ) : (
                    <p className="mb-3 text-xs text-slate-500">Nenhum valor recebido ainda.</p>
                  )}

                  {quitadoForm && menosForm > 0 ? (
                    <div className="rounded-lg bg-orange-100 p-2 text-center text-sm font-bold text-orange-900">
                      ✓ Evento fechado
                      <span className="font-normal"> · recebeu {moeda(menosForm)} a menos que o cobrado</span>
                    </div>
                  ) : quitadoForm ? (
                    <p className="rounded-lg bg-green-600 p-2 text-center text-sm font-bold text-white">
                      ✓ Evento quitado
                      {extraForm > 0 && <span className="font-normal"> · recebeu {moeda(extraForm)} a mais</span>}
                    </p>
                  ) : null}
                  {quitadoForm && !mostrarExtra && (
                    <button
                      type="button"
                      onClick={() => setMostrarExtra(true)}
                      className="mt-2 text-xs font-bold text-green-800 underline"
                    >
                      {menosForm > 0
                        ? "+ Lançar outro valor recebido"
                        : "+ Recebi um valor a mais (agrado / pagou a mais)"}
                    </button>
                  )}
                  {(!quitadoForm || mostrarExtra) && (
                    <div className={quitadoForm ? "mt-3" : ""}>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                        <div>
                          <label className="mb-1 block text-xs font-semibold text-slate-800">Valor recebido</label>
                          <input
                            inputMode="decimal"
                            value={form.novoValor}
                            onChange={(e) =>
                              setForm({ ...form, novoValor: e.target.value, novaData: form.novaData || hojeISO() })
                            }
                            placeholder="0,00"
                            className={campo}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-xs font-semibold text-slate-800">Data</label>
                          <input
                            type="date"
                            value={form.novaData}
                            onChange={(e) => setForm({ ...form, novaData: e.target.value })}
                            className={campo}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={adicionarRecebimento}
                          disabled={salvandoPgto}
                          className="col-span-2 rounded-lg bg-green-700 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50 sm:col-span-1"
                        >
                          {salvandoPgto ? "Salvando..." : "Adicionar"}
                        </button>
                      </div>
                      {digitadoAMais > 0 && (
                        <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800">
                          {moeda(digitadoAMais)} a mais que o cobrado (agrado / pagou a mais). Entra no Caixa
                          normalmente.
                        </p>
                      )}
                      {valorForm > 0 && !quitadoForm && (
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              novoValor: faltaForm.toFixed(2).replace(".", ","),
                              novaData: form.novaData || hojeISO(),
                            })
                          }
                          className="mt-2 text-xs font-bold text-green-800 underline"
                        >
                          Recebi tudo o que falta ({moeda(faltaForm)})
                        </button>
                      )}
                    </div>
                  )}
                  <p className="mt-2 text-[11px] text-slate-500">
                    Cada valor abate do cobrado, entra no Caixa na data informada e vai para a Agenda do Google.
                  </p>
                </div>
              </div>

              {/* CONTATO */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 md:col-span-2">
                <p className="mb-2 text-sm font-bold text-slate-800">
                  Responsável pelo evento <span className="font-normal text-slate-600">(opcional)</span>
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={rotulo}>Nome</label>
                    <input
                      value={form.responsavel}
                      onChange={(e) => setForm({ ...form, responsavel: e.target.value })}
                      placeholder="Ex.: Maria Souza"
                      className={campo}
                    />
                  </div>
                  <div>
                    <label className={rotulo}>Telefone</label>
                    <input
                      type="tel"
                      inputMode="tel"
                      value={form.telefone}
                      onChange={(e) => setForm({ ...form, telefone: e.target.value })}
                      placeholder="Ex.: (32) 99999-0000"
                      className={campo}
                    />
                  </div>
                </div>
              </div>

              <div className="md:col-span-2">
                <label className={rotulo}>Observações</label>
                <textarea
                  rows={3}
                  value={form.observacoes}
                  onChange={(e) => setForm({ ...form, observacoes: e.target.value })}
                  placeholder="Informações extras do evento"
                  className={campo}
                />
              </div>
            </div>

            <div className="mt-4 flex gap-2 sm:justify-end">
              <button
                onClick={() => {
                  setFormAberto(false);
                  setEditando(null);
                  setErro("");
                }}
                className="flex-1 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-bold text-slate-700 sm:flex-none"
              >
                Cancelar
              </button>
              <button
                onClick={salvar}
                disabled={salvando}
                className="flex-1 rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-bold text-white disabled:opacity-50 sm:flex-none"
              >
                {salvando ? "Salvando..." : editando ? "Salvar alterações" : "Cadastrar evento"}
              </button>
            </div>
          </section>
        )}

        {/* VISUALIZAÇÃO: semana / próximos / arquivados */}
        <div className="mb-2 grid grid-cols-3 gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {(
            [
              ["semana", "Semana"],
              ["proximos", "Todos os próximos"],
              ["arquivados", `Arquivados (${qtdRealizados})`],
            ] as const
          ).map(([m, texto]) => (
            <button
              key={m}
              onClick={() => setModo(m)}
              className={`rounded-lg px-2 py-2 text-xs font-bold ${
                modo === m ? "bg-slate-900 text-white" : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              {texto}
            </button>
          ))}
        </div>

        {/* FILTROS */}
        {modo === "semana" ? (
          <section className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm">
            <button
              onClick={() => setSemana((s) => moverSemana(s, -1))}
              title="Semana anterior"
              className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold"
            >
              ←<span className="hidden sm:inline"> Semana anterior</span>
            </button>
            <div className="text-center">
              <p className="text-[11px] font-semibold leading-tight text-slate-500">Semana</p>
              <p className="text-base font-bold sm:text-lg">
                {dataBR(semanaIni)} até {dataBR(semanaFim)}
              </p>
              <p className="text-[11px] leading-tight text-slate-500">
                {semanasFechadas.has(semanaIni) || semanasFechadas.has(diaAnteriorISO(semanaIni))
                  ? "Semana fechada"
                  : "Semana ainda não fechada"}
              </p>
              {semanaIni !== dataISO(inicioDaSemana(new Date())) && (
                <button onClick={() => setSemana(semanaAtual())} className="text-xs font-semibold text-blue-600">
                  Ir para a semana atual
                </button>
              )}
            </div>
            <button
              onClick={() => setSemana((s) => moverSemana(s, 1))}
              title="Próxima semana"
              className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold"
            >
              <span className="hidden sm:inline">Próxima semana </span>→
            </button>
          </section>
        ) : (
          <section className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm">
            <select
              value={ano}
              onChange={(e) => setAno(Number(e.target.value))}
              className="rounded-lg border border-slate-300 px-2 py-2 text-sm font-semibold"
            >
              {anos.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>

            <input
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              placeholder="Buscar evento, local ou responsável"
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </section>
        )}

        {aguardandoFechamento.some((e) => e.event_date < semanaIni) && modo === "semana" && (
          <button
            onClick={() => setModo("proximos")}
            className="mb-3 flex w-full items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-left text-xs text-amber-900"
          >
            <span>
              <b>{aguardandoFechamento.filter((e) => e.event_date < semanaIni).length}</b> evento(s) de semanas
              anteriores aguardando o fechamento.
            </span>
            <span className="shrink-0 font-bold underline">Ver</span>
          </button>
        )}

        {templates.length > 0 && !verRealizados && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-900">
            <span>
              Recorrentes criados automaticamente:{" "}
              {templates.map((t) => `${t.name} (${DIAS[Number(t.weekday)] || "-"})`).join(" · ")}
            </span>
            <button
              onClick={() => gerarProximasOcorrencias()}
              disabled={gerando}
              className="font-bold underline disabled:opacity-50"
            >
              {gerando ? "Atualizando..." : "Atualizar"}
            </button>
          </div>
        )}

        {antigos.eventos.length + antigos.corrigir.length > 0 && inicioCaixa && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-green-300 bg-green-50 px-3 py-2 text-xs text-green-900">
            <span>
              {antigos.eventos.length > 0 && (
                <>
                  <b>{antigos.eventos.length}</b> evento(s) de antes de {dataBR(inicioCaixa)} sem pagamento
                  registrado ({moeda(antigos.total)}).{" "}
                </>
              )}
              {antigos.corrigir.length > 0 && (
                <>
                  {moeda(antigos.corrigir.reduce((s, p) => s + Number(p.actual_amount || 0), 0))} lançado com
                  data nova em evento de antes de {dataBR(inicioCaixa)} (
                  {[
                    ...new Set(
                      antigos.corrigir.map(
                        (p) =>
                          eventos.find((e) => e.id === receitas.find((r) => r.id === p.event_revenue_id)?.event_id)
                            ?.name || "evento"
                      )
                    ),
                  ].join(", ")}
                  ) entrou no Caixa.{" "}
                </>
              )}
              Esse dinheiro já está no saldo conferido do Caixa.
            </span>
            <button
              onClick={quitarAntigos}
              disabled={quitando}
              className="shrink-0 rounded-lg bg-green-700 px-3 py-1.5 font-bold text-white disabled:opacity-50"
            >
              {quitando
                ? "Corrigindo..."
                : antigos.eventos.length > 0
                  ? "Marcar todos como pagos"
                  : "Corrigir (tirar do Caixa)"}
            </button>
          </div>
        )}

        {emAberto.qtd > 0 && !verRealizados && (
          <button
            onClick={() => setModo("arquivados")}
            className="mb-3 flex w-full items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-left text-xs text-amber-900"
          >
            <span>
              <b>{emAberto.qtd}</b> {emAberto.qtd === 1 ? "evento realizado ainda tem" : "eventos realizados ainda têm"}{" "}
              valor a receber: <b>{moeda(emAberto.total)}</b> (lance no Fechamento da semana ou no evento)
            </span>
            <span className="shrink-0 font-bold underline">Ver</span>
          </button>
        )}

        {/* LISTA */}
        {eventosDoAno.length === 0 ? (
          <div className="rounded-xl bg-white p-8 text-center text-sm text-slate-500 shadow-sm">
            {!carregado
              ? "Carregando eventos..."
              : modo === "semana"
              ? `Nenhum evento nesta semana (${dataBR(semanaIni)} a ${dataBR(semanaFim)}).`
              : `Nenhum evento ${verRealizados ? "arquivado" : "a fechar"} em ${ano}.`}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:divide-y lg:divide-slate-100">
            {/* Cabeçalho das colunas (computador) */}
            <div className="hidden grid-cols-[56px_minmax(0,1fr)_110px_120px_120px_110px_150px] items-center gap-3 bg-slate-50 px-4 py-2 text-[11px] font-bold uppercase tracking-wide text-slate-500 lg:grid">
              <div>Data</div>
              <div>Evento</div>
              <div className="text-right">Cobrado</div>
              <div className="text-right">Já recebido</div>
              <div className="text-right">Falta</div>
              <div className="text-center">Status</div>
              <div className="text-right">Ações</div>
            </div>

            {eventosDoAno.map((evento) => {
              const fin = resumoFinanceiro(evento);
              const obs = lerObservacoes(evento.notes);
              // Já passou e a semana não foi fechada: aguardando o fechamento.
              // Semana fechada e ficou "agendado": mostra como realizado.
              const statusTela = !arquivado(evento)
                ? evento.event_date < hojeISO() && evento.status !== "nao_realizado"
                  ? "aguardando"
                  : evento.status === "nao_realizado"
                    ? "nao_realizado"
                    : "agendado"
                : evento.status === "agendado"
                  ? "realizado"
                  : evento.status;
              const st = STATUS[statusTela] || { rotulo: evento.status, classe: "bg-slate-100 text-slate-700" };
              const [a, m, d] = evento.event_date.split("-").map(Number);
              const dt = new Date(a, m - 1, d);
              const mostrarObs = obs.texto && !obs.texto.startsWith("Ocorrência criada automaticamente");

              const caixaData = (
                <div className="flex h-14 w-12 shrink-0 flex-col items-center justify-center rounded-lg border border-slate-300 bg-slate-50">
                  <span className="text-[10px] font-bold uppercase text-slate-500">
                    {dt.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")}
                  </span>
                  <span className="text-lg font-extrabold leading-5">{String(d).padStart(2, "0")}</span>
                  <span className="text-[10px] font-semibold uppercase text-slate-500">
                    {dt.toLocaleDateString("pt-BR", { month: "short" }).replace(".", "")}
                  </span>
                </div>
              );

              const contato = (obs.responsavel || obs.telefone) && (
                <p className="mt-1 text-xs text-slate-700">
                  👤 {obs.responsavel || "Responsável"}
                  {obs.telefone && (
                    <>
                      {" · "}
                      <a href={linkTelefone(obs.telefone)} className="font-semibold text-blue-700 underline">
                        {obs.telefone}
                      </a>
                    </>
                  )}
                </p>
              );

              const pago = SITUACAO[fin.situacao];

              const botoes = (classe: string) => (
                <>
                  <button
                    onClick={() => abrirEdicao(evento)}
                    className={`${classe} rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-800 hover:bg-slate-200`}
                  >
                    Editar
                  </button>
                  <button
                    onClick={() => excluir(evento)}
                    className={`${classe} rounded-lg bg-red-50 px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-100`}
                  >
                    Excluir
                  </button>
                </>
              );

              return (
                <div key={evento.id} className="border-b border-slate-100 last:border-0 lg:border-0">
                  {/* ===== COMPUTADOR: uma linha por evento ===== */}
                  <div className="hidden grid-cols-[56px_minmax(0,1fr)_110px_120px_120px_110px_150px] items-center gap-3 px-4 py-3 hover:bg-slate-50 lg:grid">
                    {caixaData}

                    <div className="min-w-0">
                      <h3 className="truncate font-bold">{evento.name}</h3>
                      <p className="truncate text-xs text-slate-600">
                        {evento.event_time ? `${textoHorario(evento.event_time, obs.termino)} · ` : ""}
                        {evento.location || "Local não informado"}
                      </p>
                      {contato}
                      {mostrarObs && <p className="truncate text-xs text-slate-500">📝 {obs.texto}</p>}
                    </div>

                    <div className="text-right text-sm font-bold">{moeda(fin.valor)}</div>

                    <div className="text-right">
                      <div className={`text-sm font-bold ${fin.recebido > 0 ? "text-green-700" : "text-slate-400"}`}>
                        {fin.recebido > 0 ? moeda(fin.recebido) : "—"}
                      </div>
                      {fin.historico.length > 0 && (
                        <div className="text-[11px] text-slate-500">
                          {fin.historico.length} {fin.historico.length === 1 ? "pagamento" : "pagamentos"}
                        </div>
                      )}
                    </div>

                    <div className="text-right">
                      <div className={`text-sm font-bold ${fin.falta > 0 ? "text-blue-700" : "text-green-700"}`}>
                        {fin.falta > 0 ? moeda(fin.falta) : fin.extra > 0 ? `+${moeda(fin.extra)} a mais` : fin.menos > 0 ? `−${moeda(fin.menos)} a menos` : "Nada"}
                      </div>
                      {fin.falta > 0 && evento.expected_receipt_date && (
                        <div className="text-[11px] text-slate-500">{dataBR(evento.expected_receipt_date)}</div>
                      )}
                    </div>

                    <div className="flex flex-col items-center gap-1">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${st.classe}`}>{st.rotulo}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${pago.classe}`}>{pago.rotulo}</span>
                    </div>

                    <div className="flex justify-end gap-2">{botoes("")}</div>
                  </div>

                  {/* ===== CELULAR: cartão ===== */}
                  <div className="flex gap-3 p-3 lg:hidden">
                    {caixaData}

                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="font-bold leading-tight">{evento.name}</h3>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${st.classe}`}>
                            {st.rotulo}
                          </span>
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${pago.classe}`}>
                            {pago.rotulo}
                          </span>
                        </div>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-600">
                        {evento.event_time ? `${textoHorario(evento.event_time, obs.termino)} · ` : ""}
                        {evento.location || "Local não informado"}
                      </p>

                      <div className="mt-2 grid grid-cols-3 gap-1.5 text-[11px]">
                        <div className="rounded-md bg-slate-50 px-2 py-1">
                          <div className="text-slate-500">Cobrado</div>
                          <div className="font-bold text-slate-900">{moeda(fin.valor)}</div>
                        </div>
                        <div className="rounded-md bg-green-50 px-2 py-1">
                          <div className="text-slate-500">Já recebido</div>
                          <div className="font-bold text-green-700">{fin.recebido > 0 ? moeda(fin.recebido) : "—"}</div>
                        </div>
                        <div className="rounded-md bg-blue-50 px-2 py-1">
                          <div className="text-slate-500">Falta</div>
                          <div className={`font-bold ${fin.falta > 0 ? "text-blue-700" : "text-green-700"}`}>
                            {fin.falta > 0 ? moeda(fin.falta) : fin.extra > 0 ? `+${moeda(fin.extra)}` : fin.menos > 0 ? `−${moeda(fin.menos)}` : "Nada"}
                          </div>
                          {fin.falta > 0 && evento.expected_receipt_date && (
                            <div className="text-[10px] text-slate-500">{dataBR(evento.expected_receipt_date)}</div>
                          )}
                        </div>
                      </div>

                      {contato}
                      {mostrarObs && <p className="mt-1 line-clamp-2 text-xs text-slate-500">📝 {obs.texto}</p>}

                      <div className="mt-2 flex gap-2">{botoes("flex-1")}</div>
                    </div>
                  </div>

                </div>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
