import type { Context } from 'hono';
import type { Env } from '../types';
import { getSupabaseClient } from '../lib/supabase';
import { applyCorsHeaders } from '../lib/cors';

export async function handleCreateManualSubscription(c: Context<{ Bindings: Env }>) {
  applyCorsHeaders(c, { methods: 'POST,OPTIONS' });

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 200);
  }

  if (c.req.method !== 'POST') {
    return c.json({ error: 'Method not allowed' }, 405);
  }

  // 1. Authorization checks
  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Não autorizado. Token ausente.' }, 401);
  }

  const token = authHeader.split(' ')[1];

  try {
    const supabase = getSupabaseClient(c.env);

    // Validate session token with Supabase
    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser(token);
    if (authError || !authUser) {
      return c.json({ error: 'Sessão inválida ou expirada. Faça login novamente.' }, 401);
    }

    // Get auth user profile to verify role
    const { data: adminProfile, error: adminProfileError } = await supabase
      .from('user_profiles')
      .select('full_name, role')
      .eq('mocha_user_id', authUser.id)
      .maybeSingle();

    if (adminProfileError || !adminProfile || adminProfile.role !== 'admin') {
      return c.json(
        { error: 'Acesso negado. Apenas administradores podem lançar assinaturas manuais.' },
        403
      );
    }

    // 2. Parse and validate payload
    const body = await c.req.json().catch(() => ({}));
    const { userId, amount, paymentMethod, trackingCode } = body as any;

    if (!userId || !amount || !paymentMethod) {
      return c.json(
        { error: 'Campos obrigatórios ausentes: userId, amount, paymentMethod.' },
        400
      );
    }

    const numericAmount = Number(amount);
    if (isNaN(numericAmount) || numericAmount <= 0) {
      return c.json({ error: 'Valor da assinatura deve ser um número positivo.' }, 400);
    }

    // Get selected user profile
    const { data: userProfile, error: userProfileError } = await supabase
      .from('user_profiles')
      .select('full_name, email')
      .eq('id', Number(userId))
      .maybeSingle();

    if (userProfileError || !userProfile) {
      return c.json({ error: 'Usuário selecionado não encontrado no sistema.' }, 404);
    }

    const finalTrackingCode = trackingCode || `MANUAL-${Date.now()}`;

    // 3. Insert paid order
    const { data: newOrder, error: orderError } = await supabase
      .from('orders')
      .insert({
        user_id: Number(userId),
        total_amount: numericAmount,
        status: 'paid',
        payment_method: paymentMethod,
        tracking_code: finalTrackingCode,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .select('*')
      .maybeSingle();

    if (orderError || !newOrder) {
      console.error('Erro ao inserir pedido manual no banco:', orderError);
      return c.json(
        { error: 'Erro ao registrar assinatura: ' + (orderError?.message || 'Database error') },
        500
      );
    }

    // 4. Activate user profile
    const { error: profileUpdateError } = await supabase
      .from('user_profiles')
      .update({
        is_active: true,
        updated_at: new Date().toISOString(),
      })
      .eq('id', Number(userId));

    if (profileUpdateError) {
      console.error('Erro ao ativar perfil de usuário:', profileUpdateError);
    }

    // 5. Calculate and insert Profit Sharing (partner_earnings)
    const distributableAmount = numericAmount * 0.5;

    const { data: shares, error: sharesError } = await supabase
      .from('profit_sharing_config')
      .select('*');

    if (sharesError) {
      console.error('Erro ao carregar regras de rateio para assinatura manual:', sharesError);
    } else if (shares && shares.length > 0) {
      const earningsToInsert = shares.map((share: any) => {
        const partnerAmount = distributableAmount * (Number(share.share_percentage) / 100);
        return {
          order_id: newOrder.id,
          user_id: share.user_id,
          amount: Number(partnerAmount.toFixed(2)),
        };
      });

      const { error: insertErr } = await supabase
        .from('partner_earnings')
        .insert(earningsToInsert);

      if (insertErr) {
        console.error('Erro ao registrar ganhos de rateio para assinatura manual:', insertErr);
      } else {
        console.log(
          `Registrados ${earningsToInsert.length} lançamentos de rateio para o pedido manual #${newOrder.id}.`
        );
      }
    }

    // 6. Telegram notification
    const TELEGRAM_BOT_TOKEN = c.env.TELEGRAM_BOT_TOKEN;
    const TELEGRAM_CHAT_ID = c.env.TELEGRAM_CHAT_ID;

    if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
      const planName = numericAmount > 150 ? 'Anual' : 'Mensal';
      const formattedAmount = numericAmount.toLocaleString('pt-BR', {
        style: 'currency',
        currency: 'BRL',
      });
      const adminName = adminProfile.full_name || 'Admin';
      const buyerName = userProfile.full_name || 'Produtor Bananal';

      const messageText = `🔔 Nova Assinatura Manual Criada!\n📦 Plano: ${planName}\n💰 Valor: ${formattedAmount}\n💳 Meio de Pagamento: ${paymentMethod}\n👤 Cliente: ${buyerName} (${userProfile.email})\n✍️ Por Admin: ${adminName}\n📝 Ref: ${finalTrackingCode}`;

      try {
        console.log('Enviando notificação de venda manual para Telegram...');
        const teleRes = await fetch(
          `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: TELEGRAM_CHAT_ID,
              text: messageText,
            }),
          }
        );
        if (!teleRes.ok) {
          console.error('Erro ao notificar Telegram para venda manual:', await teleRes.text());
        }
      } catch (teleErr) {
        console.error('Erro de rede ao notificar Telegram:', teleErr);
      }
    }

    return c.json(
      {
        success: true,
        message: 'Assinatura manual lançada com sucesso!',
        orderId: newOrder.id,
      },
      200
    );
  } catch (err: any) {
    console.error('Erro inesperado no lançamento de assinatura manual:', err);
    return c.json({ error: err.message || 'Erro interno do servidor.' }, 500);
  }
}
