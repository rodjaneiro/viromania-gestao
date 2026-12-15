"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  ativarNotificacoes,
  desativarNotificacoes,
  ehIphone,
  situacaoNotificacao,
  type SituacaoNotificacao,
} from "@/lib/notificacoes";

/*
 * Lembretes, como os do iPhone: "o que", dia e hora, e quanto tempo antes
 * avisar. Na hora, todo mundo que ativou as notificações no aparelho
 * recebe (se um não vir, o outro vê).
 */

type Lembrete = {
  id: string;
  titulo: string;
  observacao: string | null;
  quando: string;
  antecedencia_min: number;
  avisar_em: string;
  enviado_em: string | null;
  concluido: boolean;
};

const ANTECEDENCIAS = [
  { min: 0, texto: "Na hora" },
  { min: 15, texto: "15 minutos antes" },
  { min: 30, texto: "30 minutos antes" },
  { min: 60, texto: "1 hora antes" },
  { min: 120, texto: "2 horas antes" },
  { min: 360, texto: "6 horas antes" },
  { min: 1440, texto: "1 dia antes" },
  { min: 2880, texto: "2 dias antes" },
  { min: 4320, texto: "3 dias antes" },
  { min: 10080, texto: "1 semana antes" },
];

function textoAntecedencia(min: number) {
  return ANTECEDENCIAS.find((a) => a.min === min)?.texto || `${min} minutos antes`;
}

function hojeISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dataHoraTexto(iso: string) {
  const d = new Date(iso);
  const dia = d
    .toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" })
    .replace(".", "");
  const hora = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return `${dia} às ${hora}`;
}

/** Data e hora locais (dos campos) → instante certo para o banco. */
function paraISO(data: string, hora: string) {
  return new Date(`${data}T${hora || "09:00"}:00`).toISOString();
}

function partesLocais(iso: string) {
  const d = new Date(iso);
  return {
    data: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
    hora: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
  };
}

const FORM_VAZIO = { titulo: "", data: hojeISO(), hora: "09:00", antecedencia: 60, observacao: "" };

