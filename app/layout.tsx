import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: '图析 · Figure Review',
  description: '解析生命科学论文 Figure，生成逐面板证据解读与可执行复现方案。',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
