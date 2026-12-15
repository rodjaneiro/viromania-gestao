import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { generateVAPIDKeys, sendNotification } from "web-push";

/*
 * Envia as notificações dos lembretes.
 *
 * Quem chama é o próprio banco (pg_cron, a cada minuto, só quando tem
 * lembrete na hora), com o segredo no cabeçalho "x-segredo". O banco
 * confere o segredo, devolve os lembretes da hora com os aparelhos de
 * quem deve receber e já os marca como enviados.
 */

export const dynamic = "force-dynamic";

type Inscricao = { endpoint: string; p256dh: string; auth: string };
type Item = {
  id: string;
  titulo: string;
  observacao: string | null;
  quando: string;
  banda: string | null;
  inscricoes: Inscricao[];
};
type Resposta = {
  vapid_publica: string | null;
  vapid_privada: string | null;
  site: string;
  itens: Item[];
};

function quandoTexto(iso: string) {
  const d = new Date(iso);
  const dia = d.toLocaleDateString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
  });
  const hora = d.toLocaleTimeString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${dia.replace(".", "")} às ${hora}`;
}

export async function GET(request: NextRequest) {
  const segredo = request.headers.get("x-segredo");
  if (!segredo) return NextResponse.json({ error: "Sem permissão." }, { status: 401 });

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const { data, error } = await supabase.rpc("lembretes_para_enviar", { p_segredo: segredo });
  if (error) return NextResponse.json({ error: "Sem permissão." }, { status: 401 });

  const r = data as Resposta;

  // Primeira vez: cria as chaves das notificações e guarda no banco
  if (!r.vapid_publica || !r.vapid_privada) {
    const chaves = generateVAPIDKeys();
    await supabase.rpc("lembretes_salvar_vapid", {
      p_segredo: segredo,
      p_publica: chaves.publicKey,
      p_privada: chaves.privateKey,
    });
    r.vapid_publica = chaves.publicKey;
    r.vapid_privada = chaves.privateKey;
  }

  const vapidDetails = {
    subject: r.site || "https://viromania-gestao.vercel.app",
    publicKey: r.vapid_publica,
    privateKey: r.vapid_privada,
  };

  const mortos: string[] = [];
  let enviados = 0;

  for (const item of r.itens || []) {
    const partes = [item.banda, quandoTexto(item.quando), item.observacao].filter(Boolean);
    const mensagem = JSON.stringify({
      titulo: `🔔 ${item.titulo}`,
      corpo: partes.join(" · "),
      url: "/lembretes",
      tag: `lembrete-${item.id}`,
    });

    await Promise.all(
      (item.inscricoes || []).map(async (i) => {
        try {
          await sendNotification(
            { endpoint: i.endpoint, keys: { p256dh: i.p256dh, auth: i.auth } },
            mensagem,
            { vapidDetails, TTL: 60 * 60 * 24, urgency: "high" }
          );
          enviados += 1;
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          // Aparelho não existe mais (app apagado / notificação desligada)
          if (status === 404 || status === 410) mortos.push(i.endpoint);
          else console.error("Falha ao enviar notificação:", status, (e as Error).message);
        }
      })
    );
  }

  if (mortos.length > 0) {
    await supabase.rpc("lembretes_remover_inscricoes", { p_segredo: segredo, p_endpoints: mortos });
  }

  return NextResponse.json({ lembretes: (r.itens || []).length, enviados, removidos: mortos.length });
}
