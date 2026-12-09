import type { Context } from 'hono';
import type { Env } from '../types';
import { getSupabaseClient } from '../lib/supabase';
import { applyCorsHeaders } from '../lib/cors';

export async function handleCompanyTransactions(c: Context<{ Bindings: Env }>) {
  applyCorsHeaders(c, { methods: 'GET,POST,DELETE,OPTIONS' });

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 200);
  }

  // 1. Authenticate & Authorize (Admins and Partners only)
  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Não autorizado. Token ausente.' }, 401);
  }

  const token = authHeader.split(' ')[1];

  try {
    const supabase = getSupabaseClient(c.env);

    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser(token);
    if (authError || !authUser) {
      return c.json({ error: 'Sessão inválida ou expirada.' }, 401);
    }

    const { data: profile, error: profileError } = await supabase
      .from('user_profiles')
      .select('role')
      .eq('mocha_user_id', authUser.id)
      .maybeSingle();

    if (profileError || !profile || (profile.role !== 'admin' && profile.role !== 'partner')) {
      return c.json(
        {
          error:
            'Acesso negado. Apenas administradores e sócios podem gerenciar gastos da empresa.',
        },
        403
      );
    }

    // 2. Route Request Methods
    if (c.req.method === 'GET') {
      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .is('user_id', null)
        .is('area_id', null)
        .order('created_at', { ascending: false });

      if (error) {
        return c.json({ error: 'Erro ao buscar transações: ' + error.message }, 500);
      }

      return c.json(data || [], 200);
    }

    if (c.req.method === 'POST') {
      const body = await c.req.json().catch(() => ({}));
      const { type, amount, description, created_at } = body as any;

      if (!type || !amount || !description) {
        return c.json(
          { error: 'Campos obrigatórios ausentes: type, amount, description.' },
          400
        );
      }

      const numericAmount = Number(amount);
      if (isNaN(numericAmount) || numericAmount <= 0) {
        return c.json({ error: 'O valor deve ser um número positivo.' }, 400);
      }

      const payload: any = {
        type,
        amount: numericAmount,
        description,
        user_id: null,
        area_id: null,
        status: 'completed',
      };

      if (created_at) {
        payload.created_at = new Date(created_at).toISOString();
      }

      const { data, error } = await supabase
        .from('transactions')
        .insert(payload)
        .select('*')
        .maybeSingle();

      if (error || !data) {
        return c.json(
          { error: 'Erro ao salvar transação: ' + (error?.message || 'Database error') },
          500
        );
      }

      return c.json({ success: true, transaction: data }, 200);
    }

    if (c.req.method === 'DELETE') {
      const body = await c.req.json().catch(() => ({}));
      const { id } = body as any;

      if (!id) {
        return c.json({ error: 'ID da transação ausente.' }, 400);
      }

      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('id', Number(id))
        .is('user_id', null);

      if (error) {
        return c.json({ error: 'Erro ao excluir transação: ' + error.message }, 500);
      }

      return c.json({ success: true, message: 'Transação excluída com sucesso.' }, 200);
    }

    return c.json({ error: 'Method not allowed' }, 405);
  } catch (err: any) {
    console.error('Erro no endpoint de controle de gastos:', err);
    return c.json({ error: err.message || 'Internal Server Error' }, 500);
  }
}
