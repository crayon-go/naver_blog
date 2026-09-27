import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import AccountTabs from "./account-tabs";
import { accountDirectory } from "@/lib/account-registry";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// 계정별 인스턴스를 브라우저 탭 제목으로도 구분한다(탭 여러 개 띄워 두고 오갈 때).
export function generateMetadata(): Metadata {
  const current = accountDirectory().find((account) => account.current);
  return {
    title: current ? `발행 스튜디오 · ${current.label}` : "발행 스튜디오",
    description: "네이버 생활건강 블로그 발행 자동화 스튜디오",
  };
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ko"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <AccountTabs accounts={accountDirectory()} />
        {children}
      </body>
    </html>
  );
}
