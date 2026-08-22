import type { Metadata } from 'next';
import './globals.css';

const SITE_URL = 'https://tuxi-figure-review.ardent-apple-4828.chatgpt.site';
const TITLE = '图析 · Figure Review';
const DESCRIPTION = '上传生命科学论文 Figure 与图注，整理逐面板说明、数据与方法、绘图参数、R/Python 代码框架和图像对照结果。';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: SITE_URL },
  openGraph: {
    type: 'website',
    url: SITE_URL,
    title: TITLE,
    description: DESCRIPTION,
    siteName: TITLE,
    locale: 'zh_CN',
    images: [{ url: `${SITE_URL}/og.png`, width: 1731, height: 909, alt: '图析生命科学 Figure 复现工作台' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
    images: [`${SITE_URL}/og.png`],
  },
  robots: { index: true, follow: true },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
