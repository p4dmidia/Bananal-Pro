import type { Context } from 'hono';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Env } from '../types';
import { getSupabaseClient } from '../lib/supabase';
import { applyCorsHeaders } from '../lib/cors';

export async function handleWebhook(c: Context<{ Bindings: Env }>) {
  applyCorsHeaders(c, { methods: 'POST,OPTIONS' });

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 200);
  }

  if (c.req.method !== 'POST') {
    return c.json({ error: 'Method not allowed' }, 405);
  }

  const MERCADO_PAGO_ACCESS_TOKEN = c.env.MERCADO_PAGO_ACCESS_TOKEN || '';
  if (!MERCADO_PAGO_ACCESS_TOKEN) {
    console.error('Webhook: MERCADO_PAGO_ACCESS_TOKEN não está configurado.');
    return c.json({ error: 'MERCADO_PAGO_ACCESS_TOKEN not configured.' }, 500);
  }

  if (!c.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.warn(
      'Webhook: A variável SUPABASE_SERVICE_ROLE_KEY não está configurada. RLS no banco de dados pode bloquear a atualização do status do pedido e do usuário.'
    );
  }

  try {
    const supabase = getSupabaseClient(c.env);
    const queryTopic = c.req.query('topic') || c.req.query('type');
    const queryId = c.req.query('id');

    const rawBody = await c.req.text();
    let body: any = null;

    if (rawBody && rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch (err: any) {
        console.error('Webhook: Erro ao fazer parse do corpo da requisição:', err);
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    }

    // Se o corpo veio vazio mas temos dados na Query String (IPN), normaliza para o formato padrão do webhook
    if ((!body || Object.keys(body).length === 0) && queryTopic && queryId) {
      console.log(
        `Webhook: Normalizando notificação IPN via Query String. Topic/Type: ${queryTopic}, ID: ${queryId}`
      );
      body = {
        type: queryTopic,
        topic: queryTopic,
        resource:
          queryTopic === 'preapproval'
            ? `https://api.mercadopago.com/preapproval/${queryId}`
            : queryTopic === 'authorized_payment'
              ? `https://api.mercadopago.com/authorized_payments/${queryId}`
              : `https://api.mercadolibre.com/v1/payments/${queryId}`,
        data: { id: queryId },
      };
    }

    if (!body) {
      console.warn(
        'Webhook: Corpo da requisição vazio e sem parâmetros IPN válidos na Query String.'
      );
      return c.json({ error: 'Empty request body and no valid query parameters.' }, 400);
    }

    console.log('Webhook do Mercado Pago recebido:', JSON.stringify(body));

    let paymentId = '';
    let preapprovalId = '';
    let authorizedPaymentId = '';

    // 1. Extração por topic/resource (formato IPN clássico/antigo)
    if (body.topic === 'payment' && body.resource) {
      const parts = body.resource.split('/');
      paymentId = parts[parts.length - 1];
    } else if (body.topic === 'preapproval' && body.resource) {
      const parts = body.resource.split('/');
      preapprovalId = parts[parts.length - 1];
    } else if (body.topic === 'authorized_payment' && body.resource) {
      const parts = body.resource.split('/');
      authorizedPaymentId = parts[parts.length - 1];
    }
    // 2. Extração por type/action e data.id (formato Webhook novo)
    else if (body.data && body.data.id) {
      const entityId = body.data.id.toString();
      const type = body.type || body.topic || '';
      const action = body.action || '';

      if (type === 'payment' || action.startsWith('payment.')) {
        paymentId = entityId;
      } else if (
        type === 'subscription_preapproval' ||
        type === 'preapproval' ||
        action.startsWith('subscription_preapproval.') ||
        action.startsWith('preapproval.')
      ) {
        preapprovalId = entityId;
      } else if (
        type === 'subscription_authorized_payment' ||
        type === 'authorized_payment' ||
        action.startsWith('subscription_authorized_payment.') ||
        action.startsWith('authorized_payment.')
      ) {
        authorizedPaymentId = entityId;
      }
    }

    // Se identificamos um pagamento de assinatura autorizado, buscamos o ID do pagamento real
    if (authorizedPaymentId) {
      console.log(
        `Webhook: Buscando detalhes do pagamento autorizado de assinatura: ${authorizedPaymentId}`
      );
      try {
        const authRes = await fetch(
          `https://api.mercadopago.com/authorized_payments/${authorizedPaymentId}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
            },
          }
        );
        const authData: any = await authRes.json();
        if (authRes.ok && authData.payment?.id) {
          paymentId = authData.payment.id.toString();
          console.log(
            `Webhook: ID do pagamento real obtido da assinatura via authorized_payment: ${paymentId}`
          );
        } else {
          console.error(
            `Webhook: Erro ao buscar pagamento autorizado de assinatura ${authorizedPaymentId}:`,
            authData
          );
        }
      } catch (err) {
        console.error(
          `Webhook: Erro de rede ao buscar pagamento autorizado de assinatura ${authorizedPaymentId}:`,
          err
        );
      }
    }
    // Se identificamos uma assinatura/preapproval, buscamos seu pagamento mais recente
    else if (preapprovalId) {
      console.log(
        `Webhook: Recebida notificação de assinatura (preapproval): ${preapprovalId}. Buscando pagamentos associados...`
      );
      try {
        const payRes = await fetch(
          `https://api.mercadopago.com/authorized_payments/search?preapproval_id=${preapprovalId}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
            },
          }
        );
        const payData: any = await payRes.json();
        if (payRes.ok && payData.results && payData.results.length > 0) {
          const approvedPayment = payData.results.find(
            (p: any) => p.payment?.status === 'approved' || p.status === 'processed'
          );
          if (approvedPayment && approvedPayment.payment?.id) {
            paymentId = approvedPayment.payment.id.toString();
            console.log(
              `Webhook: ID do pagamento real obtido da busca de preapproval ${preapprovalId}: ${paymentId}`
            );
          } else {
            console.warn(
              `Webhook: Nenhum pagamento aprovado/processado encontrado para preapproval ${preapprovalId}`
            );
          }
        } else {
          console.log(
            `Webhook: Nenhum pagamento em authorized_payments para preapproval ${preapprovalId}. Verificando status da assinatura diretamente...`
          );
        }
      } catch (err) {
        console.error(
          `Webhook: Erro de rede ao buscar pagamentos para preapproval ${preapprovalId}:`,
          err
        );
      }

      if (!paymentId) {
        try {
          const preRes = await fetch(
            `https://api.mercadopago.com/preapproval/${preapprovalId}`,
            {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
              },
            }
          );
          const preData: any = await preRes.json();
          if (preRes.ok && preData.id) {
            console.log(
              `Webhook: Preapproval direto ${preapprovalId} obtido. Status: ${preData.status}`
            );
            return await handlePreapprovalDirect(supabase, c.env, preData, c);
          }
        } catch (err) {
          console.error(`Webhook: Erro ao buscar preapproval direto ${preapprovalId}:`, err);
        }
      }
    }

    if (!paymentId) {
      console.warn('ID do pagamento ou assinatura ativa não processada no corpo do Webhook.');
      return c.json(
        {
          status: 'ignored',
          message: 'No payment ID or actionable preapproval found in webhook.',
        },
        200
      );
    }

    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
      },
    });

    const paymentData: any = await mpRes.json();

    if (!mpRes.ok) {
      console.error(`Erro ao consultar pagamento ${paymentId} no Mercado Pago:`, paymentData);
      return c.json({ error: 'Erro ao validar pagamento no Mercado Pago.' }, 400);
    }

    const { status, status_detail } = paymentData;
    console.log(`Status do pagamento ${paymentId}: ${status} (${status_detail})`);

    const lookupCode =
      paymentData.metadata?.preapproval_id ||
      paymentData.point_of_interaction?.transaction_data?.subscription_id ||
      paymentData.preapproval_id ||
      paymentId;

    if (status === 'approved') {
      const { data: orders, error: orderError } = await supabase
        .from('orders')
        .select('*')
        .eq('tracking_code', lookupCode)
        .order('created_at', { ascending: false });

      let order = orders && orders.length > 0 ? orders[0] : null;

      if (orderError) {
        console.error('Erro ao buscar pedido no Supabase via Webhook:', orderError);
        return c.json({ error: 'Database error searching order.' }, 500);
      }

      if (!order) {
        console.warn(
          `Pedido com tracking_code ${lookupCode} não foi encontrado no banco. Tentando criar pedido retroativo pelo e-mail.`
        );
        const payerEmail = paymentData.payer?.email;
        if (payerEmail) {
          const { data: userProfile } = await supabase
            .from('user_profiles')
            .select('id, full_name')
            .eq('email', payerEmail)
            .maybeSingle();

          if (userProfile) {
            const { data: newOrder, error: newOrderError } = await supabase
              .from('orders')
              .insert({
                user_id: userProfile.id,
                total_amount: Number(paymentData.transaction_amount || 497.0),
                status: 'paid',
                payment_method:
                  paymentData.payment_method_id === 'pix' ? 'PIX' : 'Cartão de Crédito',
                tracking_code: lookupCode,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .select('*')
              .maybeSingle();

            if (!newOrderError && newOrder) {
              console.log(
                `Pedido #${newOrder.id} criado retroativamente para ${userProfile.full_name}.`
              );
              order = newOrder;
            } else {
              console.error('Erro ao criar pedido retroativo:', newOrderError);
            }
          }
        }
      }

      if (order && !order.user_id) {
        console.log(
          `Pedido #${order.id} encontrado mas sem user_id. Tentando vincular pelo e-mail do Mercado Pago...`
        );
        const payerEmail = paymentData.payer?.email;
        if (payerEmail) {
          const { data: userProfile } = await supabase
            .from('user_profiles')
            .select('id')
            .eq('email', payerEmail)
            .maybeSingle();

          if (userProfile) {
            const { error: linkError } = await supabase
              .from('orders')
              .update({ user_id: userProfile.id })
              .eq('id', order.id);

            if (!linkError) {
              console.log(
                `Pedido #${order.id} auto-vinculado ao usuário ID ${userProfile.id} via e-mail.`
              );
              order.user_id = userProfile.id;
            } else {
              console.error('Erro ao auto-vincular pedido órfão:', linkError);
            }
          }
        }
      }

      if (!order) {
        console.warn(`Pedido com tracking_code ${lookupCode} não pôde ser encontrado nem criado.`);
        return c.json(
          { status: 'ignored', message: 'Order not found and could not be created.' },
          200
        );
      }

      if (order.status !== 'paid') {
        const { data: updatedOrders, error: updateOrderError } = await supabase
          .from('orders')
          .update({
            status: 'paid',
            updated_at: new Date().toISOString(),
          })
          .eq('id', order.id)
          .neq('status', 'paid')
          .select('*');

        if (updateOrderError) {
          console.error(`Erro ao atualizar pedido #${order.id} para pago:`, updateOrderError);
          return c.json({ error: 'Database error updating order.' }, 500);
        }

        if (updatedOrders && updatedOrders.length > 0) {
          console.log(`Pedido #${order.id} atualizado para 'paid'.`);

          if (order.user_id) {
            const { error: updateProfileError } = await supabase
              .from('user_profiles')
              .update({
                is_active: true,
                updated_at: new Date().toISOString(),
              })
              .eq('id', order.user_id);

            if (updateProfileError) {
              console.error(
                `Erro ao ativar acesso do usuário ID ${order.user_id}:`,
                updateProfileError
              );
              return c.json({ error: 'Database error activating profile.' }, 500);
            }

            console.log(`Perfil de Usuário ID ${order.user_id} ativado (is_active = true).`);

            try {
              await processProfitSharingAndNotifications(supabase, c.env, order, paymentData);
            } catch (err) {
              console.error('Erro no processamento de divisão de lucros/notificação:', err);
            }
          }
        } else {
          console.log(
            `Pedido #${order.id} já foi atualizado para 'paid' por outra requisição concorrente.`
          );
        }
      } else {
        console.log(
          `Pedido #${order.id} já estava marcado como 'paid'. Ignorando processamento redundante.`
        );
      }
    } else if (
      status === 'rejected' ||
      status === 'cancelled' ||
      status === 'refunded' ||
      status === 'charged_back'
    ) {
      console.log(
        `Pagamento ${paymentId} não foi aprovado (status: ${status}). Processando desativação...`
      );

      const { data: orders, error: orderError } = await supabase
        .from('orders')
        .select('*')
        .eq('tracking_code', lookupCode)
        .order('created_at', { ascending: false });

      const order = orders && orders.length > 0 ? orders[0] : null;

      if (orderError) {
        console.error('Erro ao buscar pedido no Supabase via Webhook:', orderError);
        return c.json({ error: 'Database error searching order.' }, 500);
      }

      if (order) {
        const newOrderStatus = status === 'refunded' ? 'refunded' : 'cancelled';
        await supabase
          .from('orders')
          .update({
            status: newOrderStatus,
            updated_at: new Date().toISOString(),
          })
          .eq('id', order.id);

        if (order.user_id) {
          const { data: activePaidOrders, error: activeOrdersError } = await supabase
            .from('orders')
            .select('*')
            .eq('user_id', order.user_id)
            .eq('status', 'paid')
            .neq('id', order.id);

          let hasActiveSubscription = false;
          if (!activeOrdersError && activePaidOrders && activePaidOrders.length > 0) {
            const now = new Date();
            for (const o of activePaidOrders) {
              const createdDate = new Date(o.created_at);
              const amount = Number(o.total_amount);
              const daysLimit = amount <= 320 ? 90 : amount <= 400 ? 180 : 365;
              const expirationDate = new Date(
                createdDate.getTime() + daysLimit * 24 * 60 * 60 * 1000
              );
              if (now <= expirationDate) {
                hasActiveSubscription = true;
                break;
              }
            }
          }

          if (!hasActiveSubscription) {
            const { error: updateProfileError } = await supabase
              .from('user_profiles')
              .update({
                is_active: false,
                updated_at: new Date().toISOString(),
              })
              .eq('id', order.user_id);

            if (updateProfileError) {
              console.error(
                `Erro ao desativar acesso do usuário ID ${order.user_id}:`,
                updateProfileError
              );
              return c.json({ error: 'Database error deactivating profile.' }, 500);
            }

            console.log(
              `Perfil de Usuário ID ${order.user_id} desativado devido a pagamento ${status}.`
            );
          } else {
            console.log(
              `Perfil de Usuário ID ${order.user_id} mantido ativo (is_active = true) pois possui outro pedido pago e válido.`
            );
          }
        }
      }
    }

    return c.json({ status: 'success', paymentId }, 200);
  } catch (error: any) {
    console.error('Erro inesperado ao processar Webhook do Mercado Pago:', error);
    return c.json({ error: error.message || 'Internal Server Error' }, 500);
  }
}

