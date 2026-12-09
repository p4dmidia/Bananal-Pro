import type { Context } from 'hono';
import type { Env } from '../types';
import { getSupabaseClient } from '../lib/supabase';
import { applyCorsHeaders } from '../lib/cors';

const UPDATE_PHONE_HEADERS =
  'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization';

export async function handleUpdateProfilePhone(c: Context<{ Bindings: Env }>) {
  applyCorsHeaders(c, {
    methods: 'GET,OPTIONS,PATCH,DELETE,POST,PUT',
    headers: UPDATE_PHONE_HEADERS,
  });

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 200);
  }

  if (c.req.method !== 'POST') {
    return c.json({ error: 'Method not allowed' }, 405);
  }

  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Não autorizado. Token ausente.' }, 401);
  }

  const token = authHeader.split(' ')[1];
  const body = await c.req.json().catch(() => ({}));
  const { email, phone } = body as any;

  if (!email || !phone) {
    return c.json({ error: 'Email e WhatsApp são obrigatórios.' }, 400);
  }

  try {
    const supabase = getSupabaseClient(c.env, { requireServiceRole: true });

    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser(token);
    if (authError || !authUser) {
      return c.json({ error: 'Sessão inválida ou expirada.' }, 401);
    }

    console.log(`Updating phone/WhatsApp for user email: ${email} to: ${phone}`);

    // Wait up to 3 seconds for the Supabase Auth trigger to create the profile row
    let profile: { id: any; mocha_user_id: any; role: any } | null = null;
    let retries = 5;

    while (retries > 0) {
      const { data } = await supabase
        .from('user_profiles')
        .select('id, mocha_user_id, role')
        .eq('email', email.trim().toLowerCase())
        .maybeSingle();

      if (data) {
        profile = data;
        break;
      }

      console.log(`Profile row not found yet. Retrying in 600ms... (Retries left: ${retries})`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      retries--;
    }

    if (!profile) {
      return c.json({ error: 'Perfil do usuário não encontrado no sistema.' }, 404);
    }

    // Verify if the authenticated user has permission (is owner or is admin)
    const isOwner = profile.mocha_user_id === authUser.id;
    let isAdmin = false;

    if (!isOwner) {
      const { data: callerProfile } = await supabase
        .from('user_profiles')
        .select('role')
        .eq('mocha_user_id', authUser.id)
        .maybeSingle();
      if (callerProfile?.role === 'admin') {
        isAdmin = true;
      }
    }

    if (!isOwner && !isAdmin) {
      return c.json(
        { error: 'Acesso negado. Você só pode atualizar o seu próprio perfil.' },
        403
      );
    }

    const { error: updateError } = await supabase
      .from('user_profiles')
      .update({ phone: phone.trim() })
      .eq('id', profile.id);

    if (updateError) {
      throw updateError;
    }

    console.log(`Successfully updated WhatsApp for user ${email}`);
    return c.json({ success: true }, 200);
  } catch (error: any) {
    console.error('Error updating profile phone:', error);
    return c.json({ error: error.message || 'Erro interno no servidor.' }, 500);
  }
}
