"use client";

import { useEffect } from "react";
import { confirmarAparelho } from "@/lib/notificacoes";

/*
 * Registra o service worker: permite instalar o sistema como aplicativo
 * e receber as notificações dos lembretes.
 */
export default function PWARegister() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw.js")
      // Notificações dos lembretes: confirma que este aparelho é de quem está logado
      .then(() => confirmarAparelho())
      .catch((error) => {
        console.error("Erro ao registrar Service Worker:", error);
      });
  }, []);

  return null;
}
