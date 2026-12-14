/**
 * Client Ollama minimal, limité à CETTE machine : adresse de bouclage obligatoire et
 * modèles « cloud » d'Ollama exclus (ils relaient les demandes vers ollama.com).
 * `node:http` plutôt que `fetch` : ce dernier coupe après 5 min sans en-têtes, ce qu'un
 * modèle local sur CPU peut dépasser.
 */
import * as http from 'node:http';

export interface LocalModel {
  name: string;
  sizeBytes: number;
}

export function parseLocalEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  const loopback = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol !== 'http:' || !loopback) {
    throw new Error(`not a local address: ${endpoint}`);
  }
  return url;
}

/** Modèles locaux capables de rédiger : ni cloud, ni embeddings. */
export function usableModels(tags: unknown): LocalModel[] {
  const models = (tags as { models?: unknown })?.models;
  if (!Array.isArray(models)) return [];
  return models
    .filter(
      (m) =>
        typeof m?.name === 'string' &&
        !m.remote_host &&
        !m.remote_model &&
        !/[:-]cloud$/i.test(m.name) &&
        !/embed|bert|bge/i.test(`${m.name} ${m.details?.family ?? ''}`),
    )
    .map((m) => ({ name: m.name, sizeBytes: Number(m.size) || 0 }));
}

export async function listModels(endpoint: string): Promise<LocalModel[]> {
  return usableModels(await request(endpoint, '/api/tags', undefined, AbortSignal.timeout(4_000)));
}

export async function chatJson(
  endpoint: string,
  model: string,
  system: string,
  user: string,
  schema: object,
  signal: AbortSignal,
): Promise<unknown> {
  const res = (await request(
    endpoint,
    '/api/chat',
    {
      model,
      stream: false,
      think: false,
      format: schema,
      options: { temperature: 0, num_ctx: 8192, num_predict: 2048 },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    },
    signal,
  )) as { message?: { content?: string } };
  return JSON.parse(res?.message?.content ?? '');
}

function request(endpoint: string, path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
  const url = new URL(path, parseLocalEndpoint(endpoint));
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new Error(`Ollama HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error('Ollama returned an unreadable response'));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
