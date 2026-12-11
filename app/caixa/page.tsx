"use client";

import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  MANUAL_PREFIX,
  calcularCaixa,
  registrarAjusteSaldo,
  type Movimento,
} from "@/lib/caixa";
import { semanaAtual, moverSemana, inicioDaSemana, fimDaSemana, dataISO } from "@/lib/semana";

type AnyRow = Record<string, any>;

function brl(v: number) {
  return Number(v || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function iso(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseValor(v: string) {
  const s = String(v || "").trim();
  if (!s) return NaN;
  // Aceita "12.345,67", "12345,67" e "12345.67"
  const normalizado = s.includes(",")
    ? s.replace(/\./g, "").replace(",", ".")
    : s;
  return Number(normalizado);
}

// Quantas movimentações aparecem antes de clicar em "Ver tudo"
const EXTRATO_INICIAL = 10;

function dataBR(d: string) {
  if (!d || d.startsWith("1900")) return "-";
  return new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("pt-BR");
}

export default function CaixaPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [data, setData] = useState<AnyRow | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [buscaExtrato, setBuscaExtrato] = useState("");
  // Período das "Entradas e saídas": semana do topo, um dia, um mês, um ano ou tudo
  const [periodo, setPeriodo] = useState<"semana" | "dia" | "mes" | "ano" | "tudo">("semana");
  const [diaEscolhido, setDiaEscolhido] = useState(() => iso(new Date()));
  const [mesEscolhido, setMesEscolhido] = useState(() => iso(new Date()).slice(0, 7));
  const [anoEscolhido, setAnoEscolhido] = useState(() => String(new Date().getFullYear()));
  // A busca procura em todo o histórico (ou só no período, se a pessoa preferir)
  const [buscaSoNoPeriodo, setBuscaSoNoPeriodo] = useState(false);
  const [verTudoExtrato, setVerTudoExtrato] = useState(false);
  const [verTodosRecebimentos, setVerTodosRecebimentos] = useState(false);

  // Ajuste de saldo (fica registrado no histórico)
  const [showAjuste, setShowAjuste] = useState(false);
  const [ajuste, setAjuste] = useState({ valor: "", motivo: "" });

  const [form, setForm] = useState({
    direction: "entrada",
    transaction_date: iso(new Date()),
    amount: "",
    description: "",
    notes: "",
  });

  // Semana do resumo: abre na semana de hoje (terça a segunda)
  const [semana, setSemana] = useState(() => semanaAtual());

  async function runTest() {
    try {
      setLoading(true);
      setError("");
      setData(await calcularCaixa(undefined, { semana }));
    } catch (e: any) {
      console.error(e);
      setError(e?.message || "Erro ao calcular o caixa.");
    } finally {
      setLoading(false);
    }
  }

  async function salvarAjuste() {
    try {
      setSaving(true);
      setError("");
      setSuccess("");

      const valor = parseValor(ajuste.valor);

      if (!Number.isFinite(valor)) {
        throw new Error("Informe o saldo real que está no caixa.");
      }

      const { saldoAnterior } = await registrarAjusteSaldo({
        saldoNovo: valor,
        motivo: ajuste.motivo,
      });

      setSuccess(`Saldo do caixa ajustado de ${brl(saldoAnterior)} para ${brl(valor)}.`);
      setShowAjuste(false);
      setAjuste({ valor: "", motivo: "" });

      await runTest();
    } catch (e: any) {
      console.error(e);
      setError(e?.message || "Não foi possível ajustar o saldo do caixa.");
    } finally {
      setSaving(false);
    }
  }

  // =========================================================
  // SALVAR MOVIMENTAÇÃO
  // =========================================================
  async function saveMovement() {
    try {
      setSaving(true);
      setError("");
      setSuccess("");

      // Aceita "1.500,00", "1500,00" e "1500.00"
      const amount = Math.round(parseValor(form.amount) * 100) / 100;

      if (!form.transaction_date) {
        throw new Error(
          "Informe a data da movimentação."
        );
      }

      // Lançamentos antes do início do caixa não entrariam no saldo
      if (data?.startDate && form.transaction_date < String(data.startDate)) {
        throw new Error(
          `A data não pode ser anterior a ${dataBR(String(data.startDate))}, quando o saldo atual do caixa começou a ser contado.`
        );
      }

      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error(
          "Informe um valor válido."
        );
      }

      if (!form.description.trim()) {
        throw new Error(
          "Informe a descrição da movimentação."
        );
      }

      const cleanNotes =
        form.notes.trim();

      const finalNotes = cleanNotes
        ? `${MANUAL_PREFIX} | ${cleanNotes}`
        : MANUAL_PREFIX;

      const { error: insertError } =
        await supabase
          .from("cash_transactions")
          .insert({
            transaction_date:
              form.transaction_date,

            description:
              form.description.trim(),

            // A tabela atual aceita "receita".
            transaction_type:
              "receita",

            amount,

            direction:
              form.direction,

            notes: finalNotes,
          });

      if (insertError) {
        throw insertError;
      }

      setSuccess(
        "Movimentação registrada com sucesso."
      );

      setForm({
        direction: "entrada",
        transaction_date: iso(new Date()),
        amount: "",
        description: "",
        notes: "",
      });

      setShowForm(false);

      await runTest();
    } catch (e: any) {
      console.error(e);

      setError(
        e?.message ||
          "Não foi possível salvar a movimentação."
      );
    } finally {
      setSaving(false);
    }
  }

  // =========================================================
  // CARREGAMENTO
  // =========================================================
  useEffect(() => {
    runTest();
  }, [semana]);

  // =========================================================
  // EXTRATO: mostra só os mais recentes; busca ou "Ver tudo" mostram o resto
  // =========================================================
  // Só o que entrou/saiu na semana escolhida, mais recente no topo
  const ini = data?.semana?.inicio || "";
  const fim = data?.semana?.fim || "";
  const extratoSemana: Movimento[] = ((data?.extrato || []) as Movimento[])
    .filter((m) => m.data >= ini && m.data <= fim)
    .sort((a, b) => b.data.localeCompare(a.data));
  const extratoTodo: Movimento[] = ((data?.extrato || []) as Movimento[])
    .filter((m) => m.data && !m.data.startsWith("1900"))
    .sort((a, b) => b.data.localeCompare(a.data));
  const noPeriodo = (d: string) =>
    periodo === "semana"
      ? d >= ini && d <= fim
      : periodo === "dia"
        ? d.slice(0, 10) === diaEscolhido
        : periodo === "mes"
          ? d.slice(0, 7) === mesEscolhido
          : periodo === "ano"
            ? d.slice(0, 4) === anoEscolhido
            : true;
  const extratoPeriodo = extratoTodo.filter((m) => noPeriodo(m.data));
  const anosComMovimento = Array.from(
    new Set([String(new Date().getFullYear()), ...extratoTodo.map((m) => m.data.slice(0, 4))])
  ).sort((a, b) => b.localeCompare(a));
  const nomePeriodo =
    periodo === "semana"
      ? `de ${dataBR(ini)} a ${dataBR(fim)}`
      : periodo === "dia"
        ? `no dia ${dataBR(diaEscolhido)}`
        : periodo === "mes"
          ? `em ${new Date(`${mesEscolhido}-15T12:00:00`).toLocaleDateString("pt-BR", { month: "long", year: "numeric" })}`
          : periodo === "ano"
            ? `em ${anoEscolhido}`
            : "em todo o histórico";

  const termoExtrato = buscaExtrato.trim().toLowerCase();
  // Busca: por padrão procura em TODO o histórico, para achar quando foi feita
  const baseBusca = termoExtrato && !buscaSoNoPeriodo ? extratoTodo : extratoPeriodo;
  const extratoFiltrado: Movimento[] = baseBusca.filter(
    (m) =>
      !termoExtrato ||
      [dataBR(m.data), m.tipo, m.descricao, m.observacao, brl(m.valor), String(m.valor).replace(".", ",")]
        .join(" ")
        .toLowerCase()
        .includes(termoExtrato)
  );
  const extratoVisivel =
    verTudoExtrato || termoExtrato ? extratoFiltrado : extratoFiltrado.slice(0, EXTRATO_INICIAL);
  const totalEntradas = extratoFiltrado.filter((m) => m.tipo === "Entrada").reduce((s, m) => s + m.valor, 0);
  const totalSaidas = extratoFiltrado.filter((m) => m.tipo !== "Entrada").reduce((s, m) => s + m.valor, 0);
  const diaDaSemana = (d: string) =>
    new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "");

  // Recebimentos de eventos que entraram nesta semana (sinal, pagamento ou fechamento)
  const recebimentosSemana = extratoSemana.filter(
    (m) => m.categoria === "evento_fechamento" || m.categoria === "evento_antes"
  );
  const recebimentosVisiveis = verTodosRecebimentos
    ? recebimentosSemana
    : recebimentosSemana.slice(0, EXTRATO_INICIAL);

  // =========================================================
  // INTERFACE
  // =========================================================
  return (
    <main className="min-h-screen bg-slate-100 p-4 text-slate-900">
      <div className="mx-auto max-w-6xl">

        {/* CABEÇALHO */}
        <div className="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">

          <div>
            <div className="text-xs font-semibold uppercase text-blue-700">
              Financeiro
            </div>

            <h1 className="text-2xl sm:text-3xl font-bold">
              Caixa ViroMania
            </h1>

            <p className="text-sm text-slate-500">
              Controle de entradas e saídas reais do caixa.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">

            <button
              onClick={() => {
                setShowAjuste(true);
                setShowForm(false);
                setError("");
                setSuccess("");
              }}
              className="rounded-lg bg-amber-500 px-3 py-2 text-xs font-bold sm:px-4 sm:py-2.5 sm:text-sm text-white shadow hover:bg-amber-600"
            >
              Ajustar saldo do caixa
            </button>

            <button
              onClick={() => {
                setShowForm(true);
                setError("");
                setSuccess("");
              }}
              className="rounded-lg bg-green-600 px-3 py-2 text-xs font-bold sm:px-4 sm:py-2.5 sm:text-sm text-white shadow hover:bg-green-700"
            >
              + Nova movimentação
            </button>

            <button
              onClick={runTest}
              className="col-span-2 rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold sm:px-4 sm:py-2.5 sm:text-sm text-white sm:col-span-1"
            >
              Recalcular
            </button>

          </div>
        </div>

        {/* ERRO */}
        {error && (
          <div className="mb-4 rounded-lg border border-red-300 bg-red-50 p-4 text-red-700">
            <b>ERRO:</b> {error}
          </div>
        )}

        {/* SUCESSO */}
        {success && (
          <div className="mb-4 rounded-lg border border-green-300 bg-green-50 p-4 text-green-700">
            <b>Sucesso:</b> {success}
          </div>
        )}

        {/* AJUSTE DO SALDO */}
        {showAjuste && data && (
          <section className="mb-5 rounded-xl border border-amber-300 bg-amber-50 p-5 shadow">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold sm:text-lg">Ajustar saldo do caixa</h2>
                <p className="text-sm text-slate-600">
                  Informe quanto existe de verdade no caixa hoje. O saldo passa a ser esse
                  valor; as movimentações, eventos e fechamentos não mudam.
                </p>
              </div>

              <button
                onClick={() => setShowAjuste(false)}
                className="rounded-lg px-3 py-2 text-sm font-bold text-slate-500 hover:bg-amber-100"
              >
                Fechar
              </button>
            </div>

            <div className="grid gap-4">
              <div>
                <label className="mb-2 block text-sm font-semibold">
                  Saldo real em caixa hoje
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="Ex.: 5.831,56"
                  value={ajuste.valor}
                  onChange={(e) => setAjuste({ ...ajuste, valor: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-3 text-lg font-bold outline-none focus:border-amber-500"
                />
              </div>

            </div>

            {Number.isFinite(parseValor(ajuste.valor)) && (
              <div className="mt-4 rounded-lg border bg-white p-4 text-sm">
                <div>
                  Saldo no sistema: <b>{brl(data.currentBalance)}</b>
                </div>
                <div>
                  Saldo informado: <b>{brl(parseValor(ajuste.valor))}</b>
                </div>
                <div className="mt-1 text-base">
                  Ajuste:{" "}
                  <b
                    className={
                      parseValor(ajuste.valor) - data.currentBalance >= 0
                        ? "text-green-700"
                        : "text-red-700"
                    }
                  >
                    {parseValor(ajuste.valor) - data.currentBalance >= 0 ? "+" : "−"}
                    {brl(Math.abs(parseValor(ajuste.valor) - data.currentBalance))}
                  </b>{" "}
                  em {dataBR(iso(new Date()))}
                </div>
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setShowAjuste(false)}
                className="rounded-lg border bg-white px-5 py-3 text-sm font-bold text-slate-600"
              >
                Cancelar
              </button>
              <button
                onClick={salvarAjuste}
                disabled={saving}
                className="rounded-lg bg-amber-600 px-5 py-3 text-sm font-bold text-white disabled:opacity-50"
              >
                {saving ? "Salvando..." : "Salvar saldo"}
              </button>
            </div>
          </section>
        )}

        {/* FORMULÁRIO */}
        {showForm && (
          <section className="mb-5 rounded-xl border bg-white p-5 shadow">

            <div className="mb-5 flex items-center justify-between">

              <div>
                <h2 className="text-base font-bold sm:text-lg">
                  Nova movimentação
                </h2>

                <p className="text-sm text-slate-500">
                  Registre qualquer dinheiro que entrou ou saiu do caixa.
                </p>
              </div>

              <button
                onClick={() =>
                  setShowForm(false)
                }
                className="rounded-lg px-3 py-2 text-sm font-bold text-slate-500 hover:bg-slate-100"
              >
                Fechar
              </button>

            </div>

            <div className="grid gap-4 md:grid-cols-2">

              {/* TIPO */}
              <div>

                <label className="mb-2 block text-sm font-semibold">
                  Tipo
                </label>

                <div className="grid grid-cols-2 gap-2">

                  <button
                    type="button"
                    onClick={() =>
                      setForm({
                        ...form,
                        direction:
                          "entrada",
                      })
                    }
                    className={`rounded-lg border p-3 text-sm font-bold ${
                      form.direction ===
                      "entrada"
                        ? "border-green-500 bg-green-50 text-green-700"
                        : "bg-white text-slate-600"
                    }`}
                  >
                    🟢 Entrada
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setForm({
                        ...form,
                        direction:
                          "saida",
                      })
                    }
                    className={`rounded-lg border p-3 text-sm font-bold ${
                      form.direction ===
                      "saida"
                        ? "border-red-500 bg-red-50 text-red-700"
                        : "bg-white text-slate-600"
                    }`}
                  >
                    🔴 Saída
                  </button>

                </div>
              </div>

              {/* DATA */}
              <div>

                <label className="mb-2 block text-sm font-semibold">
                  Data
                </label>

                <input
                  type="date"
                  min={data?.startDate && !String(data.startDate).startsWith("1900") ? String(data.startDate) : undefined}
                  value={
                    form.transaction_date
                  }
                  onChange={(e) =>
                    setForm({
                      ...form,
                      transaction_date:
                        e.target.value,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3 py-3 outline-none focus:border-blue-500"
                />

              </div>

              {/* VALOR */}
              <div>

                <label className="mb-2 block text-sm font-semibold">
                  Valor
                </label>

                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="0,00"
                  value={form.amount}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      amount:
                        e.target.value,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3 py-3 outline-none focus:border-blue-500"
                />

              </div>

              {/* DESCRIÇÃO */}
              <div>

                <label className="mb-2 block text-sm font-semibold">
                  Descrição
                </label>

                <input
                  type="text"
                  placeholder="Ex.: Compra de microfone"
                  value={
                    form.description
                  }
                  onChange={(e) =>
                    setForm({
                      ...form,
                      description:
                        e.target.value,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3 py-3 outline-none focus:border-blue-500"
                />

              </div>

              {/* OBSERVAÇÃO */}
              <div className="md:col-span-2">

                <label className="mb-2 block text-sm font-semibold">
                  Observação
                </label>

                <textarea
                  rows={3}
                  placeholder="Observação opcional"
                  value={form.notes}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      notes:
                        e.target.value,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3 py-3 outline-none focus:border-blue-500"
                />

              </div>

            </div>

            <div className="mt-5 flex justify-end gap-2">

              <button
                onClick={() =>
                  setShowForm(false)
                }
                className="rounded-lg border px-5 py-3 text-sm font-bold text-slate-600"
              >
                Cancelar
              </button>

              <button
                onClick={saveMovement}
                disabled={saving}
                className="rounded-lg bg-blue-600 px-5 py-3 text-sm font-bold text-white disabled:opacity-50"
              >
                {saving
                  ? "Salvando..."
                  : "Salvar movimentação"}
              </button>

            </div>
          </section>
        )}

        {/* SEMANA DO RESUMO */}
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
              {dataBR(dataISO(inicioDaSemana(new Date(`${semana}T12:00:00`))))} até{" "}
              {dataBR(dataISO(fimDaSemana(new Date(`${semana}T12:00:00`))))}
            </p>
            {dataISO(inicioDaSemana(new Date(`${semana}T12:00:00`))) !==
              dataISO(inicioDaSemana(new Date())) && (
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

        {/* LOADING */}
        {loading && (
          <div className="rounded-lg bg-white p-6 shadow">
            Carregando dados reais do Supabase...
          </div>
        )}

        {data && !loading && (
          <>
            {/* RESUMO */}
            <section className="rounded-xl border bg-white p-3 shadow-sm sm:p-4">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold sm:text-lg">Resumo do Caixa</h2>
                  <p className="text-sm text-slate-500">
                    {`Semana ${dataBR(data.semana.inicio)} a ${dataBR(data.semana.fim)} · ${
                      data.semana.fechada ? "fechada" : "ainda não fechada"
                    }`}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <div className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-right">
                    <div className="text-[11px] font-semibold uppercase text-slate-500">
                      Caixa nesta semana
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 sm:text-2xl">
                      {brl(data.semana.saldoFim)}
                    </div>
                    <div className="text-[11px] text-slate-500">no fim do dia {dataBR(data.semana.fim)}</div>
                  </div>
                  <div className="rounded-xl border border-slate-300 bg-slate-900 px-4 py-2 text-right text-white">
                    <div className="text-[11px] font-semibold uppercase text-slate-300">Saldo atual do caixa</div>
                    <div className="text-xl font-extrabold sm:text-2xl">{brl(data.currentBalance)}</div>
                    <div className="text-[11px] text-slate-400">hoje</div>
                  </div>
                </div>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                <div className="col-span-2 rounded-lg bg-green-50 p-2.5 text-xs sm:text-sm md:col-span-1">
                  <b>Valor recebido dessa semana</b>
                  <div className="text-sm font-semibold text-green-700 sm:text-base">
                    {data.semana.fechada ? `+${brl(data.semana.caixaGrupo)}` : "—"}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {data.semana.fechada
                      ? "o que ficou no caixa depois de pagar músicos e sócios (2/4)"
                      : "aparece quando a semana for fechada"}
                  </div>
                </div>
                {(
                  [
                    [
                      "Sinais e pagamentos antecipados",
                      data.semana.sinais,
                      "entrada",
                      "recebidos de eventos nesta semana",
                    ],
                    ["Entradas manuais", data.semana.manuaisEntrada, "entrada", "lançadas em nova movimentação"],
                    ["Saídas manuais", data.semana.manuaisSaida, "saida", "lançadas em nova movimentação"],
                    ["Músicos pagos", data.semana.musicos, "saida", ""],
                  ] as [string, number, "entrada" | "saida", string][]
                ).map(([rotulo, valor, tipo, nota]) => (
                  <div
                    key={rotulo}
                    className={`rounded-lg p-2.5 text-xs sm:text-sm ${tipo === "entrada" ? "bg-green-50" : "bg-red-50"}`}
                  >
                    <b>{rotulo}</b>
                    <div
                      className={`text-sm font-semibold sm:text-base ${
                        tipo === "entrada" ? "text-green-700" : "text-red-700"
                      }`}
                    >
                      {tipo === "entrada" ? "+" : "−"}
                      {brl(valor)}
                    </div>
                    {nota && <div className="text-[11px] text-slate-500">{nota}</div>}
                  </div>
                ))}

                {/* SÓCIOS: total e quanto foi para cada um */}
                <div className="rounded-lg bg-red-50 p-2.5 text-xs sm:text-sm">
                  <b>Sócios</b>
                  <div className="text-sm font-semibold text-red-700 sm:text-base">
                    −{brl(data.semana.rodrigo + data.semana.rodrigoAulaCanto + data.semana.marlon)}
                  </div>
                  <div className="text-[11px] text-slate-600">
                    Rodrigo {brl(data.semana.rodrigo + data.semana.rodrigoAulaCanto)}
                    {data.semana.rodrigoAulaCanto > 0 &&
                      ` (inclui aula de canto ${brl(data.semana.rodrigoAulaCanto)})`}
                  </div>
                  <div className="text-[11px] text-slate-600">Marlon {brl(data.semana.marlon)}</div>
                  <div className="text-[10px] text-slate-500">já com reembolsos (ex.: gasolina)</div>
                </div>

                <div className="rounded-lg bg-red-50 p-2.5 text-xs sm:text-sm">
                  <b>Despesas pagas</b>
                  <div className="text-sm font-semibold text-red-700 sm:text-base">
                    −{brl(data.semana.despesas)}
                  </div>
                  <div className="text-[11px] text-slate-500">gastos dos eventos da semana</div>
                </div>

                {data.semana.bonus > 0 && (
                  <div className="rounded-lg bg-amber-50 p-2.5 text-xs sm:text-sm">
                    <b>Bonificação paga</b>
                    <div className="text-sm font-semibold text-amber-800 sm:text-base">
                      −{brl(data.semana.bonus)}
                    </div>
                    <div className="text-[11px] text-slate-500">paga nesta semana</div>
                  </div>
                )}
              </div>
            </section>

            {/* RECEBIMENTOS DE EVENTOS DA SEMANA */}
            <section className="mt-3 rounded-xl border bg-white p-3 shadow-sm sm:p-4">
              <h2 className="text-base font-bold sm:text-lg">Recebimentos de eventos</h2>
              <p className="text-sm text-slate-500">
                O que entrou de eventos de {dataBR(ini)} a {dataBR(fim)}: sinais, pagamentos antecipados e o
                recebido no fechamento. Mais recentes no topo.
              </p>

              <div className="mt-3">
                {recebimentosSemana.length === 0 ? (
                  <div className="rounded-lg bg-slate-50 p-6 text-center text-sm text-slate-500">
                    Nenhum recebimento de evento nesta semana.
                  </div>
                ) : (
                  <>
                    <div className="space-y-2 md:hidden">
                      {recebimentosVisiveis.map((m, i) => (
                        <div key={`rm-${i}`} className="rounded-lg border border-slate-200 p-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="font-semibold">{m.descricao}</div>
                              <div className="text-xs text-slate-500">Recebido em {dataBR(m.data)}</div>
                            </div>
                            <div className="shrink-0 font-bold text-green-700">+{brl(m.valor)}</div>
                          </div>
                          {m.observacao && <div className="mt-1 text-xs text-slate-500">{m.observacao}</div>}
                        </div>
                      ))}
                    </div>
                    <table className="hidden w-full text-sm md:table">
                      <thead>
                        <tr className="border-b text-left">
                          <th className="p-2">Recebido em</th>
                          <th className="p-2">Evento</th>
                          <th className="p-2">Tipo</th>
                          <th className="p-2 text-right">Valor</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recebimentosVisiveis.map((m, i) => (
                          <tr key={`rt-${i}`} className="border-b last:border-0">
                            <td className="whitespace-nowrap p-2">{dataBR(m.data)}</td>
                            <td className="p-2 font-medium">{m.descricao}</td>
                            <td className="p-2 text-slate-500">{m.observacao || "-"}</td>
                            <td className="whitespace-nowrap p-2 text-right font-bold text-green-700">
                              +{brl(m.valor)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="mt-2 text-right text-sm">
                      Total da semana:{" "}
                      <b className="text-green-700">{brl(recebimentosSemana.reduce((s, m) => s + m.valor, 0))}</b>
                    </p>
                    {recebimentosSemana.length > EXTRATO_INICIAL && (
                      <button
                        onClick={() => setVerTodosRecebimentos((v) => !v)}
                        className="mt-3 w-full rounded-lg border border-slate-300 bg-white py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
                      >
                        {verTodosRecebimentos
                          ? "Mostrar só os mais recentes"
                          : `Ver tudo (${recebimentosSemana.length} recebimentos)`}
                      </button>
                    )}
                  </>
                )}
              </div>
            </section>

            {/* EXTRATO */}
            <section className="mt-3 rounded-xl border bg-white p-3 shadow-sm sm:p-4">
              <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                <div>
                  <h2 className="text-base font-bold sm:text-lg">Entradas e saídas</h2>
                  <p className="text-sm text-slate-500">
                    {termoExtrato
                      ? `Resultado da busca ${buscaSoNoPeriodo ? nomePeriodo : "em todo o histórico"}. Mais recentes no topo.`
                      : `Tudo o que entrou e saiu do caixa ${nomePeriodo}. Mais recentes no topo.`}
                  </p>
                </div>
                <button
                  onClick={() => {
                    setShowForm(true);
                    setError("");
                    setSuccess("");
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                  className="rounded-lg bg-green-600 px-4 py-2 text-sm font-bold text-white"
                >
                  + Nova movimentação
                </button>
              </div>

              {/* PERÍODO: semana, dia, mês, ano ou tudo */}
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-2">
                <p className="mb-2 text-xs font-semibold uppercase text-slate-500">Ver movimentações de</p>
                <div className="grid grid-cols-5 gap-1">
                  {(
                    [
                      ["semana", "Semana"],
                      ["dia", "Dia"],
                      ["mes", "Mês"],
                      ["ano", "Ano"],
                      ["tudo", "Tudo"],
                    ] as const
                  ).map(([id, rotulo]) => (
                    <button
                      key={id}
                      onClick={() => {
                        setPeriodo(id);
                        setVerTudoExtrato(false);
                      }}
                      className={`rounded-lg px-1 py-2 text-xs font-bold sm:text-sm ${
                        periodo === id ? "bg-slate-900 text-white" : "border border-slate-300 bg-white text-slate-700"
                      }`}
                    >
                      {rotulo}
                    </button>
                  ))}
                </div>
                {periodo === "semana" && (
                  <p className="mt-2 text-xs text-slate-500">
                    A semana escolhida lá em cima ({dataBR(ini)} a {dataBR(fim)}).
                  </p>
                )}
                {periodo === "dia" && (
                  <input
                    type="date"
                    value={diaEscolhido}
                    onChange={(e) => e.target.value && setDiaEscolhido(e.target.value)}
                    className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  />
                )}
                {periodo === "mes" && (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <select
                      value={mesEscolhido.slice(5, 7)}
                      onChange={(e) => setMesEscolhido(`${mesEscolhido.slice(0, 4)}-${e.target.value}`)}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {Array.from({ length: 12 }, (_, i) => {
                        const mm = String(i + 1).padStart(2, "0");
                        const nome = new Date(`2026-${mm}-15T12:00:00`).toLocaleDateString("pt-BR", { month: "long" });
                        return (
                          <option key={mm} value={mm}>
                            {nome.charAt(0).toUpperCase() + nome.slice(1)}
                          </option>
                        );
                      })}
                    </select>
                    <select
                      value={mesEscolhido.slice(0, 4)}
                      onChange={(e) => setMesEscolhido(`${e.target.value}-${mesEscolhido.slice(5, 7)}`)}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {anosComMovimento.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {periodo === "ano" && (
                  <select
                    value={anoEscolhido}
                    onChange={(e) => setAnoEscolhido(e.target.value)}
                    className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  >
                    {anosComMovimento.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* BUSCA */}
              <div className="mt-3 flex gap-2">
                <input
                  value={buscaExtrato}
                  onChange={(e) => setBuscaExtrato(e.target.value)}
                  placeholder="🔍 Buscar movimentação: descrição, evento, músico, valor, data..."
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
                {buscaExtrato && (
                  <button
                    onClick={() => setBuscaExtrato("")}
                    className="shrink-0 rounded-lg bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700"
                  >
                    Limpar
                  </button>
                )}
              </div>
              {termoExtrato && (
                <label className="mt-2 flex items-center gap-2 text-xs text-slate-600">
                  <input
                    type="checkbox"
                    checked={buscaSoNoPeriodo}
                    onChange={(e) => setBuscaSoNoPeriodo(e.target.checked)}
                  />
                  Buscar só no período escolhido ({nomePeriodo}). Desmarcado, procura em todo o histórico.
                </label>
              )}

              {/* TOTAIS DO QUE ESTÁ NA LISTA */}
              {extratoFiltrado.length > 0 && (
                <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs sm:text-sm">
                  <div className="rounded-lg bg-green-50 p-2">
                    <div className="text-slate-500">Entradas</div>
                    <b className="text-green-700">+{brl(totalEntradas)}</b>
                  </div>
                  <div className="rounded-lg bg-red-50 p-2">
                    <div className="text-slate-500">Saídas</div>
                    <b className="text-red-700">−{brl(totalSaidas)}</b>
                  </div>
                  <div className="rounded-lg bg-slate-100 p-2">
                    <div className="text-slate-500">Resultado</div>
                    <b className={totalEntradas - totalSaidas >= 0 ? "text-green-700" : "text-red-700"}>
                      {totalEntradas - totalSaidas >= 0 ? "+" : "−"}
                      {brl(Math.abs(totalEntradas - totalSaidas))}
                    </b>
                  </div>
                </div>
              )}

              <div className="mt-3">
                {extratoVisivel.length === 0 ? (
                  <div className="rounded-lg bg-slate-50 p-6 text-center text-sm text-slate-500">
                    {termoExtrato ? "Nada encontrado nessa busca." : `Nenhuma movimentação ${nomePeriodo}.`}
                  </div>
                ) : (
                  <>
                    <div className="space-y-2 md:hidden">
                      {extratoVisivel.map((m: Movimento, i: number) => {
                        const entrada = m.tipo === "Entrada";
                        return (
                          <div key={`m-${i}`} className="rounded-lg border border-slate-200 p-3">
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <div className="font-semibold">{m.descricao}</div>
                                <div className="text-xs text-slate-500">
                                  📅 {diaDaSemana(m.data)}, {dataBR(m.data)} · {m.tipo}
                                </div>
                              </div>
                              <div className={`shrink-0 font-bold ${entrada ? "text-green-700" : "text-red-700"}`}>
                                {entrada ? "+" : "−"}
                                {brl(m.valor)}
                              </div>
                            </div>
                            {m.observacao && <div className="mt-1 text-xs text-slate-500">{m.observacao}</div>}
                          </div>
                        );
                      })}
                    </div>
                    <table className="hidden w-full text-sm md:table">
                      <thead>
                        <tr className="border-b text-left">
                          <th className="p-2">Data</th>
                          <th className="p-2">Tipo</th>
                          <th className="p-2">Descrição</th>
                          <th className="p-2">Observação</th>
                          <th className="p-2 text-right">Valor</th>
                        </tr>
                      </thead>
                      <tbody>
                        {extratoVisivel.map((m: Movimento, i: number) => {
                          const entrada = m.tipo === "Entrada";
                          return (
                            <tr key={`t-${i}`} className="border-b last:border-0">
                              <td className="whitespace-nowrap p-2">
                                {dataBR(m.data)} <span className="text-xs text-slate-400">{diaDaSemana(m.data)}</span>
                              </td>
                              <td className="p-2">
                                <span
                                  className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-bold ${
                                    entrada ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700"
                                  }`}
                                >
                                  {m.tipo}
                                </span>
                              </td>
                              <td className="p-2 font-medium">{m.descricao}</td>
                              <td className="p-2 text-slate-500">{m.observacao || "-"}</td>
                              <td
                                className={`whitespace-nowrap p-2 text-right font-bold ${
                                  entrada ? "text-green-700" : "text-red-700"
                                }`}
                              >
                                {entrada ? "+" : "−"}
                                {brl(m.valor)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </>
                )}

                {termoExtrato ? (
                  <p className="mt-2 text-center text-xs text-slate-500">
                    {extratoFiltrado.length} movimentação(ões) encontrada(s).
                  </p>
                ) : (
                  extratoFiltrado.length > EXTRATO_INICIAL && (
                    <button
                      onClick={() => setVerTudoExtrato((v) => !v)}
                      className="mt-3 w-full rounded-lg border border-slate-300 bg-white py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
                    >
                      {verTudoExtrato
                        ? "Mostrar só as mais recentes"
                        : `Ver tudo (${extratoFiltrado.length} movimentações)`}
                    </button>
                  )
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </main>
  );
}
