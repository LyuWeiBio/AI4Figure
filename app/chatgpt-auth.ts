import { headers } from 'next/headers';

export type ChatGPTUser = {
  userId: string;
  email: string;
  displayName: string;
};

export async function getChatGPTUser(): Promise<ChatGPTUser | null> {
  const requestHeaders = await headers();
  const userId = requestHeaders.get('oai-authenticated-user-id');
  const email = requestHeaders.get('oai-authenticated-user-email');
  if (!userId || !email) return null;

  const encodedName = requestHeaders.get('oai-authenticated-user-full-name');
  const nameEncoding = requestHeaders.get('oai-authenticated-user-full-name-encoding');
  let displayName = email;
  if (encodedName && nameEncoding === 'percent-encoded-utf-8') {
    try {
      displayName = decodeURIComponent(encodedName);
    } catch {
      displayName = email;
    }
  }
  return { userId, email, displayName };
}
