import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { providerCredentials } from '@/db/schema';
import { encryptCredential } from '@/lib/credential-vault';
import { PROVIDERS, validateCustomEndpoint } from '@/lib/provider-config';
import { getRequestUser, unauthorized } from '@/lib/request-user';
import type { ProviderId, PublicCredential } from '@/lib/types';

export const dynamic = 'force-dynamic';

function toPublic(row: typeof providerCredentials.$inferSelect): PublicCredential {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider as ProviderId,
    model: row.model,
    endpoint: row.endpoint,
    keyHint: row.keyHint,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function GET(request: Request) {
  const user = getRequestUser(request);
  if (!user) return unauthorized();

  const rows = await getDb()
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.userId, user.userId))
    .orderBy(desc(providerCredentials.updatedAt));

  return Response.json({ credentials: rows.map(toPublic) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const user = getRequestUser(request);
  if (!user) return unauthorized();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: '请求格式无效。' }, { status: 400 });
  }

  const provider = String(body.provider || '') as ProviderId;
  const label = String(body.label || '').trim();
  const model = String(body.model || '').trim();
  const apiKey = String(body.apiKey || '').trim();
  let endpoint = String(body.endpoint || '').trim() || null;

  if (!(provider in PROVIDERS)) return Response.json({ error: '请选择受支持的提供商类型。' }, { status: 400 });
  if (!label || label.length > 60) return Response.json({ error: '请填写 1–60 个字符的配置名称。' }, { status: 400 });
  if (!model || model.length > 120) return Response.json({ error: '请填写有效的模型 ID。' }, { status: 400 });
  if (apiKey.length < 8 || apiKey.length > 512) return Response.json({ error: '请填写有效的 API Key。' }, { status: 400 });

  if (provider === 'compatible') {
    if (!endpoint) return Response.json({ error: '自定义提供商需要填写 API 地址。' }, { status: 400 });
    try {
      endpoint = validateCustomEndpoint(endpoint);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'API 地址无效。' }, { status: 400 });
    }
  } else {
    endpoint = null;
  }

  const encrypted = await encryptCredential(user.userId, apiKey);
  const now = new Date().toISOString();
  const row = {
    id: crypto.randomUUID(),
    userId: user.userId,
    label,
    provider,
    model,
    endpoint,
    encryptedKey: encrypted.encryptedKey,
    iv: encrypted.iv,
    keyHint: `•••• ${apiKey.slice(-4)}`,
    createdAt: now,
    updatedAt: now,
  };

  await getDb().insert(providerCredentials).values(row);
  return Response.json({ credential: toPublic(row) }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}

export async function DELETE(request: Request) {
  const user = getRequestUser(request);
  if (!user) return unauthorized();
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return Response.json({ error: '缺少要删除的配置。' }, { status: 400 });

  await getDb()
    .delete(providerCredentials)
    .where(and(eq(providerCredentials.id, id), eq(providerCredentials.userId, user.userId)));

  return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
