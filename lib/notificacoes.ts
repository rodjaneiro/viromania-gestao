// Notificações dos lembretes neste aparelho (celular ou computador).
//
// iPhone: só funciona com o app instalado na Tela de Início (Compartilhar →
// "Adicionar à Tela de Início") e iOS 16.4 ou mais novo.

import { supabase } from "@/lib/supabase";

export type SituacaoNotificacao =
  | "ativa" // este aparelho recebe
  | "desligada" // pode ativar
  | "bloqueada" // a pessoa negou no celular: precisa liberar nos ajustes
  | "instalar" // iPhone: precisa instalar o app primeiro
  | "sem_suporte"; // navegador não aceita

export function ehIphone() {
  if (typeof navigator === "undefined") return false;
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function appInstalado() {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function suporta() {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

async function registroSW() {
  const existente = await navigator.serviceWorker.getRegistration("/");
  if (existente) return existente;
  await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

function chaveParaBytes(base64: string) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const bruto = window.atob(b64);
  const bytes = new Uint8Array(bruto.length);
  for (let i = 0; i < bruto.length; i++) bytes[i] = bruto.charCodeAt(i);
  return bytes;
}

function nomeDoAparelho() {
  const ua = navigator.userAgent;
  if (/iphone/i.test(ua)) return "iPhone";
  if (/ipad/i.test(ua)) return "iPad";
  if (/android/i.test(ua)) return "Android";
  if (/windows/i.test(ua)) return "Computador (Windows)";
  if (/mac/i.test(ua)) return "Mac";
  return "Aparelho";
}

async function salvarNoBanco(sub: PushSubscription) {
  const json = sub.toJSON();
  const { error } = await supabase.rpc("registrar_push", {
    p_endpoint: sub.endpoint,
    p_p256dh: json.keys?.p256dh || "",
    p_auth: json.keys?.auth || "",
    p_aparelho: nomeDoAparelho(),
  });
  if (error) throw new Error(error.message);
}

export async function situacaoNotificacao(): Promise<SituacaoNotificacao> {
  if (!suporta()) return ehIphone() && !appInstalado() ? "instalar" : "sem_suporte";
  if (Notification.permission === "denied") return "bloqueada";
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager.getSubscription();
  return sub && Notification.permission === "granted" ? "ativa" : "desligada";
}

/** Pede permissão e liga as notificações deste aparelho (precisa de um toque). */
export async function ativarNotificacoes() {
  if (!suporta()) {
    throw new Error(
      ehIphone() && !appInstalado()
        ? "No iPhone, instale o app primeiro (Compartilhar → Adicionar à Tela de Início) e abra por ele."
        : "Este navegador não aceita notificações."
    );
  }

  const permissao = await Notification.requestPermission();
  if (permissao !== "granted") {
    throw new Error("Notificações não permitidas. Libere nos ajustes do celular/navegador.");
  }

  const { data: chave, error } = await supabase.rpc("lembretes_chave_publica");
  if (error) throw new Error(error.message);
  if (!chave) {
    throw new Error("O sistema está preparando as notificações. Tente de novo em 1 minuto.");
  }

  const reg = await registroSW();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: chaveParaBytes(String(chave)),
    });
  }
  await salvarNoBanco(sub);
}

/** Desliga as notificações deste aparelho. */
export async function desativarNotificacoes() {
  if (!suporta()) return;
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await supabase.rpc("remover_push", { p_endpoint: sub.endpoint });
  await sub.unsubscribe();
}

/**
 * Ao abrir o app: se este aparelho já recebe notificações, confirma no
 * banco que é de quem está logado agora (troca de conta no mesmo celular).
 */
export async function confirmarAparelho() {
  try {
    if (!suporta() || Notification.permission !== "granted") return;
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) await salvarNoBanco(sub);
  } catch {
    // sem login ou sem internet: tenta de novo na próxima vez
  }
}

/** Ao sair da conta: este aparelho para de receber. */
export async function esquecerAparelho() {
  try {
    if (!suporta()) return;
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) await supabase.rpc("remover_push", { p_endpoint: sub.endpoint });
  } catch {
    // ignora: sair da conta não pode travar
  }
}
