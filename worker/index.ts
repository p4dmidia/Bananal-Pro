import { Hono, type Context } from 'hono';
import type { Env } from './types';
import { handleCheckPaymentStatus } from './routes/check-payment-status';
import { handleCompanyTransactions } from './routes/company-transactions';
import { handleCreateManualSubscription } from './routes/create-manual-subscription';
import { handleProcessPayment } from './routes/process-payment';
import { handleUpdateProfilePhone } from './routes/update-profile-phone';
import { handleWebhook } from './routes/webhook';

const app = new Hono<{ Bindings: Env }>();

// Cabeçalhos de segurança globais para todas as respostas servidas pelo Worker
app.use('*', async (c, next) => {
  await next();
  c.res.headers.set('X-Frame-Options', 'DENY');
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
  c.res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
});

// Rewrites equivalentes ao vercel.json: /vsl e /vsl/ abrem o vsl.html
const serveVsl = async (c: Context<{ Bindings: Env }>) => {
  const url = new URL(c.req.url);
  url.pathname = '/vsl';
  let assetRes = await c.env.ASSETS.fetch(new Request(url.toString(), { method: c.req.method }));

  // Caso o asset server retorne redirect (ex: /vsl -> /vsl.html ou vice-versa), busca direto
  if (assetRes.status >= 300 && assetRes.status < 400) {
    const location = assetRes.headers.get('location');
    if (location) {
      const targetUrl = new URL(location, url);
      assetRes = await c.env.ASSETS.fetch(
        new Request(targetUrl.toString(), { method: c.req.method })
      );
    }
  }

  return new Response(assetRes.body, {
    status: assetRes.status,
    statusText: assetRes.statusText,
    headers: new Headers(assetRes.headers),
  });
};

app.all('/vsl', serveVsl);
app.all('/vsl/', serveVsl);

// Rotas da API (mesmos caminhos, métodos, formato de resposta e checagens de permissão)
app.all('/api/check-payment-status', handleCheckPaymentStatus);
app.all('/api/company-transactions', handleCompanyTransactions);
app.all('/api/create-manual-subscription', handleCreateManualSubscription);
app.all('/api/process-payment', handleProcessPayment);
app.all('/api/update-profile-phone', handleUpdateProfilePhone);
app.all('/api/webhook', handleWebhook);

// Fallback para assets estáticos
app.all('*', async (c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});

export default app;
