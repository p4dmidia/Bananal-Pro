import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { Env } from '../types';

export function getSupabaseUrl(env: Env): string {
  return env.SUPABASE_URL || env.VITE_SUPABASE_URL || '';
}

export function getSupabaseClient(
  env: Env,
  options?: { requireServiceRole?: boolean }
): SupabaseClient {
  const supabaseUrl = getSupabaseUrl(env);
  const supabaseKey = options?.requireServiceRole
    ? env.SUPABASE_SERVICE_ROLE_KEY || ''
    : env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY || '';

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('Missing Supabase environment variables in backend');
  }

  return createClient(supabaseUrl, supabaseKey);
}
