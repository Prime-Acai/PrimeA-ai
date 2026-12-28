/**
 * ============================================================================
 * PRIME AÇAÍ — CLOUDFLARE WORKER PROXY PARA GEMINI INTERACTIONS API (OPCIONAL)
 * ============================================================================
 * Use este proxy gratuito (100.000 req/dia no Cloudflare Workers) para NUNCA
 * expor sua GEMINI_API_KEY no navegador ou no Firestore.
 *
 * COMO PUBLICAR EM 2 MINUTOS:
 * 1. Acesse https://dash.cloudflare.com -> Workers & Pages -> Create Worker
 * 2. Cole este arquivo inteiro e clique em Deploy
 * 3. Em Settings -> Variables and Secrets -> Add Secret:
 *      Nome:  GEMINI_API_KEY
 *      Valor: sua chave do Google AI Studio
 * 4. (Opcional) Adicione a variável ALLOWED_ORIGINS com o domínio do seu site
 *    separado por vírgula (ex: "https://seu-site.vercel.app,https://primeacai.com.br")
 * 5. No admin.html -> IA & Pix Auto -> Destranque o Cofre com a Senha Master:
 *    - Deixe o campo "Chave da API Google Gemini" VAZIO
 *    - Cole a URL do Worker em "URL de Proxy / Cloudflare Worker" e salve!
 * ============================================================================
 */

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1/interactions';
const ALLOWED_MODELS = new Set([
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-neon'
]);

// Anti-abuso por IP na borda (Cloudflare Worker)
const MAX_BODY_BYTES = 6 * 1024 * 1024; // 6 MB máx (comprovante + prompt)
const MAX_OUTPUT_TOKENS_CAP = 1200;
const ipHits = new Map();

function checkEdgeRateLimit(ip, maxPerMin = 10) {
  const now = Date.now();
  const cutoff = now - 60_000;
  const list = (ipHits.get(ip) || []).filter(ts => ts > cutoff);
  if (list.length >= maxPerMin) {
    const retryAfterSec = Math.max(1, Math.ceil((list[0] + 60_000 - now) / 1000));
    ipHits.set(ip, list);
    return { allowed: false, retryAfterSec };
  }
  list.push(now);
  ipHits.set(ip, list);
  if (ipHits.size > 2000) {
    for (const [k, v] of ipHits.entries()) {
      if (!v.some(ts => ts > cutoff)) ipHits.delete(k);
    }
  }
  return { allowed: true };
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    // Restrição por domínio autorizado (configure ALLOWED_ORIGINS nas env vars)
    if (env.ALLOWED_ORIGINS) {
      const allowed = env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
      if (origin && !allowed.includes(origin)) {
        return new Response(JSON.stringify({ error: { message: 'Origem não autorizada.' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: { message: 'Use POST.' } }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }

    if (!env.GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: { message: 'GEMINI_API_KEY não configurada no Worker.' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }

    // Rate limit por IP na borda (padrão 10 req/min — personalizável via env.RATE_LIMIT_PER_MIN)
    const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
    const maxPerMin = Math.max(1, parseInt(env.RATE_LIMIT_PER_MIN || '10', 10) || 10);
    const edgeRl = checkEdgeRateLimit(clientIp, maxPerMin);
    if (!edgeRl.allowed) {
      return new Response(JSON.stringify({
        error: { message: `Muitas requisições seguidas. Tente novamente em ${edgeRl.retryAfterSec}s.` }
      }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(edgeRl.retryAfterSec),
          ...corsHeaders(origin)
        }
      });
    }

    const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10);
    if (contentLength > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: { message: 'Payload excede o limite permitido.' } }), {
        status: 413,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }

    try {
      const payload = await request.json();

      // Bloqueia modelos fora da lista permitida e limita tokens de saída para controlar custos
      if (!payload.model || !ALLOWED_MODELS.has(payload.model)) {
        payload.model = 'gemini-helium';
      }
      payload.generation_config = payload.generation_config || {};
      if (!payload.generation_config.max_output_tokens || payload.generation_config.max_output_tokens > MAX_OUTPUT_TOKENS_CAP) {
        payload.generation_config.max_output_tokens = MAX_OUTPUT_TOKENS_CAP;
      }

      const upstream = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY
        },
        body: JSON.stringify(payload)
      });

      const body = await upstream.text();
      return new Response(body, {
        status: upstream.status,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders(origin)
        }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: { message: err.message || 'Erro interno no proxy.' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }
  }
};
