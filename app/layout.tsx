import type { Metadata } from 'next';
import './globals.css';

const TITLE = '科研 Figure 复现工作台';
const DESCRIPTION = '上传生命科学论文 Figure 与图注，整理逐面板说明、数据与方法、绘图参数、R/Python 代码框架和图像对照结果。';

function publicOrigin() {
  const value = process.env.SITE_ORIGIN?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const SITE_URL = publicOrigin();

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    type: 'website',
    title: TITLE,
    description: DESCRIPTION,
    siteName: TITLE,
    locale: 'zh_CN',
    ...(SITE_URL ? { url: SITE_URL, images: [{ url: `${SITE_URL}/og.png`, width: 1731, height: 909, alt: TITLE }] } : { images: [] }),
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
    images: SITE_URL ? [`${SITE_URL}/og.png`] : [],
  },
  robots: SITE_URL ? { index: true, follow: true } : { index: false, follow: false, noarchive: true },
  ...(SITE_URL ? { metadataBase: new URL(SITE_URL), alternates: { canonical: SITE_URL } } : {}),
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