async function processProfitSharingAndNotifications(
  supabase: SupabaseClient,
  env: Env,
  order: any,
  paymentData: any
) {
  try {
    const TELEGRAM_BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
    const TELEGRAM_CHAT_ID = env.TELEGRAM_CHAT_ID;

    const { data: buyerProfile } = await supabase
      .from('user_profiles')
      .select('full_name, email')
      .eq('id', order.user_id)
      .maybeSingle();

    const buyerName = buyerProfile?.full_name || 'Produtor Bananal';

    if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
      const amount = Number(order.total_amount);
      const planName = amount <= 320 ? 'Trimestral' : amount <= 400 ? 'Semestral' : 'Anual';
      const paymentMethodName =
        paymentData.payment_method_id === 'pix' ? 'Pix' : 'Cartão de Crédito';
      const formattedAmount = amount.toLocaleString('pt-BR', {
        style: 'currency',
        currency: 'BRL',
      });

      const messageText = `🔔 Nova Venda Aprovada!\n📦 Plano: ${planName}\n💰 Valor Bruto: ${formattedAmount}\n💳 Método de Pagamento: ${paymentMethodName}\nCliente ${buyerName}`;

      try {
        console.log('Sending Telegram notification...');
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
          console.error('Erro ao enviar mensagem para o Telegram:', await teleRes.text());
        } else {
          console.log('Telegram notification sent successfully.');
        }
      } catch (teleErr) {
        console.error('Erro de rede ao enviar mensagem para o Telegram:', teleErr);
      }
    }

    const gatewayFee =
      paymentData.fee_details?.reduce(
        (sum: number, fee: any) => sum + (Number(fee.amount) || 0),
        0
      ) || 0;
    const netAmount = Number(order.total_amount) - gatewayFee;
    const distributableAmount = netAmount * 0.5;

    const { data: shares, error: sharesError } = await supabase
      .from('profit_sharing_config')
      .select('*');

    if (sharesError) {
      console.error('Erro ao carregar regras de divisão de lucros:', sharesError);
      return;
    }

    if (shares && shares.length > 0) {
      const earningsToInsert = shares.map((share: any) => {
        const partnerAmount = distributableAmount * (Number(share.share_percentage) / 100);
        return {
          order_id: order.id,
          user_id: share.user_id,
          amount: Number(partnerAmount.toFixed(2)),
        };
      });

      const { error: insertErr } = await supabase
        .from('partner_earnings')
        .insert(earningsToInsert);

      if (insertErr) {
        console.error('Erro ao registrar ganhos dos sócios/PJs:', insertErr);
      } else {
        console.log(
          `Registrados ${earningsToInsert.length} lançamentos de comissões/dividendos.`
        );
      }
    }
  } catch (err) {
    console.error('Erro no processamento de divisão de lucros/notificação:', err);
  }
}

