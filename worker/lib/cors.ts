import type { Context } from 'hono';
import type { Env } from '../types';

export interface CorsOptions {
  methods: string;
  headers?: string;
}

const DEFAULT_HEADERS = 'Content-Type, Authorization';

export function applyCorsHeaders(c: Context<{ Bindings: Env }>, options: CorsOptions): void {
  const origin = c.req.header('origin') || '*';
  c.header('Access-Control-Allow-Credentials', 'true');
  c.header('Access-Control-Allow-Origin', origin);
  c.header('Access-Control-Allow-Methods', options.methods);
  c.header('Access-Control-Allow-Headers', options.headers || DEFAULT_HEADERS);
}