export default function LembretesPage() {
  const [lembretes, setLembretes] = useState<Lembrete[]>([]);
  const [carregando, setCarregando] = useState(true);
  const [form, setForm] = useState(FORM_VAZIO);
  const [editando, setEditando] = useState<string | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");
  const [mensagem, setMensagem] = useState("");
  const [verPassados, setVerPassados] = useState(false);

  const [notif, setNotif] = useState<SituacaoNotificacao | null>(null);
  const [mexendoNotif, setMexendoNotif] = useState(false);

  const carregar = useCallback(async () => {
    const { data, error } = await supabase
      .from("lembretes")
      .select("id,titulo,observacao,quando,antecedencia_min,avisar_em,enviado_em,concluido")
      .is("so_para", null)
      .order("quando", { ascending: true });
    if (error) setErro(error.message);
    else setLembretes((data || []) as Lembrete[]);
    setCarregando(false);
  }, []);

  useEffect(() => {
    carregar();
    situacaoNotificacao().then(setNotif);
  }, [carregar]);

  async function salvar(e: React.FormEvent) {
    e.preventDefault();
    setErro("");
    setMensagem("");
    const titulo = form.titulo.trim();
    if (!titulo) return setErro("Escreva o que é para lembrar.");
    if (!form.data) return setErro("Escolha o dia.");

    const quando = paraISO(form.data, form.hora);
    const avisarEm = new Date(new Date(quando).getTime() - form.antecedencia * 60000);
    const dados = {
      titulo,
      observacao: form.observacao.trim() || null,
      quando,
      antecedencia_min: form.antecedencia,
      concluido: false,
    };

    setSalvando(true);
    const { error } = editando
      ? await supabase.from("lembretes").update(dados).eq("id", editando)
      : await supabase.from("lembretes").insert(dados);
    setSalvando(false);
    if (error) return setErro(error.message);

    setMensagem(
      avisarEm.getTime() <= Date.now()
        ? "Lembrete salvo. A hora do aviso já passou, então a notificação sai no próximo minuto."
        : `Lembrete salvo. Todos recebem o aviso em ${dataHoraTexto(avisarEm.toISOString())}.`
    );
    setForm({ ...FORM_VAZIO, data: hojeISO() });
    setEditando(null);
    carregar();
  }

  function editar(l: Lembrete) {
    const { data, hora } = partesLocais(l.quando);
    setForm({
      titulo: l.titulo,
      data,
      hora,
      antecedencia: l.antecedencia_min,
      observacao: l.observacao || "",
    });
    setEditando(l.id);
    setMensagem("");
    setErro("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelarEdicao() {
    setEditando(null);
    setForm({ ...FORM_VAZIO, data: hojeISO() });
  }

  async function concluir(l: Lembrete, concluido: boolean) {
    const { error } = await supabase.from("lembretes").update({ concluido }).eq("id", l.id);
    if (error) return setErro(error.message);
    carregar();
  }

  async function excluir(l: Lembrete) {
    if (!confirm(`Excluir o lembrete "${l.titulo}"?`)) return;
    const { error } = await supabase.from("lembretes").delete().eq("id", l.id);
    if (error) return setErro(error.message);
    if (editando === l.id) cancelarEdicao();
    carregar();
  }

  async function ligarNotificacoes() {
    setErro("");
    setMensagem("");
    setMexendoNotif(true);
    try {
      await ativarNotificacoes();
      setMensagem("Notificações ativadas neste aparelho.");
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setNotif(await situacaoNotificacao());
      setMexendoNotif(false);
    }
  }

  async function desligarNotificacoes() {
    setMexendoNotif(true);
    try {
      await desativarNotificacoes();
      setMensagem("Este aparelho não vai mais receber as notificações.");
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setNotif(await situacaoNotificacao());
      setMexendoNotif(false);
    }
  }

  async function enviarTeste() {
    setErro("");
    setMensagem("");
    const { data } = await supabase.auth.getUser();
    if (!data.user) return setErro("Faça login de novo.");
    const { error } = await supabase.from("lembretes").insert({
      titulo: "Teste de notificação",
      observacao: "Se você está vendo isto, as notificações estão funcionando.",
      quando: new Date().toISOString(),
      antecedencia_min: 0,
      so_para: data.user.id,
    });
    if (error) return setErro(error.message);
    setMensagem("Teste enviado. A notificação chega em até 1 minuto (só nos seus aparelhos).");
  }

  const agora = Date.now();
  const proximos = lembretes.filter((l) => !l.concluido && new Date(l.quando).getTime() >= agora - 3600000);
  const passados = lembretes
    .filter((l) => !proximos.includes(l))
    .sort((a, b) => b.quando.localeCompare(a.quando));

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-5 sm:px-6 sm:py-8">
      <div className="mx-auto max-w-3xl space-y-5">
        <div>
          <h1 className="text-2xl font-bold sm:text-3xl">Lembretes</h1>
          <p className="mt-1 text-sm text-slate-500">
            Avisos no celular de todo mundo, na hora que você escolher.
          </p>
        </div>

        {mensagem && (
          <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm font-semibold text-green-700">
            {mensagem}
          </div>
        )}
        {erro && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm font-semibold text-red-700">
            {erro}
          </div>
        )}

        {/* NOTIFICAÇÕES NESTE APARELHO */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-bold text-slate-800">🔔 Notificações neste aparelho</p>
              <p className="text-sm text-slate-500">
                {notif === null && "Verificando..."}
                {notif === "ativa" && "Ativadas: este aparelho recebe os lembretes."}
                {notif === "desligada" && "Desligadas: ative para receber os lembretes aqui."}
                {notif === "bloqueada" &&
                  "Bloqueadas no aparelho. Libere as notificações do app nos ajustes do celular/navegador e volte aqui."}
                {notif === "instalar" &&
                  "No iPhone, instale o app primeiro: toque em Compartilhar → \"Adicionar à Tela de Início\" e abra o sistema pelo ícone."}
                {notif === "sem_suporte" && "Este navegador não aceita notificações. No celular, use o app instalado."}
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              {notif === "desligada" && (
                <button
                  type="button"
                  onClick={ligarNotificacoes}
                  disabled={mexendoNotif}
                  className="flex-1 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {mexendoNotif ? "Ativando..." : "Ativar notificações"}
                </button>
              )}
              {notif === "ativa" && (
                <>
                  <button
                    type="button"
                    onClick={enviarTeste}
                    className="flex-1 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700"
                  >
                    Enviar teste
                  </button>
                  <button
                    type="button"
                    onClick={desligarNotificacoes}
                    disabled={mexendoNotif}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Desativar
                  </button>
                </>
              )}
            </div>
          </div>
          {notif !== "ativa" && ehIphone() && notif !== "instalar" && (
            <p className="mt-2 text-xs text-slate-500">iPhone: precisa do iOS 16.4 ou mais novo.</p>
          )}
        </section>

        {/* NOVO / EDITAR */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
          <h2 className="mb-3 text-lg font-bold">{editando ? "Editar lembrete" : "Novo lembrete"}</h2>
          <form onSubmit={salvar} className="space-y-3">
            <div>
              <label className="mb-1 block text-sm font-semibold text-slate-700">O que lembrar</label>
              <input
                type="text"
                value={form.titulo}
                onChange={(e) => setForm({ ...form, titulo: e.target.value })}
                placeholder='Ex.: "João Carlos não vai estar presente" ou "Pagar o Fulekim"'
                maxLength={200}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-sm font-semibold text-slate-700">Dia</label>
                <input
                  type="date"
                  value={form.data}
                  onChange={(e) => setForm({ ...form, data: e.target.value })}
                  className="w-full min-w-0 rounded-lg border border-slate-300 px-2 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-semibold text-slate-700">Hora</label>
                <input
                  type="time"
                  value={form.hora}
                  onChange={(e) => setForm({ ...form, hora: e.target.value })}
                  className="w-full min-w-0 rounded-lg border border-slate-300 px-2 py-2"
                />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className="mb-1 block text-sm font-semibold text-slate-700">Avisar</label>
                <select
                  value={form.antecedencia}
                  onChange={(e) => setForm({ ...form, antecedencia: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-300 px-2 py-2"
                >
                  {ANTECEDENCIAS.map((a) => (
                    <option key={a.min} value={a.min}>
                      {a.texto}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-sm font-semibold text-slate-700">
                Observação <span className="font-normal text-slate-400">(opcional)</span>
              </label>
              <input
                type="text"
                value={form.observacao}
                onChange={(e) => setForm({ ...form, observacao: e.target.value })}
                placeholder="Aparece na notificação"
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={salvando}
                className="flex-1 rounded-lg bg-emerald-600 px-4 py-3 font-bold text-white hover:bg-emerald-700 disabled:opacity-50 sm:flex-none"
              >
                {salvando ? "Salvando..." : editando ? "Salvar alteração" : "Criar lembrete"}
              </button>
              {editando && (
                <button
                  type="button"
                  onClick={cancelarEdicao}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-600"
                >
                  Cancelar
                </button>
              )}
            </div>
          </form>
        </section>

        {/* LISTA */}
        <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="border-b border-slate-200 p-4 sm:p-5">
            <h2 className="text-lg font-bold">Próximos</h2>
          </div>
          {carregando ? (
            <p className="p-5 text-sm text-slate-500">Carregando...</p>
          ) : proximos.length === 0 ? (
            <p className="p-5 text-sm text-slate-500">Nenhum lembrete marcado.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {proximos.map((l) => (
                <ItemLembrete key={l.id} l={l} editar={editar} concluir={concluir} excluir={excluir} />
              ))}
            </ul>
          )}
        </section>

        {passados.length > 0 && (
          <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
            <button
              type="button"
              onClick={() => setVerPassados(!verPassados)}
              className="flex w-full items-center justify-between p-4 text-left sm:p-5"
            >
              <span className="text-lg font-bold">Concluídos e passados ({passados.length})</span>
              <span className="text-sm font-semibold text-emerald-700">{verPassados ? "Esconder" : "Ver"}</span>
            </button>
            {verPassados && (
              <ul className="divide-y divide-slate-100 border-t border-slate-200">
                {passados.slice(0, 50).map((l) => (
                  <ItemLembrete key={l.id} l={l} editar={editar} concluir={concluir} excluir={excluir} />
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </main>
  );
}

function ItemLembrete({
  l,
  editar,
  concluir,
  excluir,
}: {
  l: Lembrete;
  editar: (l: Lembrete) => void;
  concluir: (l: Lembrete, concluido: boolean) => void;
  excluir: (l: Lembrete) => void;
}) {
  return (
    <li className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
      <div className="min-w-0">
        <p className={`font-bold ${l.concluido ? "text-slate-400 line-through" : "text-slate-800"}`}>{l.titulo}</p>
        <p className="text-sm text-slate-600">📅 {dataHoraTexto(l.quando)}</p>
        {l.observacao && <p className="text-sm text-slate-500">{l.observacao}</p>}
        <p className="mt-1 text-xs font-semibold">
          {l.enviado_em ? (
            <span className="text-emerald-700">✓ Avisado em {dataHoraTexto(l.enviado_em)}</span>
          ) : l.concluido ? (
            <span className="text-slate-400">Concluído</span>
          ) : (
            <span className="text-amber-700">
              🔔 Avisa {textoAntecedencia(l.antecedencia_min).toLowerCase()} · {dataHoraTexto(l.avisar_em)}
            </span>
          )}
        </p>
      </div>
      <div className="grid shrink-0 grid-cols-3 gap-2 sm:flex">
        <button
          type="button"
          onClick={() => concluir(l, !l.concluido)}
          className="rounded-lg bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-100"
        >
          {l.concluido ? "Reabrir" : "✓ Concluir"}
        </button>
        <button
          type="button"
          onClick={() => editar(l)}
          className="rounded-lg bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-200"
        >
          Editar
        </button>
        <button
          type="button"
          onClick={() => excluir(l)}
          className="rounded-lg bg-red-50 px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-100"
        >
          Excluir
        </button>
      </div>
    </li>
  );
}