async function handlePreapprovalDirect(
  supabase: SupabaseClient,
  env: Env,
  preData: any,
  c: Context<{ Bindings: Env }>
) {
  try {
    const preapprovalId = preData.id.toString();
    const status = preData.status;
    const payerEmail = preData.payer_email;
    const externalRef = preData.external_reference;
    const nextPaymentDate = preData.next_payment_date;

    console.log(
      `handlePreapprovalDirect: ID ${preapprovalId}, Status: ${status}, Email: ${payerEmail}, ExtRef: ${externalRef}`
    );

    const { data: orders } = await supabase
      .from('orders')
      .select('*')
      .eq('tracking_code', preapprovalId)
      .order('created_at', { ascending: false });

    let order = orders && orders.length > 0 ? orders[0] : null;

    let targetUserId = order?.user_id || (externalRef ? Number(externalRef) : null);

    if (!targetUserId && payerEmail) {
      const { data: userProfile } = await supabase
        .from('user_profiles')
        .select('id, full_name')
        .eq('email', payerEmail)
        .maybeSingle();

      if (userProfile) {
        targetUserId = userProfile.id;
      }
    }

    if (!order && targetUserId) {
      const { data: newOrder, error: createOrderErr } = await supabase
        .from('orders')
        .insert({
          user_id: targetUserId,
          total_amount: Number(preData.auto_recurring?.transaction_amount || 97.0),
          status: status === 'authorized' ? 'authorized' : 'cancelled',
          payment_method: 'Cartão de Crédito',
          tracking_code: preapprovalId,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select('*')
        .maybeSingle();

      if (!createOrderErr && newOrder) {
        order = newOrder;
      }
    }

    if (status === 'authorized') {
      if (order && order.status !== 'paid' && order.status !== 'authorized') {
        await supabase
          .from('orders')
          .update({ status: 'authorized', updated_at: new Date().toISOString() })
          .eq('id', order.id);
      }

      if (targetUserId) {
        const updatePayload: any = {
          is_active: true,
          updated_at: new Date().toISOString(),
        };
        if (nextPaymentDate) {
          updatePayload.trial_ends_at = nextPaymentDate;
        }

        const { error: profileErr } = await supabase
          .from('user_profiles')
          .update(updatePayload)
          .eq('id', targetUserId);

        if (
          profileErr &&
          (profileErr.message?.includes('trial_ends_at') || profileErr.code === '42703')
        ) {
          await supabase
            .from('user_profiles')
            .update({ is_active: true, updated_at: new Date().toISOString() })
            .eq('id', targetUserId);
          console.log(`Webhook: Perfil ID ${targetUserId} ativado sem coluna trial_ends_at.`);
        } else {
          console.log(
            `Webhook: Perfil ID ${targetUserId} ativado com sucesso. Trial até: ${nextPaymentDate || 'N/A'}`
          );
        }

        try {
          const TELEGRAM_BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
          const TELEGRAM_CHAT_ID = env.TELEGRAM_CHAT_ID;

          if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
            const { data: profile } = await supabase
              .from('user_profiles')
              .select('full_name')
              .eq('id', targetUserId)
              .maybeSingle();

            const clientName = profile?.full_name || payerEmail || 'Novo Assinante';
            const trialDateFormatted = nextPaymentDate
              ? new Date(nextPaymentDate).toLocaleDateString('pt-BR', {
                  timeZone: 'America/Sao_Paulo',
                })
              : 'em 7 dias';

            const planName =
              Number(preData.auto_recurring?.transaction_amount || 97) > 150 ? 'Anual' : 'Mensal';

            const msg = `🌱 Novo Teste Grátis de 7 Dias!\n📦 Plano: ${planName}\n💳 Cartão Validado com Sucesso\n👤 Cliente: ${clientName}\n🗓️ Primeira Cobrança: ${trialDateFormatted}\n💡 As comissões serão geradas na data da primeira cobrança.`;

            await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: msg }),
            });
          }
        } catch (teleErr) {
          console.error('Erro ao enviar notificação de trial no Telegram via webhook:', teleErr);
        }
      }

      return c.json(
        { status: 'success', message: 'Preapproval trial authorized and user activated' },
        200
      );
    } else if (status === 'cancelled' || status === 'paused') {
      console.log(`Webhook: Assinatura ${preapprovalId} cancelada/pausada. Desativando usuário...`);
      if (order) {
        await supabase
          .from('orders')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .eq('id', order.id);
      }
      if (targetUserId) {
        await supabase
          .from('user_profiles')
          .update({ is_active: false, updated_at: new Date().toISOString() })
          .eq('id', targetUserId);
      }
      return c.json({ status: 'success', message: `Preapproval ${status} processed` }, 200);
    }

    return c.json(
      { status: 'ignored', message: `Preapproval status ${status} not actionable` },
      200
    );
  } catch (err: any) {
    console.error('Erro ao processar preapproval direto no Webhook:', err);
    return c.json({ error: err.message || 'Internal Server Error' }, 500);
  }
}
