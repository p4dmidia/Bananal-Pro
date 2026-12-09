import type { Context } from 'hono';
import type { Env } from '../types';
import { getSupabaseClient } from '../lib/supabase';
import { applyCorsHeaders } from '../lib/cors';

const PROCESS_PAYMENT_HEADERS =
  'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization';

export async function handleProcessPayment(c: Context<{ Bindings: Env }>) {
  applyCorsHeaders(c, {
    methods: 'GET,OPTIONS,PATCH,DELETE,POST,PUT',
    headers: PROCESS_PAYMENT_HEADERS,
  });

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 200);
  }

  if (c.req.method !== 'POST') {
    return c.json({ error: 'Method not allowed' }, 405);
  }

  const MERCADO_PAGO_ACCESS_TOKEN = c.env.MERCADO_PAGO_ACCESS_TOKEN || '';
  if (!MERCADO_PAGO_ACCESS_TOKEN) {
    return c.json(
      {
        error:
          'Erro de configuração: A variável MERCADO_PAGO_ACCESS_TOKEN não está definida nas variáveis do Worker. Cadastre-a nas configurações do projeto.',
      },
      500
    );
  }

  try {
    const supabase = getSupabaseClient(c.env);
    const body = await c.req.json().catch(() => ({}));
    const {
      plan,
      user_id,
      payment_method_id,
      payer_email,
      cpf,
      first_name,
      last_name,
      formData,
    } = body as any;

    if (!plan || !user_id || !payment_method_id) {
      return c.json(
        { error: 'Parâmetros obrigatórios ausentes: plan, user_id e payment_method_id.' },
        400
      );
    }

    const planConfigs: Record<string, { amount: number; installments: number; title: string }> = {
      trimestral: { amount: 297.0, installments: 3, title: 'Banana PRO - Plano Trimestral' },
      semestral: { amount: 357.0, installments: 6, title: 'Banana PRO - Plano Semestral' },
      anual: { amount: 497.0, installments: 12, title: 'Banana PRO - Plano Anual' },
    };

    const selectedConfig = planConfigs[plan] || planConfigs['anual'];
    const finalAmount = selectedConfig.amount;

    const email = payer_email || formData?.payer?.email;
    const clientCpf = cpf || formData?.payer?.identification?.number;
    const clientFirstName = first_name || formData?.payer?.first_name || 'Produtor';
    const clientLastName = last_name || formData?.payer?.last_name || 'Bananal';

    if (!email) {
      return c.json({ error: 'O e-mail do pagador é obrigatório.' }, 400);
    }

    // ----------------------------------------------------
    // FLUXO DE PAGAMENTO COM PIX
    // ----------------------------------------------------
    if (payment_method_id === 'pix') {
      if (!clientCpf) {
        return c.json({ error: 'O CPF do pagador é obrigatório para pagamento via PIX.' }, 400);
      }

      const payload = {
        transaction_amount: finalAmount,
        description: selectedConfig.title,
        payment_method_id: 'pix',
        payer: {
          email: email,
          first_name: clientFirstName,
          last_name: clientLastName,
          identification: {
            type: 'CPF',
            number: clientCpf.replace(/\D/g, ''),
          },
        },
      };

      const response = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': `pix-${user_id}-${Date.now()}`,
        },
        body: JSON.stringify(payload),
      });

      const paymentData: any = await response.json();

      if (!response.ok) {
        console.error('Erro na resposta do PIX Mercado Pago:', paymentData);
        const errMsg =
          paymentData.error === 'internal_error' || !paymentData.message
            ? 'Erro temporário nos servidores de teste do Mercado Pago. Por favor, tente novamente.'
            : paymentData.message;
        return c.json({ error: errMsg }, response.status as any);
      }

      const { error: insertError } = await supabase.from('orders').insert({
        user_id: user_id,
        total_amount: finalAmount,
        status: 'pending',
        payment_method: 'PIX',
        tracking_code: paymentData.id.toString(),
      });

      if (insertError) {
        console.error('Erro ao inserir pedido pendente no Supabase:', insertError);
      }

      return c.json(
        {
          payment_method_id: 'pix',
          payment_id: paymentData.id,
          qr_code: paymentData.point_of_interaction?.transaction_data?.qr_code,
          qr_code_base64: paymentData.point_of_interaction?.transaction_data?.qr_code_base64,
          status: paymentData.status,
        },
        200
      );
    }

    // ----------------------------------------------------
    // FLUXO DE CARTÃO DE CRÉDITO (CHECKOUT PRO COM PREFERÊNCIA)
    // ----------------------------------------------------
    const originHeader =
      c.req.header('origin') || c.req.header('referer') || 'https://www.bananapro.com.br';
    const cleanOrigin = originHeader.endsWith('/') ? originHeader.slice(0, -1) : originHeader;

    const isHttps = cleanOrigin.startsWith('https://');
    const publicBaseUrl = isHttps ? cleanOrigin : 'https://www.bananapro.com.br';
    const backUrl = `${publicBaseUrl}/dashboard?payment_confirmed=true`;

    const preferencePayload = {
      items: [
        {
          title: selectedConfig.title,
          quantity: 1,
          unit_price: finalAmount,
          currency_id: 'BRL',
        },
      ],
      payer: {
        email: email,
      },
      payment_methods: {
        installments: selectedConfig.installments,
      },
      external_reference: user_id.toString(),
      back_urls: {
        success: backUrl,
        failure: `${publicBaseUrl}/checkout?plan=${plan}`,
        pending: backUrl,
      },
      auto_return: 'approved',
    };

    const prefRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(preferencePayload),
    });

    const prefData: any = await prefRes.json();

    if (!prefRes.ok || !prefData.id) {
      console.error('Erro ao criar preferência de pagamento no Mercado Pago:', prefData);
      const errMsg =
        prefData.error === 'internal_error' || !prefData.message
          ? 'Erro temporário nos servidores do Mercado Pago. Por favor, tente novamente.'
          : prefData.message;
      return c.json({ error: errMsg }, 400);
    }

    const { error: insertError } = await supabase.from('orders').insert({
      user_id: user_id,
      total_amount: finalAmount,
      status: 'pending',
      payment_method: 'Cartão de Crédito',
      tracking_code: prefData.id.toString(),
    });

    if (insertError) {
      console.error('Erro ao criar ordem pendente no Supabase:', insertError);
    }

    return c.json(
      {
        payment_method_id: 'credit_card',
        preference_id: prefData.id,
        init_point: prefData.init_point,
        status: 'pending',
      },
      200
    );
  } catch (error: any) {
    console.error('Erro inesperado no servidor de pagamentos:', error);
    return c.json({ error: error.message || 'Internal Server Error' }, 500);
  }
}
