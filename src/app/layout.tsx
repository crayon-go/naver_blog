import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "발행 스튜디오",
  description: "네이버 블로그 콘텐츠 편집, 예약 발행 및 애드포스트 성과 관리",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ko"
      className="h-full antialiased"
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
