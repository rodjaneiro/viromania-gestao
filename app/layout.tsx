import type { Metadata, Viewport } from "next";
import "./globals.css";
import BackToHome from "./components/BackToHome";
import PWARegister from "./components/PWARegister";

export const metadata: Metadata = {
  title: "ViroMania Gestão",
  description: "Sistema de gestão financeira e operacional da ViroMania",
  manifest: "/manifest.webmanifest",
  applicationName: "ViroMania",
  appleWebApp: { capable: true, title: "ViroMania", statusBarStyle: "default" },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: "/icons/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#0f172a",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR">
      <body className="bg-slate-100 text-slate-800">
        <PWARegister />
        <BackToHome />
        {children}
      </body>
    </html>
  );
}