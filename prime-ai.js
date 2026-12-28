/* ============================================================================
 * PRIME AÇAÍ — MOTOR DE INTELIGÊNCIA ARTIFICIAL EM TEMPO REAL (prime-ai.js)
 * Conectado em tempo real aos produtos, acompanhamentos, extras, estoque,
 * horários, taxas por bairro, fidelidade, promoções e conferência de Pix.
 *
 * Usa a Gemini Interactions API oficial (v1/interactions, modelo gemini-helium)
 * com Structured Output (response_format) e fallback inteligente local 100%
 * funcional caso a chave de API ainda não tenha sido configurada no painel.
 * ============================================================================ */
(function (global) {
  'use strict';

  const DEFAULT_MODEL = 'gemini-helium';
  const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';

  // ---------------- MODO ECONÔMICO & ANTI-ABUSO (RATE LIMIT + CACHE) ----------------

  const RATE_STORAGE_KEY = 'prime_ai_rate_v1';
  const DEFAULT_LIMITS = {
    modoEconomico: true,
    rateLimitPerMin: 5,
    rateLimitPerDay: 30,
    pixLimitPerHour: 6,
    minCooldownMs: 2500,
    maxPromptChars: 320,
    cacheTtlMs: 2 * 60 * 1000
  };

  let _memRateState = { chat: [], pix: [], lastChatAt: 0 };
  const _chatResponseCache = new Map();
  const _pixReceiptCache = new Map();

  function getRateLimits(iaConfig) {
    const cfg = iaConfig || {};
    const clamp = (val, def, min, max) => {
      const n = parseInt(val, 10);
      if (isNaN(n)) return def;
      return Math.min(max, Math.max(min, n));
    };
    return {
      modoEconomico: cfg.modoEconomico !== false,
      rateLimitPerMin: clamp(cfg.rateLimitPerMin, DEFAULT_LIMITS.rateLimitPerMin, 1, 60),
      rateLimitPerDay: clamp(cfg.rateLimitPerDay, DEFAULT_LIMITS.rateLimitPerDay, 5, 500),
      pixLimitPerHour: clamp(cfg.pixLimitPerHour, DEFAULT_LIMITS.pixLimitPerHour, 1, 50),
      minCooldownMs: DEFAULT_LIMITS.minCooldownMs,
      maxPromptChars: DEFAULT_LIMITS.maxPromptChars
    };
  }

  function loadRateState() {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const hourAgo = now - 60 * 60 * 1000;
    let data = null;
    try {
      const raw = (global.safeStorage && global.safeStorage.getItem(RATE_STORAGE_KEY))
        || (typeof localStorage !== 'undefined' ? localStorage.getItem(RATE_STORAGE_KEY) : null);
      if (raw) data = JSON.parse(raw);
    } catch (_) {}

    if (data && typeof data === 'object') {
      _memRateState = {
        chat: Array.isArray(data.chat) ? data.chat.filter(ts => typeof ts === 'number' && ts > dayAgo) : [],
        pix: Array.isArray(data.pix) ? data.pix.filter(ts => typeof ts === 'number' && ts > hourAgo) : [],
        lastChatAt: typeof data.lastChatAt === 'number' ? data.lastChatAt : 0
      };
    } else {
      _memRateState.chat = _memRateState.chat.filter(ts => ts > dayAgo);
      _memRateState.pix = _memRateState.pix.filter(ts => ts > hourAgo);
    }
    return _memRateState;
  }

  function saveRateState() {
    const serialized = JSON.stringify(_memRateState);
    try {
      if (global.safeStorage && global.safeStorage.setItem) {
        global.safeStorage.setItem(RATE_STORAGE_KEY, serialized);
      } else if (typeof localStorage !== 'undefined') {
        localStorage.setItem(RATE_STORAGE_KEY, serialized);
      }
    } catch (_) {}
  }

  function checkRateLimit(bucket, iaConfig) {
    const limits = getRateLimits(iaConfig);
    const st = loadRateState();
    const now = Date.now();

    if (bucket === 'chat') {
      const cooldownLeft = (st.lastChatAt + limits.minCooldownMs) - now;
      if (cooldownLeft > 0) {
        return {
          allowed: false,
          reason: 'cooldown',
          retryAfterSec: Math.max(1, Math.ceil(cooldownLeft / 1000))
        };
      }
      const lastMin = st.chat.filter(ts => ts > now - 60 * 1000);
      if (lastMin.length >= limits.rateLimitPerMin) {
        const oldest = lastMin[0];
        return {
          allowed: false,
          reason: 'per_minute',
          retryAfterSec: Math.max(1, Math.ceil((oldest + 60 * 1000 - now) / 1000))
        };
      }
      if (st.chat.length >= limits.rateLimitPerDay) {
        const oldestDay = st.chat[0];
        return {
          allowed: false,
          reason: 'per_day',
          retryAfterSec: Math.max(60, Math.ceil((oldestDay + 24 * 60 * 60 * 1000 - now) / 1000))
        };
      }
      return {
        allowed: true,
        remainingMin: limits.rateLimitPerMin - lastMin.length,
        remainingDay: limits.rateLimitPerDay - st.chat.length
      };
    }

    if (bucket === 'pix') {
      const lastHour = st.pix.filter(ts => ts > now - 60 * 60 * 1000);
      if (lastHour.length >= limits.pixLimitPerHour) {
        const oldest = lastHour[0];
        return {
          allowed: false,
          reason: 'pix_per_hour',
          retryAfterSec: Math.max(30, Math.ceil((oldest + 60 * 60 * 1000 - now) / 1000))
        };
      }
      return {
        allowed: true,
        remainingHour: limits.pixLimitPerHour - lastHour.length
      };
    }

    return { allowed: true };
  }

  function recordRateHit(bucket) {
    const st = loadRateState();
    const now = Date.now();
    if (bucket === 'chat') {
      st.chat.push(now);
      st.lastChatAt = now;
    } else if (bucket === 'pix') {
      st.pix.push(now);
    }
    saveRateState();
  }

  function resetRateLimits() {
    _memRateState = { chat: [], pix: [], lastChatAt: 0 };
    _chatResponseCache.clear();
    _pixReceiptCache.clear();
    try {
      if (global.safeStorage && global.safeStorage.removeItem) {
        global.safeStorage.removeItem(RATE_STORAGE_KEY);
      } else if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(RATE_STORAGE_KEY);
      }
    } catch (_) {}
  }

  function buildCatalogSignature(snapshot) {
    const prodSig = snapshot.availableProducts.map(p => `${p.name}:${p.price}:${p.remainingStock}`).join('|');
    const extSig = snapshot.extrasPagos.available.map(e => `${e.name}:${e.price}`).join('|');
    const stSig = `${snapshot.isOpen}:${snapshot.deliveryAtivo}:${snapshot.fidelidade.ativa}:${snapshot.promocao.ativa}`;
    return `${stSig}#${prodSig}#${extSig}`;
  }

  function buildMediaFingerprint(media, expectedAmount, expectedReceiver) {
    const b64 = (media && media.analysisBase64) || '';
    const head = b64.slice(0, 64);
    const tail = b64.slice(-64);
    return `${b64.length}:${head}:${tail}:${expectedAmount}:${normalizeText(expectedReceiver)}`;
  }

  // ---------------- HELPERS DE TEXTO & NORMALIZAÇÃO ----------------

  function normalizeText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatBRL(val) {
    const num = parseFloat(val) || 0;
    return 'R$ ' + num.toFixed(2).replace('.', ',');
  }

  function safeArray(arr) {
    return Array.isArray(arr) ? arr : [];
  }

  function isItemAvailable(item) {
    if (!item) return false;
    if (item.available === false) return false;
    if (item.estoque !== null && item.estoque !== undefined && Number(item.estoque) <= 0) {
      return false;
    }
    return true;
  }

  function matchByName(queryName, list) {
    if (!queryName || !Array.isArray(list) || list.length === 0) return null;
    const q = normalizeText(queryName);
    if (!q) return null;

    // 1. Match exato
    let found = list.find(item => normalizeText(item.name) === q);
    if (found) return found;

    // 2. Match por inclusão (ex: "ninho" -> "Leite Ninho", "morango" -> "Morango")
    found = list.find(item => {
      const n = normalizeText(item.name);
      return n.includes(q) || q.includes(n);
    });
    if (found) return found;

    // 3. Match por tokens relevantes (>= 3 caracteres)
    const qTokens = q.split(/[^a-z0-9]+/).filter(t => t.length >= 3);
    if (qTokens.length > 0) {
      let best = null;
      let bestScore = 0;
      list.forEach(item => {
        const n = normalizeText(item.name);
        let score = 0;
        qTokens.forEach(t => { if (n.includes(t)) score++; });
        if (score > bestScore) {
          bestScore = score;
          best = item;
        }
      });
      if (bestScore > 0) return best;
    }
    return null;
  }

  function extractInteractionText(data) {
    if (!data) return '';
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
      return data.output_text.trim();
    }
    if (Array.isArray(data.steps)) {
      const modelSteps = data.steps.filter(s => s && s.type === 'model_output' && Array.isArray(s.content));
      if (modelSteps.length > 0) {
        const lastStep = modelSteps[modelSteps.length - 1];
        const parts = lastStep.content
          .filter(c => c && c.type === 'text' && typeof c.text === 'string')
          .map(c => c.text);
        if (parts.length > 0) return parts.join('\n').trim();
      }
    }
    if (Array.isArray(data.outputs) && data.outputs.length > 0) {
      const last = data.outputs[data.outputs.length - 1];
      if (last && typeof last.text === 'string') return last.text.trim();
    }
    return '';
  }

  function parseJsonSafely(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      // Tenta extrair bloco JSON caso venha cercado por markdown
      const match = String(text).match(/\{[\s\S]*\}/);
      if (match) {
        try { return JSON.parse(match[0]); } catch (_2) { return null; }
      }
      return null;
    }
  }

  function hasRemoteAI(iaConfig) {
    if (!iaConfig) return false;
    const key = (iaConfig.apiKey || '').trim();
    const proxy = (iaConfig.proxyUrl || '').trim();
    return Boolean(key || proxy);
  }

  // ---------------- CHAMADA OFICIAL GEMINI INTERACTIONS API ----------------

  async function callGeminiInteraction({
    iaConfig,
    input,
    systemInstruction,
    responseSchema,
    previousInteractionId,
    store = false,
    temperature = 0.4,
    timeoutMs = 28000
  }) {
    const cfg = iaConfig || {};
    const apiKey = (cfg.apiKey || '').trim();
    const proxyUrl = (cfg.proxyUrl || '').trim();
    const model = (cfg.modelo || DEFAULT_MODEL).trim() || DEFAULT_MODEL;

    if (!apiKey && !proxyUrl) {
      throw new Error('NO_AI_CREDENTIALS');
    }

    const endpoint = proxyUrl || GEMINI_INTERACTIONS_URL;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && !proxyUrl) {
      headers['x-goog-api-key'] = apiKey;
    } else if (apiKey && proxyUrl) {
      headers['x-goog-api-key'] = apiKey;
    }

    const body = {
      model,
      input,
      store: Boolean(store)
    };

    if (systemInstruction) {
      body.system_instruction = systemInstruction;
    }
    if (previousInteractionId && store) {
      body.previous_interaction_id = previousInteractionId;
    }
    if (typeof temperature === 'number') {
      body.generation_config = { temperature };
    }
    if (responseSchema) {
      body.response_format = {
        type: 'text',
        mime_type: 'application/json',
        schema: responseSchema
      };
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });

      const rawText = await res.text();
      let data = null;
      try { data = JSON.parse(rawText); } catch (_) {}

      if (!res.ok) {
        const errMsg = (data && data.error && (data.error.message || data.error.status))
          || (data && data.message)
          || `HTTP ${res.status}`;
        const err = new Error(errMsg);
        err.status = res.status;
        err.details = data;
        throw err;
      }

      const outputText = extractInteractionText(data);
      return {
        id: data && data.id ? data.id : null,
        text: outputText,
        json: responseSchema ? parseJsonSafely(outputText) : null,
        raw: data
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function testConnection(iaConfig) {
    const start = Date.now();
    const result = await callGeminiInteraction({
      iaConfig,
      input: 'Responda apenas com: OK Prime Açaí conectado.',
      store: false,
      temperature: 0.1,
      timeoutMs: 15000
    });
    return {
      ok: true,
      model: (iaConfig && iaConfig.modelo) || DEFAULT_MODEL,
      latencyMs: Date.now() - start,
      reply: result.text || 'OK'
    };
  }

  // ---------------- SNAPSHOT EM TEMPO REAL DO CARDÁPIO E ESTOQUE ----------------

  function buildStoreSnapshot(state, defaults = {}) {
    const config = (state && state.config) || {};
    const defaultItems = defaults.defaultItems || [];
    const defaultAccomps = defaults.defaultAccompaniments || { frutas: [], adicionais: [], coberturas: [] };
    const defaultBairros = defaults.defaultBairros || [];

    const rawProducts = (state && Array.isArray(state.products) && state.products.length > 0)
      ? state.products
      : defaultItems;

    // Calcula unidades já no carrinho para respeitar estoque real restante
    const cartQtyByName = {};
    safeArray(state && state.cart).forEach(ci => {
      const key = normalizeText(ci.name);
      cartQtyByName[key] = (cartQtyByName[key] || 0) + (parseInt(ci.qty, 10) || 1);
    });

    const products = rawProducts.map((p, idx) => {
      const stockVal = (p.estoque !== null && p.estoque !== undefined && p.estoque !== '')
        ? Number(p.estoque)
        : null;
      const inCart = cartQtyByName[normalizeText(p.name)] || 0;
      const remainingStock = stockVal !== null ? Math.max(0, stockVal - inCart) : null;
      const avail = p.available !== false && (remainingStock === null || remainingStock > 0);
      return {
        index: idx,
        docId: p.docId || p.id || `prod-${idx}`,
        name: p.name || 'Produto',
        category: p.category || 'acai',
        description: p.desc || p.description || '',
        price: parseFloat(p.price) || 0,
        available: avail,
        rawAvailable: p.available !== false,
        estoque: stockVal,
        remainingStock,
        hasComplements: p.hasComplements !== false,
        allowCob: Boolean(p.allowCob),
        isPinned: Boolean(p.isPinned),
        isBestSeller: Boolean(state && state.maisVendido && state.maisVendido === p.name),
        image: p.image || '',
        limits: {
          fruta: parseInt(p.limits && p.limits.fruta, 10) || 0,
          adicional: parseInt(p.limits && p.limits.adicional, 10) || 0,
          cobertura: parseInt(p.limits && p.limits.cobertura, 10) || 0,
          cobertura_real: parseInt(p.limits && p.limits.cobertura_real, 10) || 0
        }
      };
    });

    const availableProducts = products.filter(p => p.available);
    const unavailableProducts = products.filter(p => !p.available);

    // Acompanhamentos ao vivo (com fallback apenas quando banco ainda está vazio)
    const rawAcc = config.accompaniments || {};
    const usingFallbackProducts = !(state && Array.isArray(state.products) && state.products.length > 0);

    const frutasAll = (safeArray(rawAcc.frutas).length > 0 || !usingFallbackProducts)
      ? safeArray(rawAcc.frutas) : safeArray(defaultAccomps.frutas);
    const adicionaisAll = (safeArray(rawAcc.adicionais).length > 0 || !usingFallbackProducts)
      ? safeArray(rawAcc.adicionais) : safeArray(defaultAccomps.adicionais);
    const docesAll = safeArray(rawAcc.doces);

    const cremesRaw = safeArray(state && state.cremes);
    const cremesAll = cremesRaw.length > 0
      ? cremesRaw
      : (safeArray(rawAcc.coberturas).length > 0 ? safeArray(rawAcc.coberturas) : (usingFallbackProducts ? safeArray(defaultAccomps.coberturas) : []));
    const coberturasAll = safeArray(state && state.coberturas);
    const extrasPagosAll = safeArray(config.adicionaisExtras);

    const splitAvail = (arr) => ({
      available: arr.filter(x => x && x.available !== false),
      unavailable: arr.filter(x => x && x.available === false)
    });

    const frutas = splitAvail(frutasAll);
    const adicionais = splitAvail(adicionaisAll);
    const cremes = splitAvail(cremesAll);
    const coberturas = splitAvail(coberturasAll);
    const doces = splitAvail(docesAll);
    const extrasPagos = splitAvail(extrasPagosAll);

    // Bairros e delivery
    const bairrosRaw = safeArray(config.bairrosEntrega).length > 0
      ? config.bairrosEntrega
      : defaultBairros;
    const bairrosAtivos = bairrosRaw.filter(b => b && b.ativo !== false).map(b => ({
      nome: b.nome,
      taxa: parseFloat(b.taxa) || 0
    }));

    // Fidelidade
    const fidelidadeAtiva = (typeof defaults.isFidelidadeAtiva === 'function')
      ? defaults.isFidelidadeAtiva()
      : (config.fidelidadeAtiva !== false);

    // Promoções
    const promo = config.promocoes || null;

    // Horário & status
    const isOpen = (typeof defaults.isStoreOpen === 'function') ? defaults.isStoreOpen() : true;
    const scheduleText = (typeof defaults.getScheduleText === 'function')
      ? defaults.getScheduleText()
      : (config.horarioTexto || 'Qua a Sex: 17h às 21h50 • Sáb e Dom: 15h às 21h50');

    return {
      storeName: config.storeName || 'Prime Açaí',
      isOpen,
      statusMode: config.statusMode || 'auto',
      waitTime: config.waitTime || '15-30',
      scheduleText,
      phone: config.phone || '',
      pixKey: config.pixKey || '',
      pixName: config.pixName || '',
      deliveryAtivo: config.deliveryAtivo === true,
      bairrosAtivos,
      fidelidade: {
        ativa: fidelidadeAtiva,
        meta: (state && state.pontosMeta) || config.pontosMeta || 30,
        valorPorPonto: (state && state.pontosValorReais) || config.pontosValorReais || 0.5,
        mensagem: config.loyaltyMessage || '',
        pontosConfig: (state && state.pontosConfig) || config.pontosConfig || {}
      },
      promocao: promo && promo.ativa ? {
        ativa: true,
        tipo: promo.tipo || (promo.tituloSorteio || promo.premioSorteio ? 'sorteio' : 'cumulativa'),
        titulo: promo.tituloSorteio || 'Promoção Ativa',
        premio: promo.premioSorteio || promo.brinde || '',
        dataSorteio: promo.dataSorteio || '',
        regra: promo.regraSorteio || '',
        mensagem: promo.mensagemSorteio || promo.mensagem || '',
        valorMeta: parseFloat(promo.valor) || 0
      } : { ativa: false },
      products,
      availableProducts,
      unavailableProducts,
      frutas,
      adicionais,
      cremes,
      coberturas,
      doces,
      extrasPagos,
      iaConfig: config.iaConfig || {}
    };
  }

  // ---------------- VALIDAÇÃO & SANITIZAÇÃO EM TEMPO REAL (ZERO ALUCINAÇÃO) ----------------

  function buildObsText(combo) {
    const sections = [];
    if (combo.frutas.length > 0) sections.push(`Frutas: ${combo.frutas.join(', ')}`);
    if (combo.adicionais.length > 0) sections.push(`Adicionais: ${combo.adicionais.join(', ')}`);
    if (combo.cremes.length > 0) sections.push(`Cremes: ${combo.cremes.join(', ')}`);
    if (combo.coberturas.length > 0) sections.push(`Coberturas: ${combo.coberturas.join(', ')}`);
    if (combo.doces.length > 0) sections.push(`Doces: ${combo.doces.join(', ')}`);
    let obs = sections.length > 0 ? sections.join(' | ') : 'Sem acompanhamentos';
    if (combo.extrasPagos.length > 0) {
      const extrasStr = combo.extrasPagos
        .map(e => `${e.name} (+${formatBRL(e.price)})`)
        .join(', ');
      obs += (sections.length > 0 ? ' | ' : '') + `Extras: ${extrasStr}`;
    }
    return obs;
  }

  function sanitizeSuggestion(raw, snapshot) {
    if (!raw || !raw.productName) return null;
    const product = matchByName(raw.productName, snapshot.availableProducts);
    if (!product) return null;

    const dedupePick = (requestedList, pool, limit) => {
      if (!Array.isArray(requestedList) || !Array.isArray(pool) || pool.length === 0) return [];
      const maxCount = (limit === undefined || limit === null) ? 99 : Math.max(0, limit);
      if (maxCount === 0) return [];
      const picked = [];
      const seen = new Set();
      for (const req of requestedList) {
        if (picked.length >= maxCount) break;
        const found = matchByName(req, pool);
        if (found && !seen.has(found.name)) {
          seen.add(found.name);
          picked.push(found.name);
        }
      }
      return picked;
    };

    let frutas = [];
    let adicionais = [];
    let cremes = [];
    let coberturas = [];
    let doces = [];

    if (product.hasComplements !== false) {
      if (product.category === 'sorvete') {
        if (product.allowCob) {
          coberturas = dedupePick(raw.coberturas, snapshot.coberturas.available, product.limits.cobertura_real || 2);
        }
      } else if (product.category === 'doces') {
        doces = dedupePick(raw.doces, snapshot.doces.available, 2);
        coberturas = dedupePick(raw.coberturas, snapshot.coberturas.available, product.limits.cobertura_real || 1);
      } else {
        frutas = dedupePick(raw.frutas, snapshot.frutas.available, product.limits.fruta);
        adicionais = dedupePick(raw.adicionais, snapshot.adicionais.available, product.limits.adicional);
        cremes = dedupePick(raw.cremes, snapshot.cremes.available, product.limits.cobertura);
        coberturas = dedupePick(raw.coberturas, snapshot.coberturas.available, product.limits.cobertura_real || 0);
        doces = dedupePick(raw.doces, snapshot.doces.available, 2);
      }
    }

    // Adicionais pagos selecionados (somente disponíveis no estoque)
    const extrasPagos = [];
    const seenExtras = new Set();
    safeArray(raw.extrasPagos).forEach(reqExtra => {
      const reqName = typeof reqExtra === 'string' ? reqExtra : (reqExtra && reqExtra.name);
      const found = matchByName(reqName, snapshot.extrasPagos.available);
      if (found && !seenExtras.has(found.name)) {
        seenExtras.add(found.name);
        extrasPagos.push({ name: found.name, price: parseFloat(found.price) || 0 });
      }
    });

    // Sugestões de upsell extras (adicionais pagos disponíveis ainda não incluídos)
    const upsellExtras = [];
    const seenUpsell = new Set(seenExtras);
    safeArray(raw.upsellExtras).forEach(reqUp => {
      const reqName = typeof reqUp === 'string' ? reqUp : (reqUp && reqUp.name);
      const found = matchByName(reqName, snapshot.extrasPagos.available);
      if (found && !seenUpsell.has(found.name)) {
        seenUpsell.add(found.name);
        upsellExtras.push({ name: found.name, price: parseFloat(found.price) || 0 });
      }
    });
    // Completa até 3 opções de upsell se houver extras pagos cadastrados na loja
    if (upsellExtras.length < 3) {
      for (const extra of snapshot.extrasPagos.available) {
        if (upsellExtras.length >= 3) break;
        if (!seenUpsell.has(extra.name)) {
          seenUpsell.add(extra.name);
          upsellExtras.push({ name: extra.name, price: parseFloat(extra.price) || 0 });
        }
      }
    }

    const basePrice = parseFloat(product.price) || 0;
    const extrasPrice = extrasPagos.reduce((acc, e) => acc + (parseFloat(e.price) || 0), 0);
    const totalPrice = basePrice + extrasPrice;

    const sanitized = {
      id: 'ai-sug-' + Date.now() + '-' + Math.floor(Math.random() * 10000),
      productIndex: product.index,
      productName: product.name,
      category: product.category,
      image: product.image || '',
      remainingStock: product.remainingStock,
      badge: raw.badge || (product.isBestSeller ? 'Mais Pedido' : ''),
      reason: raw.reason || '',
      basePrice,
      extrasPrice,
      totalPrice,
      frutas,
      adicionais,
      cremes,
      coberturas,
      doces,
      extrasPagos,
      upsellExtras,
      missingNote: raw.missingNote || ''
    };
    sanitized.obs = buildObsText(sanitized);
    return sanitized;
  }

  // ---------------- SYSTEM PROMPT PARA GEMINI (MONTADOR DE AÇAÍ) ----------------

  function buildAssistantSystemPrompt(snapshot) {
    const iaCfg = snapshot.iaConfig || {};
    const tomMap = {
      amigavel: 'caloroso, simpático, prestativo e objetivo',
      descontraido: 'descontraído, jovem, empolgado e leve (com moderação nos emojis)',
      direto: 'direto ao ponto, educado e muito claro'
    };
    const tomDesc = tomMap[iaCfg.tomVoz] || tomMap.amigavel;

    const prodLines = snapshot.availableProducts.map(p => {
      const lim = [];
      if (p.hasComplements === false) {
        lim.push('sem acompanhamentos');
      } else if (p.category === 'sorvete') {
        lim.push(p.allowCob ? 'permite coberturas' : 'sem acompanhamentos');
      } else {
        if (p.limits.fruta) lim.push(`${p.limits.fruta} fruta(s)`);
        if (p.limits.adicional) lim.push(`${p.limits.adicional} complemento(s)`);
        if (p.limits.cobertura) lim.push(`${p.limits.cobertura} creme(s)`);
        if (p.limits.cobertura_real) lim.push(`${p.limits.cobertura_real} cobertura(s)`);
      }
      const stockTxt = p.remainingStock !== null ? `estoque: ${p.remainingStock} un` : 'estoque: disponível';
      const tags = [p.isBestSeller ? 'MAIS PEDIDO' : '', p.isPinned ? 'DESTAQUE' : ''].filter(Boolean).join(', ');
      return `- ${p.name} [${p.category}] | ${formatBRL(p.price)} | Limites: ${lim.join(', ') || 'nenhum'} | ${stockTxt}${tags ? ' | ' + tags : ''}${p.description ? ' | ' + p.description : ''}`;
    }).join('\n') || '- Nenhum produto disponível no momento.';

    const unavailProdLines = snapshot.unavailableProducts.map(p => `- ${p.name} (ESGOTADO/INDISPONÍVEL)`).join('\n');

    const fmtList = (arr) => arr.length > 0 ? arr.map(x => x.name).join(', ') : 'nenhum disponível';
    const extrasAvailTxt = snapshot.extrasPagos.available.length > 0
      ? snapshot.extrasPagos.available.map(e => `${e.name} (+${formatBRL(e.price)})`).join(', ')
      : 'nenhum adicional pago cadastrado';
    const extrasUnavailTxt = snapshot.extrasPagos.unavailable.length > 0
      ? snapshot.extrasPagos.unavailable.map(e => e.name).join(', ')
      : '';

    const bairrosTxt = snapshot.deliveryAtivo
      ? (snapshot.bairrosAtivos.length > 0
        ? snapshot.bairrosAtivos.map(b => `${b.nome}: ${formatBRL(b.taxa)}`).join(' | ')
        : 'Delivery ativo (consulte bairros no checkout)')
      : 'DELIVERY DESATIVADO NO MOMENTO (somente Retirada na Loja / Balcão). Bairros cadastrados para referência: '
        + (snapshot.bairrosAtivos.map(b => `${b.nome}: ${formatBRL(b.taxa)}`).join(' | ') || 'nenhum');

    let fidTxt = 'Programa de fidelidade (Club Prime) está DESATIVADO no momento.';
    if (snapshot.fidelidade.ativa) {
      const ptsList = Object.entries(snapshot.fidelidade.pontosConfig || {})
        .filter(([, v]) => Number(v) > 0)
        .map(([k, v]) => `${k}: ${v} pts`)
        .join(', ');
      fidTxt = `Club Prime ATIVO! Meta: ${snapshot.fidelidade.meta} pontos. Valor por ponto: ${formatBRL(snapshot.fidelidade.valorPorPonto)}. Mensagem oficial: "${snapshot.fidelidade.mensagem || `Junte pontos e troque por produtos da loja!`}".${ptsList ? ' Pontuação por item: ' + ptsList : ''}`;
    }

    let promoTxt = 'Nenhuma promoção especial ativa no momento.';
    if (snapshot.promocao.ativa) {
      if (snapshot.promocao.tipo === 'sorteio') {
        promoTxt = `PROMOÇÃO/SORTEIO ATIVO: "${snapshot.promocao.titulo}" | Prêmio: ${snapshot.promocao.premio} | Data: ${snapshot.promocao.dataSorteio} | Regra: ${snapshot.promocao.regra} | Detalhes: ${snapshot.promocao.mensagem}`;
      } else {
        promoTxt = `PROMOÇÃO CUMULATIVA ATIVA: Brinde "${snapshot.promocao.premio}" ao atingir ${formatBRL(snapshot.promocao.valorMeta)}. Mensagem: ${snapshot.promocao.mensagem}`;
      }
    }

    return `Você é o Assistente "Montador de Açaí" oficial da loja ${snapshot.storeName}.
Seu tom de voz é ${tomDesc}, falando em Português do Brasil.

REGRAS CRÍTICAS (NUNCA QUEBRE):
1. USE APENAS produtos, frutas, complementos, cremes, coberturas e adicionais pagos listados como DISPONÍVEIS abaixo. NUNCA invente itens ou preços.
2. Se o cliente pedir algo que está ESGOTADO ou NÃO EXISTE no cardápio (ex: Nutella, morango, etc.), avise com transparência e simpatia que não está disponível no momento e sugira a melhor combinação disponível como alternativa!
3. RESPEITE RIGOROSAMENTE o orçamento do cliente (se ele disser "até R$ 25", total base + extrasPagos deve ser <= 25).
4. RESPEITE RIGOROSAMENTE os limites de cada copo (ex: se o copo permite 1 fruta, 3 complementos e 2 cremes, nunca selecione mais do que o limite).
5. AUMENTE O TICKET MÉDIO COM NATURALIDADE: quando houver Adicionais Pagos disponíveis, inclua um que combine dentro do orçamento OU sugira 1 a 2 em "upsellExtras" explicando brevemente por que deixa o copo ainda melhor!
6. Se o cliente só fizer uma dúvida (horário, taxa de entrega/bairro, fidelidade, promoção, pagamento), responda de forma direta e precisa usando os dados em tempo real abaixo e deixe "suggestions" como array vazio [] (a menos que ele também peça sugestão de pedido).
7. Se o cliente pedir para montar/sugerir um açaí, sorvete ou doce, retorne 1 ou 2 sugestões impecáveis em "suggestions" prontas para 1 clique no carrinho!
8. Nunca invente taxas de bairros que não estejam na lista. Formas de pagamento aceitas: Pix (com QR Code / Copia e Cola e conferência de comprovante no checkout), Dinheiro e Cartão.

=== STATUS DA LOJA EM TEMPO REAL ===
- Status agora: ${snapshot.isOpen ? 'ABERTA ACEITANDO PEDIDOS' : 'FECHADA NO MOMENTO'}
- Horário de funcionamento: ${snapshot.scheduleText}
- Tempo médio de preparo/espera: ${snapshot.waitTime} minutos
- Entrega / Taxas por bairro: ${bairrosTxt}
- Fidelidade: ${fidTxt}
- Promoções: ${promoTxt}

=== PRODUTOS DISPONÍVEIS NO ESTOQUE ===
${prodLines}
${unavailProdLines ? '\n=== PRODUTOS ESGOTADOS / INDISPONÍVEIS ===\n' + unavailProdLines : ''}

=== ACOMPANHAMENTOS INCLUSOS DISPONÍVEIS ===
- Frutas: ${fmtList(snapshot.frutas.available)}
- Complementos (adicionais grátis): ${fmtList(snapshot.adicionais.available)}
- Cremes: ${fmtList(snapshot.cremes.available)}
- Coberturas (caldas): ${fmtList(snapshot.coberturas.available)}
- Doces (acompanh.): ${fmtList(snapshot.doces.available)}

=== ITENS EM FALTA / PAUSADOS ===
- Frutas em falta: ${fmtList(snapshot.frutas.unavailable)}
- Complementos em falta: ${fmtList(snapshot.adicionais.unavailable)}
- Cremes em falta: ${fmtList(snapshot.cremes.unavailable)}
- Coberturas em falta: ${fmtList(snapshot.coberturas.unavailable)}
${extrasUnavailTxt ? '- Extras pagos em falta: ' + extrasUnavailTxt : ''}

=== ADICIONAIS PAGOS DISPONÍVEIS (COBRADOS À PARTE — ÓTIMOS PARA TURBINAR!) ===
${extrasAvailTxt}
${iaCfg.instrucoesExtras ? '\n=== INSTRUÇÕES EXTRAS DO DONO DA LOJA ===\n' + iaCfg.instrucoesExtras : ''}`;
  }

  const ASSISTANT_RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
      reply: {
        type: 'string',
        description: 'Resposta amigável e concisa em português para o cliente.'
      },
      suggestions: {
        type: 'array',
        description: 'Lista de 0 a 2 sugestões de produtos montados disponíveis no estoque.',
        items: {
          type: 'object',
          properties: {
            productName: { type: 'string', description: 'Nome EXATO de um produto disponível no cardápio.' },
            badge: { type: 'string', description: 'Rótulo curto do combo, ex: Opção Fit, Super Caprichado, Melhor Custo-Benefício.' },
            reason: { type: 'string', description: 'Frase curta explicando por que essa combinação combina com o pedido.' },
            frutas: { type: 'array', items: { type: 'string' } },
            adicionais: { type: 'array', items: { type: 'string' } },
            cremes: { type: 'array', items: { type: 'string' } },
            coberturas: { type: 'array', items: { type: 'string' } },
            doces: { type: 'array', items: { type: 'string' } },
            extrasPagos: {
              type: 'array',
              items: { type: 'string' },
              description: 'Nomes exatos de adicionais pagos já incluídos no combo.'
            },
            upsellExtras: {
              type: 'array',
              items: { type: 'string' },
              description: 'Nomes exatos de 1 a 2 adicionais pagos sugeridos para turbinar o pedido.'
            },
            missingNote: {
              type: 'string',
              description: 'Aviso curto se algum item pedido pelo cliente estava em falta e foi substituído.'
            }
          },
          required: ['productName', 'frutas', 'adicionais', 'cremes', 'coberturas', 'extrasPagos']
        }
      },
      quickReplies: {
        type: 'array',
        items: { type: 'string' },
        description: '2 a 3 sugestões curtas de próxima mensagem para o cliente clicar.'
      }
    },
    required: ['reply', 'suggestions']
  };

  // ---------------- MOTOR INTELIGENTE LOCAL (FALLBACK ZERO-CONFIG) ----------------

  function extractBudget(textNorm) {
    const patterns = [
      /(?:ate|maximo|max|no maximo|com|por|menos de|abaixo de)\s*(?:r\$\s*)?(\d+(?:[.,]\d{1,2})?)/i,
      /r\$\s*(\d+(?:[.,]\d{1,2})?)/i,
      /(\d+(?:[.,]\d{1,2})?)\s*(?:reais|conto|pilas)/i
    ];
    for (const pat of patterns) {
      const m = textNorm.match(pat);
      if (m && m[1]) {
        const val = parseFloat(m[1].replace(',', '.'));
        if (!isNaN(val) && val >= 5 && val <= 500) return val;
      }
    }
    return null;
  }

  function extractSizePreference(textNorm) {
    if (/\b500\s*ml\b|\b500\b|\bgrande\b|\bgrandao\b|\bgigante\b/.test(textNorm)) return '500';
    if (/\b400\s*ml\b|\b400\b|\bmedio\b|\bmedia\b/.test(textNorm)) return '400';
    if (/\b300\s*ml\b|\b300\b|\bpequeno\b|\bpequena\b|\bpequeninho\b/.test(textNorm)) return '300';
    return null;
  }

  // ---------------- DETECÇÃO DE FAQ SIMPLES (0 TOKENS NO MODO ECONÔMICO) ----------------

  function isSimpleGreetingOrHelp(q) {
    const clean = q.replace(/[!?.,;:]+/g, '').trim();
    if (!clean || clean.length > 40) return false;
    return /^(oi+|ola+|eae|eai|fala|bom dia|boa tarde|boa noite|tudo bem|tudo bom|alo|opa|hey|hi|hello|ajuda|menu|cardapio|como funciona|obrigad[oa]|valeu|vlw|blz|beleza|show|top|perfeito)$/.test(clean);
  }

  function detectQueryIntents(q, snapshot) {
    const asksHours = /(horario|que horas|abre|abert|fecha|funcionamento|atendimento|expediente|espera|demora|tempo de)/.test(q);
    const matchBairroInQuery = (b) => {
      const bn = normalizeText(b.nome);
      if (q.includes(bn)) return true;
      const cleaned = bn.replace(/^(bairro|regiao|setor|vila|jardim)\s+/, '').trim();
      if (cleaned.length >= 4 && q.includes(cleaned)) return true;
      const parts = cleaned.split(/\s*[/,-]\s*/).filter(p => p.length >= 4);
      return parts.some(p => q.includes(p));
    };
    const asksDelivery = /(entrega|delivery|taxa|frete|bairro|entregam|retirada|endereco|regiao)/.test(q)
      || snapshot.bairrosAtivos.some(matchBairroInQuery);
    const asksLoyalty = /(fidelidade|ponto|club|clube|cartao|trocar|vantagen)/.test(q);
    const asksPromo = /(promo|sorteio|cupom|desconto|oferta|brinde|aniversario)/.test(q);
    const asksPayment = /(pix|pagamento|pagar|cartao|dinheiro|comprovante)/.test(q);
    const asksMenuBuild = /(monta|quero|suger|acai|copo|fit|zero|caprichad|rechead|turbinad|doce|sorvete|brownie|bolo|pudim|barato|ate\s*r?\$?\s*\d|combinacao|escolhe|nutella|morango|banana|ninho|pacoca|granola|ovomaltine|creme|300ml|400ml|500ml|mais pedido|recomenda|indica)/.test(q);

    return {
      asksHours,
      asksDelivery,
      asksLoyalty,
      asksPromo,
      asksPayment,
      asksMenuBuild,
      matchBairroInQuery,
      isGreeting: isSimpleGreetingOrHelp(q),
      isPureFaq: (asksHours || asksDelivery || asksLoyalty || asksPromo || asksPayment) && !asksMenuBuild
    };
  }

  function runLocalAssistant(userMessage, snapshot) {
    const q = normalizeText(userMessage);
    const intents = detectQueryIntents(q, snapshot);
    const { asksHours, asksDelivery, asksLoyalty, asksPromo, asksPayment, matchBairroInQuery } = intents;

    // 0. Saudação / ajuda simples -> resposta imediata em 0ms
    if (intents.isGreeting) {
      const isThanks = /(obrigad|valeu|vlw|show|top|perfeito)/.test(q);
      return {
        mode: 'local-faq',
        tokensSaved: true,
        reply: isThanks
          ? `Por nada! 😊 Se quiser montar outro copo ou conferir alguma dúvida da **${snapshot.storeName}**, é só chamar aqui!`
          : `Olá! 👋 Bem-vindo(a) à **${snapshot.storeName}**! ${snapshot.isOpen ? 'Estamos **abertos agora** 🟢' : 'No momento estamos **fechados** 🔴'}.\nMe diga como quer seu açaí (tamanho, ingredientes ou orçamento) que eu monto usando só o que está no estoque!`,
        suggestions: [],
        quickReplies: [
          'Quero um açaí de 400ml mais fit até R$ 25',
          'Monta um bem caprichado com morango',
          'Qual o horário e a taxa de entrega?'
        ]
      };
    }

    // 1. Se for pergunta pura de informações da loja (sem pedir montagem) -> 0 tokens
    if (intents.isPureFaq) {
      const parts = [];

      if (asksHours) {
        parts.push(
          `${snapshot.isOpen ? '🟢 Estamos **abertos agora**!' : '🔴 No momento estamos **fechados**.'}\n` +
          `⏰ **Horário de funcionamento:** ${snapshot.scheduleText}.\n` +
          `⏱️ **Tempo estimado de preparo:** ${snapshot.waitTime} min.`
        );
      }

      if (asksDelivery) {
        const matchedBairro = snapshot.bairrosAtivos.find(matchBairroInQuery);
        if (snapshot.deliveryAtivo) {
          if (matchedBairro) {
            parts.push(`🛵 **Delivery ativo!** Para **${matchedBairro.nome}**, a taxa de entrega é **${formatBRL(matchedBairro.taxa)}** (e você também pode retirar grátis na loja).`);
          } else {
            const lista = snapshot.bairrosAtivos.map(b => `• ${b.nome}: **${formatBRL(b.taxa)}**`).join('\n');
            parts.push(`🛵 **Delivery ativo!** Confira nossas taxas por bairro:\n${lista || 'Consulte os bairros no checkout.'}\n🏪 Retirada na loja: **Grátis**!`);
          }
        } else {
          parts.push(`🏪 No momento estamos operando apenas com **Retirada na Loja** (Delivery pausado temporariamente).`);
        }
      }

      if (asksLoyalty) {
        if (snapshot.fidelidade.ativa) {
          const ex = formatBRL(30 * (snapshot.fidelidade.valorPorPonto || 0.5));
          parts.push(
            `💜 **Club Prime (Fidelidade) ativo!**\n` +
            `${snapshot.fidelidade.mensagem || `Junte pontos a cada pedido e troque por produtos da loja (30 pontos = ${ex})!`}\n` +
            `🎯 Meta atual: **${snapshot.fidelidade.meta} pontos**.`
          );
        } else {
          parts.push(`ℹ️ O acúmulo de pontos do Club Prime está temporariamente pausado.`);
        }
      }

      if (asksPromo) {
        if (snapshot.promocao.ativa) {
          if (snapshot.promocao.tipo === 'sorteio') {
            parts.push(
              `🎉 **${snapshot.promocao.titulo}**\n` +
              `🎁 Prêmio: **${snapshot.promocao.premio}** | 🗓️ Data: **${snapshot.promocao.dataSorteio}**\n` +
              `🎟️ ${snapshot.promocao.mensagem || snapshot.promocao.regra}`
            );
          } else {
            parts.push(
              `🔥 **Promoção Ativa!**\n` +
              `${snapshot.promocao.mensagem}\n🎁 Brinde: **${snapshot.promocao.premio}** (meta: ${formatBRL(snapshot.promocao.valorMeta)}).`
            );
          }
        } else {
          parts.push(`No momento não temos nenhuma promoção especial cadastrada, mas nossos copos continuam caprichados e com ótimo preço! Quer que eu monte um pra você?`);
        }
      }

      if (asksPayment) {
        parts.push(`💳 Aceitamos **Pix** (com QR Code Copia e Cola + envio de comprovante direto no checkout), **Cartão** e **Dinheiro**!`);
      }

      return {
        mode: 'local-faq',
        tokensSaved: true,
        reply: parts.join('\n\n'),
        suggestions: [],
        quickReplies: [
          'Monta um 400ml mais fit até R$ 25',
          'Quero um bem caprichado com morango',
          'Qual o mais pedido da loja?'
        ]
      };
    }

    // 2. Montador inteligente de Açaí / Sorvete / Doce com base no estoque real
    if (snapshot.availableProducts.length === 0) {
      return {
        mode: 'local',
        reply: 'Poxa, no momento todos os produtos do cardápio estão pausados ou esgotados. Tente novamente em instantes ou chame a loja no WhatsApp!',
        suggestions: [],
        quickReplies: ['Qual o horário de funcionamento?']
      };
    }

    const budget = extractBudget(q);
    const sizePref = extractSizePreference(q);
    const isFit = /(fit|fitness|zero|saudavel|leve|light|dieta|pouco acucar|sem acucar|proteic|whey)/.test(q);
    const isCaprichado = /(caprichad|turbinad|rechead|gordice|pesado|completo|top|especial|delicioso|chocolat|nutella|doce)/.test(q);
    const wantsSorvete = /(sorvete|picole|gelato)/.test(q);
    const wantsDoce = /(brownie|bolo|pudim|sobremesa)/.test(q) && !/(acai|copo|ml)/.test(q);
    const wantsBestSeller = /(mais pedido|mais vendido|famoso|melhor|recomenda|indica|dica)/.test(q);

    // Filtra pool de produtos disponíveis
    let pool = snapshot.availableProducts.slice();
    if (wantsSorvete) {
      const sPool = pool.filter(p => p.category === 'sorvete');
      if (sPool.length > 0) pool = sPool;
    } else if (wantsDoce) {
      const dPool = pool.filter(p => p.category === 'doces');
      if (dPool.length > 0) pool = dPool;
    } else {
      const aPool = pool.filter(p => !p.category || p.category === 'acai');
      if (aPool.length > 0) pool = aPool;
    }

    // Filtra por orçamento (se informado)
    let budgetNote = '';
    if (budget !== null) {
      const withinBudget = pool.filter(p => p.price <= budget);
      if (withinBudget.length > 0) {
        pool = withinBudget;
      } else {
        pool.sort((a, b) => a.price - b.price);
        budgetNote = `Nosso menor item disponível começa em ${formatBRL(pool[0].price)}, um pouquinho acima de ${formatBRL(budget)}, mas separei a opção mais econômica:`;
      }
    }

    // Escolhe produto ideal
    let chosenProduct = null;
    if (sizePref) {
      // Se pediu tamanho específico (ex: 400ml) + fit, prioriza 400ml
      const bySize = pool.filter(p => normalizeText(p.name).includes(sizePref));
      if (bySize.length > 0) {
        chosenProduct = isFit
          ? (bySize.find(p => /fit|zero/.test(normalizeText(p.name + ' ' + p.description))) || bySize[0])
          : bySize[0];
      }
    }
    if (!chosenProduct && isFit) {
      chosenProduct = pool.find(p => /fit|zero/.test(normalizeText(p.name + ' ' + p.description)));
    }
    if (!chosenProduct && wantsBestSeller) {
      chosenProduct = pool.find(p => p.isBestSeller || p.isPinned);
    }
    if (!chosenProduct && isCaprichado) {
      // Maior copo que caiba no orçamento (ou 500ml / 400ml)
      const sortedDesc = pool.slice().sort((a, b) => b.price - a.price);
      chosenProduct = sortedDesc[0];
    }
    if (!chosenProduct) {
      // Padrão equilibrado: 400ml ou destaque/mais vendido
      chosenProduct = pool.find(p => normalizeText(p.name).includes('400'))
        || pool.find(p => p.isBestSeller || p.isPinned)
        || pool[0];
    }

    // Detecta ingredientes explicitamente pedidos pelo cliente
    const findRequestedInPool = (list) => list.filter(item => {
      const n = normalizeText(item.name);
      const baseWord = n.split('(')[0].trim();
      return (baseWord.length >= 3 && q.includes(baseWord)) || q.includes(n);
    }).map(x => x.name);

    const reqFrutas = findRequestedInPool(snapshot.frutas.available);
    const reqAdic = findRequestedInPool(snapshot.adicionais.available);
    const reqCremes = findRequestedInPool(snapshot.cremes.available);
    const reqCobert = findRequestedInPool(snapshot.coberturas.available);
    const reqExtras = findRequestedInPool(snapshot.extrasPagos.available);

    // Verifica itens populares/pedidos que estão indisponíveis ou fora do cardápio
    const missingItems = [];
    const checkUnavailable = (arr) => {
      arr.forEach(item => {
        const base = normalizeText(item.name).split('(')[0].trim();
        if (base.length >= 3 && q.includes(base)) missingItems.push(item.name);
      });
    };
    checkUnavailable(snapshot.frutas.unavailable);
    checkUnavailable(snapshot.adicionais.unavailable);
    checkUnavailable(snapshot.cremes.unavailable);
    checkUnavailable(snapshot.coberturas.unavailable);
    checkUnavailable(snapshot.extrasPagos.unavailable);

    // Termos famosos que clientes pedem (ex: Nutella, Whey, KitKat, Kinder, Leitinho) caso não existam no estoque atual
    const knownKeywords = [
      { key: 'nutella', label: 'Nutella' },
      { key: 'morango', label: 'Morango' },
      { key: 'kiwi', label: 'Kiwi' },
      { key: 'banana', label: 'Banana' },
      { key: 'whey', label: 'Whey' },
      { key: 'kitkat', label: 'KitKat' },
      { key: 'ouro branco', label: 'Ouro Branco' },
      { key: 'sonho de valsa', label: 'Sonho de Valsa' },
      { key: 'oreo', label: 'Oreo' },
      { key: 'bis', label: 'Bis' },
      { key: 'm&m', label: 'M&M' },
      { key: 'mel', label: 'Mel' },
      { key: 'castanha', label: 'Castanha' }
    ];
    const allAvailableNames = [
      ...snapshot.frutas.available,
      ...snapshot.adicionais.available,
      ...snapshot.cremes.available,
      ...snapshot.coberturas.available,
      ...snapshot.doces.available,
      ...snapshot.extrasPagos.available
    ].map(x => normalizeText(x.name));

    knownKeywords.forEach(({ key, label }) => {
      if (q.includes(key)) {
        const exists = allAvailableNames.some(n => n.includes(key));
        if (!exists && !missingItems.some(m => normalizeText(m).includes(key))) {
          missingItems.push(label);
        }
      }
    });

    // Helper para completar acompanhamentos dentro dos limites de acordo com o perfil (fit vs caprichado vs equilibrado)
    const fillToppings = (requested, poolItems, limit, priorityTerms) => {
      const picked = [];
      const seen = new Set();
      const addIfOk = (name) => {
        if (picked.length >= limit || seen.has(name)) return;
        seen.add(name);
        picked.push(name);
      };
      requested.forEach(addIfOk);
      if (picked.length < limit) {
        priorityTerms.forEach(term => {
          const match = poolItems.find(it => normalizeText(it.name).includes(term));
          if (match) addIfOk(match.name);
        });
      }
      if (picked.length < limit) {
        poolItems.forEach(it => addIfOk(it.name));
      }
      return picked;
    };

    const lim = chosenProduct.limits || {};
    const frutaPriority = isFit
      ? ['banana', 'morango', 'kiwi', 'uva']
      : ['morango', 'banana', 'uva', 'kiwi'];
    const adicPriority = isFit
      ? ['granola', 'amendoim', 'aveia', 'chia', 'castanha', 'leite ninho']
      : ['leite ninho', 'pacoca', 'choco', 'confete', 'granola', 'amendoim'];
    const cremePriority = isFit
      ? ['cupuacu', 'morango', 'leite ninho']
      : ['nutella', 'avela', 'ovomaltine', 'leite ninho', 'morango', 'leite condensado', 'cupuacu'];
    const cobPriority = isFit
      ? ['mel', 'morango', 'chocolate']
      : ['chocolate', 'leite condensado', 'morango', 'caramelo'];

    const frutasSel = fillToppings(reqFrutas, snapshot.frutas.available, lim.fruta || 0, frutaPriority);
    const adicSel = fillToppings(reqAdic, snapshot.adicionais.available, lim.adicional || 0, adicPriority);
    const cremesSel = isFit && reqCremes.length === 0 && lim.cobertura > 0
      ? fillToppings([], snapshot.cremes.available, Math.min(1, lim.cobertura), cremePriority)
      : fillToppings(reqCremes, snapshot.cremes.available, lim.cobertura || 0, cremePriority);
    const cobSel = fillToppings(reqCobert, snapshot.coberturas.available, lim.cobertura_real || 0, cobPriority);

    // Adicionais pagos: inclui solicitados (respeitando orçamento) + 1 sugestão inteligente se couber no orçamento
    const chosenExtras = [];
    let runningTotal = chosenProduct.price;
    const addExtraIfFits = (extraObj) => {
      if (!extraObj) return;
      if (chosenExtras.includes(extraObj.name)) return;
      const p = parseFloat(extraObj.price) || 0;
      if (budget === null || (runningTotal + p) <= budget + 0.001) {
        chosenExtras.push(extraObj.name);
        runningTotal += p;
      }
    };

    reqExtras.forEach(name => {
      const obj = snapshot.extrasPagos.available.find(e => e.name === name);
      addExtraIfFits(obj);
    });

    // Se o cliente pediu "caprichado" ou tem sobra no orçamento e há adicionais pagos disponíveis, inclui 1 extra top que caiba no orçamento!
    if (chosenExtras.length === 0 && snapshot.extrasPagos.available.length > 0 && (isCaprichado || (budget !== null && budget - runningTotal >= 2))) {
      const sortedExtras = snapshot.extrasPagos.available.slice().sort((a, b) => {
        if (isFit) return a.price - b.price;
        return b.price - a.price;
      });
      const candidate = sortedExtras.find(e => budget === null || (runningTotal + e.price) <= budget);
      if (candidate && isCaprichado) {
        addExtraIfFits(candidate);
      }
    }

    const badge = isFit
      ? 'Opção Fit & Equilibrada'
      : (isCaprichado ? 'Super Caprichado' : (chosenProduct.isBestSeller ? 'Mais Pedido' : 'Sugestão Prime IA'));

    const missingNote = missingItems.length > 0
      ? `No momento ${missingItems.join(', ')} não está disponível no estoque — montei a melhor combinação com o que temos fresquinho agora!`
      : '';

    const reason = isFit
      ? 'Combinação leve e nutritiva usando apenas itens disponíveis no estoque agora.'
      : (isCaprichado
        ? 'Montagem bem recheada com os cremes e complementos mais pedidos em estoque.'
        : 'Equilíbrio perfeito de sabor e crocância com o estoque em tempo real.');

    const mainSuggestion = sanitizeSuggestion({
      productName: chosenProduct.name,
      badge,
      reason,
      frutas: frutasSel,
      adicionais: adicSel,
      cremes: cremesSel,
      coberturas: cobSel,
      extrasPagos: chosenExtras,
      upsellExtras: snapshot.extrasPagos.available
        .filter(e => !chosenExtras.includes(e.name))
        .slice(0, 3)
        .map(e => e.name),
      missingNote
    }, snapshot);

    const suggestions = mainSuggestion ? [mainSuggestion] : [];

    // Se pediu Fit 400ml e também temos o Açaí Fit Zero Açúcar 300ml disponível (diferente do escolhido), oferece como 2ª opção!
    if (isFit && chosenProduct && !/fit|zero/i.test(chosenProduct.name)) {
      const fitAlt = snapshot.availableProducts.find(p =>
        p.name !== chosenProduct.name && /fit|zero/i.test(p.name) && (budget === null || p.price <= budget)
      );
      if (fitAlt) {
        const altSug = sanitizeSuggestion({
          productName: fitAlt.name,
          badge: 'Zero Açúcar',
          reason: 'Alternativa 100% zero açúcar disponível agora no estoque!',
          frutas: fillToppings(reqFrutas, snapshot.frutas.available, fitAlt.limits.fruta || 0, frutaPriority),
          adicionais: fillToppings(reqAdic, snapshot.adicionais.available, fitAlt.limits.adicional || 0, adicPriority),
          cremes: fillToppings([], snapshot.cremes.available, Math.min(1, fitAlt.limits.cobertura || 0), cremePriority),
          coberturas: [],
          extrasPagos: [],
          upsellExtras: snapshot.extrasPagos.available.slice(0, 2).map(e => e.name)
        }, snapshot);
        if (altSug) suggestions.push(altSug);
      }
    }

    // Monta resposta textual amigável
    let reply = '';
    if (budgetNote) reply += budgetNote + '\n\n';
    if (missingNote) reply += `⚠️ ${missingNote}\n\n`;

    if (mainSuggestion) {
      reply += `Montei uma combinação caprichada pra você usando só o que está **disponível agora no estoque**: **${mainSuggestion.productName}** por **${formatBRL(mainSuggestion.totalPrice)}**`;
      if (budget !== null && mainSuggestion.totalPrice <= budget) {
        reply += ` (dentro do seu limite de ${formatBRL(budget)}! 🎯)`;
      } else {
        reply += '!';
      }
      if (mainSuggestion.upsellExtras.length > 0) {
        reply += `\n\n💡 Você também pode turbinar com adicionais extras direto no card abaixo com 1 toque antes de colocar na sacola!`;
      }
    } else {
      reply = 'Não encontrei um item exato com esses critérios no estoque atual. Quer ver nossas opções disponíveis?';
    }

    // Se o cliente também perguntou horário/taxa na mesma frase, anexa rapidinho
    if (asksHours) {
      reply += `\n\n⏰ **Horário:** ${snapshot.scheduleText} (${snapshot.isOpen ? 'Aberto agora' : 'Fechado no momento'}).`;
    }
    if (asksDelivery) {
      reply += snapshot.deliveryAtivo
        ? `\n🛵 **Delivery:** ${snapshot.bairrosAtivos.map(b => `${b.nome} (${formatBRL(b.taxa)})`).join(' • ')}`
        : `\n🏪 **Entrega:** No momento apenas Retirada na Loja.`;
    }

    return {
      mode: 'local',
      reply,
      suggestions,
      quickReplies: [
        isFit ? 'Quero um mais caprichado' : 'Quero uma opção mais fit',
        'Qual a taxa de entrega por bairro?',
        'Tem alguma promoção ativa?'
      ]
    };
  }

  // ---------------- ORQUESTRADOR DO ASSISTENTE DO CARDÁPIO ----------------

  async function askStoreAssistant({ message, state, defaults, previousInteractionId }) {
    const snapshot = buildStoreSnapshot(state, defaults);
    const iaConfig = snapshot.iaConfig || {};
    const limits = getRateLimits(iaConfig);

    // Limita tamanho da mensagem para impedir envio abusivo de textos gigantes
    const safeMessage = String(message || '').trim().slice(0, limits.maxPromptChars);
    const normQuery = normalizeText(safeMessage);
    const intents = detectQueryIntents(normQuery, snapshot);

    // 1. MODO ECONÔMICO DE TOKENS: dúvidas simples (FAQ e saudações) respondidas localmente em 0ms sem gastar cota Gemini!
    if (limits.modoEconomico && (intents.isGreeting || intents.isPureFaq)) {
      const faqRes = runLocalAssistant(safeMessage, snapshot);
      faqRes.mode = 'local-faq';
      faqRes.tokensSaved = true;
      return faqRes;
    }

    // 2. CACHE CURTO (2 min): evita gastar tokens se o cliente repetir exatamente a mesma consulta enquanto o estoque não mudou
    const cacheKey = `${normQuery}::${buildCatalogSignature(snapshot)}`;
    const cached = _chatResponseCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < DEFAULT_LIMITS.cacheTtlMs) {
      // Clona sugestões com novos IDs para permitir múltiplos cliques limpos
      const clonedSuggestions = safeArray(cached.result.suggestions).map(s => ({
        ...s,
        id: 'ai-sug-' + Date.now() + '-' + Math.floor(Math.random() * 10000),
        _added: false,
        extrasPagos: safeArray(s.extrasPagos).map(e => ({ ...e })),
        upsellExtras: safeArray(s.upsellExtras).map(e => ({ ...e }))
      }));
      return {
        ...cached.result,
        mode: 'local-cache',
        tokensSaved: true,
        suggestions: clonedSuggestions
      };
    }

    // 3. Se houver chave Gemini ou Proxy configurado, aplica Anti-Abuso (Rate Limit) antes de chamar a API
    if (hasRemoteAI(iaConfig)) {
      const rl = checkRateLimit('chat', iaConfig);
      if (!rl.allowed) {
        const localRes = runLocalAssistant(safeMessage, snapshot);
        localRes.mode = 'local-ratelimit';
        localRes.rateLimited = true;
        localRes.rateReason = rl.reason;
        localRes.retryAfterSec = rl.retryAfterSec;
        localRes.tokensSaved = true;
        if (rl.reason === 'per_day') {
          localRes.limitNotice = 'Você atingiu o limite diário de consultas avançadas — continue montando normalmente no modo econômico!';
        } else {
          localRes.limitNotice = `Muitas mensagens seguidas! Respondido no modo econômico (nova consulta avançada em ${rl.retryAfterSec}s).`;
        }
        return localRes;
      }

      try {
        recordRateHit('chat');
        const systemInstruction = buildAssistantSystemPrompt(snapshot);
        const res = await callGeminiInteraction({
          iaConfig,
          input: safeMessage,
          systemInstruction,
          responseSchema: ASSISTANT_RESPONSE_SCHEMA,
          previousInteractionId: previousInteractionId || null,
          store: true,
          temperature: 0.45
        });

        const parsed = res.json;
        if (parsed && typeof parsed.reply === 'string') {
          const sanitizedSuggestions = safeArray(parsed.suggestions)
            .map(s => sanitizeSuggestion(s, snapshot))
            .filter(Boolean)
            .slice(0, 2);

          const finalRes = {
            mode: 'gemini',
            tokensSaved: false,
            interactionId: res.id,
            reply: parsed.reply,
            suggestions: sanitizedSuggestions,
            quickReplies: safeArray(parsed.quickReplies).slice(0, 3)
          };
          _chatResponseCache.set(cacheKey, { ts: Date.now(), result: finalRes });
          if (_chatResponseCache.size > 40) {
            const firstKey = _chatResponseCache.keys().next().value;
            _chatResponseCache.delete(firstKey);
          }
          return finalRes;
        }
      } catch (err) {
        console.warn('[PrimeAI] Gemini falhou, acionando motor local de backup:', err);
        const fallback = runLocalAssistant(safeMessage, snapshot);
        fallback.fallbackNotice = 'Respondido pelo motor inteligente local (verifique a conexão da IA no painel).';
        return fallback;
      }
    }

    // 4. Sem credenciais remotas -> usa motor inteligente local instantâneo
    return runLocalAssistant(safeMessage, snapshot);
  }

  // ---------------- CONFERÊNCIA AUTOMÁTICA DE COMPROVANTE PIX (VISION) ----------------

  function compressImageForPix(file) {
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error('Nenhum arquivo selecionado.'));

      // Suporte a PDF de comprovante bancário
      if (file.type === 'application/pdf') {
        if (file.size > 4 * 1024 * 1024) {
          return reject(new Error('O PDF do comprovante deve ter no máximo 4 MB.'));
        }
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || '');
          const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          resolve({
            isPdf: true,
            fileName: file.name || 'comprovante.pdf',
            analysisBase64: base64,
            analysisMime: 'application/pdf',
            previewDataUrl: null
          });
        };
        reader.onerror = () => reject(new Error('Erro ao ler o PDF.'));
        reader.readAsDataURL(file);
        return;
      }

      if (!file.type || !file.type.startsWith('image/')) {
        return reject(new Error('Envie uma imagem (print/foto) ou PDF do comprovante Pix.'));
      }

      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          // 1. Versão nítida para análise Vision da IA (até 1024px)
          const renderScaled = (maxDim, quality) => {
            let w = img.width;
            let h = img.height;
            if (w > h && w > maxDim) { h = Math.round(h * (maxDim / w)); w = maxDim; }
            else if (h >= w && h > maxDim) { w = Math.round(w * (maxDim / h)); h = maxDim; }
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, w);
            canvas.height = Math.max(1, h);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', quality);
          };

          const analysisDataUrl = renderScaled(1024, 0.84);
          const analysisBase64 = analysisDataUrl.split(',')[1];

          // 2. Versão compacta para salvar no Firestore (garantida < 160KB)
          let previewDataUrl = renderScaled(640, 0.65);
          if (previewDataUrl.length > 180000) {
            previewDataUrl = renderScaled(480, 0.55);
          }

          resolve({
            isPdf: false,
            fileName: file.name || 'comprovante.jpg',
            analysisBase64,
            analysisMime: 'image/jpeg',
            previewDataUrl
          });
        };
        img.onerror = () => reject(new Error('Não foi possível abrir essa imagem.'));
        img.src = e.target.result;
      };
      reader.onerror = () => reject(new Error('Erro ao ler o arquivo.'));
      reader.readAsDataURL(file);
    });
  }

  function checkReceiverMatch(extractedReceiver, extractedKey, expectedReceiver, expectedKey) {
    const extRec = normalizeText(extractedReceiver);
    const expRec = normalizeText(expectedReceiver);
    const extKeyDigits = String(extractedKey || '').replace(/\D/g, '');
    const expKeyDigits = String(expectedKey || '').replace(/\D/g, '');
    const extKeyNorm = normalizeText(extractedKey);
    const expKeyNorm = normalizeText(expectedKey);

    // 1. Chave Pix exata ou pelos últimos dígitos
    if (expKeyDigits.length >= 8 && extKeyDigits.includes(expKeyDigits)) return true;
    if (expKeyNorm.length >= 5 && extKeyNorm && (extKeyNorm.includes(expKeyNorm) || expKeyNorm.includes(extKeyNorm))) return true;

    // 2. Nome do beneficiário (ignora preposições como "da", "de", "do", "dos")
    if (!extRec || !expRec) return false;
    if (extRec.includes(expRec) || expRec.includes(extRec)) return true;

    const stopWords = new Set(['da', 'de', 'do', 'das', 'dos', 'e', 'ltda', 'me', 'mei', 'sa']);
    const expTokens = expRec.split(/[^a-z0-9]+/).filter(t => t.length >= 2 && !stopWords.has(t));
    const extTokens = extRec.split(/[^a-z0-9]+/).filter(t => t.length >= 1 && !stopWords.has(t));

    if (expTokens.length === 0) return false;

    let matches = 0;
    expTokens.forEach((tok, idx) => {
      // Aceita correspondência exata ou inicial abreviada no meio (ex: "Paulo C da Silva")
      if (extTokens.includes(tok)) {
        matches++;
      } else if (idx > 0 && idx < expTokens.length - 1 && extTokens.includes(tok[0])) {
        matches += 0.6;
      }
    });

    const required = expTokens.length >= 2 ? 2 : 1;
    return matches >= required || (matches / expTokens.length) >= 0.6;
  }

  const PIX_VERIFY_SCHEMA = {
    type: 'object',
    properties: {
      eh_comprovante_pix: { type: 'boolean', description: 'true somente se a imagem/documento for um comprovante de transferência Pix concluída (não agendamento, não QR Code, não foto aleatória).' },
      eh_agendamento: { type: 'boolean', description: 'true se o comprovante indicar pagamento agendado e ainda não efetivado.' },
      valor_encontrado: { type: ['number', 'null'], description: 'Valor numérico em reais lido no comprovante (ex: 24.50). Null se ilegível.' },
      recebedor_encontrado: { type: ['string', 'null'], description: 'Nome completo do recebedor/favorecido/destino lido no comprovante.' },
      chave_ou_instituicao: { type: ['string', 'null'], description: 'Chave Pix, CPF/CNPJ parcial ou banco do recebedor se visível.' },
      pagador_encontrado: { type: ['string', 'null'], description: 'Nome de quem fez o pagamento, se visível.' },
      data_hora_encontrada: { type: ['string', 'null'], description: 'Data e horário da transferência exatamente como aparece.' },
      id_transacao: { type: ['string', 'null'], description: 'ID da transação / código E2E se visível.' },
      confianca: { type: 'string', enum: ['alta', 'media', 'baixa'] },
      observacoes: { type: 'string', description: 'Observação curta em português sobre a leitura do comprovante.' }
    },
    required: ['eh_comprovante_pix', 'valor_encontrado', 'recebedor_encontrado', 'confianca', 'observacoes']
  };

  async function verifyPixReceipt({
    file,
    preparedMedia,
    expectedAmount,
    expectedReceiver,
    expectedKey,
    iaConfig,
    skipRateLimit = false
  }) {
    const media = preparedMedia || await compressImageForPix(file);
    const expAmt = Math.round((parseFloat(expectedAmount) || 0) * 100) / 100;
    const expRec = (expectedReceiver || '').trim();
    const expKey = (expectedKey || '').trim();

    const baseResult = {
      verificadoEm: new Date().toISOString(),
      arquivoTipo: media.isPdf ? 'pdf' : 'imagem',
      arquivoNome: media.fileName || 'comprovante',
      imagem: media.previewDataUrl || null,
      valorEsperado: expAmt,
      recebedorEsperado: expRec,
      chaveEsperada: expKey,
      valorEncontrado: null,
      recebedorEncontrado: null,
      chaveOuBanco: null,
      pagadorEncontrado: null,
      dataHora: null,
      idTransacao: null,
      valorConfere: false,
      recebedorConfere: false,
      confianca: 'baixa',
      modo: 'manual'
    };

    // Sem API key/proxy -> anexa normalmente para conferência visual no painel
    if (!hasRemoteAI(iaConfig)) {
      return {
        ...baseResult,
        status: 'pendente_revisao',
        resumoCliente: 'Comprovante anexado com sucesso! Ele será enviado junto com seu pedido para conferência no painel da loja.',
        resumoAdmin: 'Comprovante anexado pelo cliente no checkout (IA remota não configurada — confira visualmente).'
      };
    }

    // Cache de comprovante idêntico (evita gastar tokens se o cliente enviar o mesmo print 2x)
    const pixCacheKey = buildMediaFingerprint(media, expAmt, expRec);
    const cachedPix = _pixReceiptCache.get(pixCacheKey);
    if (cachedPix && !skipRateLimit) {
      return {
        ...cachedPix,
        imagem: media.previewDataUrl || cachedPix.imagem,
        tokensSaved: true
      };
    }

    // Anti-abuso de requisições Vision por cliente (exceto reanálise do admin)
    if (!skipRateLimit) {
      const pixRl = checkRateLimit('pix', iaConfig);
      if (!pixRl.allowed) {
        const waitMin = Math.max(1, Math.ceil((pixRl.retryAfterSec || 60) / 60));
        return {
          ...baseResult,
          modo: 'ratelimit',
          rateLimited: true,
          retryAfterSec: pixRl.retryAfterSec,
          tokensSaved: true,
          status: 'pendente_revisao',
          resumoCliente: `Comprovante anexado! O limite de conferências automáticas foi atingido (tente novamente em ~${waitMin} min), mas a loja receberá seu print normalmente no painel.`,
          resumoAdmin: 'Comprovante anexado (limite anti-abuso de conferência automática atingido neste dispositivo — confira visualmente).'
        };
      }
      recordRateHit('pix');
    }

    const mediaPart = media.isPdf
      ? { type: 'document', data: media.analysisBase64, mime_type: 'application/pdf' }
      : { type: 'image', data: media.analysisBase64, mime_type: media.analysisMime || 'image/jpeg' };

    const promptText = `Analise cuidadosamente este comprovante Pix brasileiro e extraia os dados reais visíveis na imagem/documento.
NÃO invente nem presuma valores que não estejam claramente escritos.
Dados esperados do pedido (apenas para contexto — extraia sempre o que REALMENTE está escrito no comprovante):
- Valor esperado: ${formatBRL(expAmt)}
- Recebedor esperado: ${expRec || 'Não informado'}
- Chave Pix esperada: ${expKey || 'Não informada'}

Atenção especial:
- Verifique se é realmente um comprovante de Pix CONCLUÍDO/ENVIADO/EFETIVADO (não um print de QR Code, não tela antes de pagar, não agendamento).
- Extraia o valor numérico exato em reais (use ponto decimal no JSON, ex: 25.50).
- Extraia o nome do DESTINATÁRIO / RECEBEDOR / FAVORECIDO (não confunda com o nome do pagador!).`;

    try {
      const res = await callGeminiInteraction({
        iaConfig,
        input: [
          { type: 'text', text: promptText },
          mediaPart
        ],
        systemInstruction: 'Você é um auditor rigoroso de comprovantes Pix brasileiros. Extraia exatamente o que está visível no comprovante em JSON válido.',
        responseSchema: PIX_VERIFY_SCHEMA,
        store: false,
        temperature: 0.1,
        timeoutMs: 30000
      });

      const d = res.json;
      if (!d) throw new Error('Resposta inválida da IA ao ler comprovante.');

      const valFound = (d.valor_encontrado !== null && d.valor_encontrado !== undefined && !isNaN(Number(d.valor_encontrado)))
        ? Math.round(Number(d.valor_encontrado) * 100) / 100
        : null;
      const recFound = d.recebedor_encontrado || null;
      const keyFound = d.chave_ou_instituicao || null;

      const valorConfere = valFound !== null && Math.abs(valFound - expAmt) <= 0.05;
      const recebedorConfere = (!expRec && !expKey)
        ? true
        : checkReceiverMatch(recFound, keyFound, expRec, expKey);

      let status = 'divergente';
      let resumoCliente = '';
      let resumoAdmin = '';

      if (!d.eh_comprovante_pix) {
        status = 'divergente';
        resumoCliente = 'Este arquivo não parece ser um comprovante de Pix concluído. Envie o print do comprovante final da transferência.';
        resumoAdmin = `Arquivo enviado não identificado como comprovante Pix concluído. ${d.observacoes || ''}`.trim();
      } else if (d.eh_agendamento) {
        status = 'divergente';
        resumoCliente = 'Detectamos um Pix agendado. Para liberar o preparo, envie o comprovante de pagamento efetivado na hora.';
        resumoAdmin = `Pix AGENDADO detectado (${valFound !== null ? formatBRL(valFound) : '?'}). Não efetivado!`;
      } else if (valorConfere && recebedorConfere) {
        status = 'aprovado';
        resumoCliente = `Tudo certo! Comprovante conferido automaticamente: ${formatBRL(valFound)} para ${recFound || expRec}.`;
        resumoAdmin = `IA conferiu OK: ${formatBRL(valFound)} para ${recFound || expRec}${d.data_hora_encontrada ? ' em ' + d.data_hora_encontrada : ''}.`;
      } else {
        const problemas = [];
        if (!valorConfere) {
          problemas.push(`valor lido (${valFound !== null ? formatBRL(valFound) : 'ilegível'}) diferente do total (${formatBRL(expAmt)})`);
        }
        if (!recebedorConfere) {
          problemas.push(`recebedor lido (${recFound || 'não identificado'}) diferente de "${expRec}"`);
        }
        status = d.confianca === 'baixa' ? 'revisar' : 'divergente';
        resumoCliente = `Atenção: encontramos diferença na conferência automática (${problemas.join(' e ')}). Verifique o comprovante ou reenvie um print mais nítido.`;
        resumoAdmin = `Divergência detectada pela IA: ${problemas.join('; ')}. ${d.observacoes || ''}`.trim();
      }

      const finalPixResult = {
        ...baseResult,
        modo: 'gemini',
        status,
        ehComprovantePix: Boolean(d.eh_comprovante_pix),
        ehAgendamento: Boolean(d.eh_agendamento),
        valorEncontrado: valFound,
        recebedorEncontrado: recFound,
        chaveOuBanco: keyFound,
        pagadorEncontrado: d.pagador_encontrado || null,
        dataHora: d.data_hora_encontrada || null,
        idTransacao: d.id_transacao || null,
        valorConfere,
        recebedorConfere,
        confianca: d.confianca || 'media',
        observacoes: d.observacoes || '',
        resumoCliente,
        resumoAdmin
      };
      _pixReceiptCache.set(pixCacheKey, finalPixResult);
      if (_pixReceiptCache.size > 15) {
        const firstKey = _pixReceiptCache.keys().next().value;
        _pixReceiptCache.delete(firstKey);
      }
      return finalPixResult;
    } catch (err) {
      console.warn('[PrimeAI] Erro na conferência Vision do Pix:', err);
      return {
        ...baseResult,
        modo: 'fallback',
        status: 'pendente_revisao',
        resumoCliente: 'Comprovante anexado! Não foi possível conferir automaticamente agora, mas a loja receberá o print no painel.',
        resumoAdmin: `Comprovante anexado — falha na leitura automática (${err.message || 'erro de conexão'}). Confira visualmente.`
      };
    }
  }

  // ---------------- CONSULTOR IA DO PAINEL ADMINISTRATIVO ----------------

  function buildAdminAnalytics(adminState) {
    const rawPedidos = safeArray(adminState && adminState.pedidos);
    const pedidos = rawPedidos.filter(p => !(p && p.status === 'aguardando_whatsapp' && p.confirmadoWhatsApp !== true));
    const products = safeArray(adminState && adminState.products);
    const config = (adminState && adminState.config) || {};

    const totalPedidos = pedidos.length;
    const faturamentoTotal = pedidos.reduce((acc, p) => acc + (parseFloat(p.total) || 0), 0);
    const ticketMedio = totalPedidos > 0 ? faturamentoTotal / totalPedidos : 0;

    // Pedidos de hoje
    const todayStr = new Date().toISOString().slice(0, 10);
    const pedidosHoje = pedidos.filter(p => p.data && String(p.data).slice(0, 10) === todayStr);
    const faturamentoHoje = pedidosHoje.reduce((acc, p) => acc + (parseFloat(p.total) || 0), 0);

    // Top produtos e acompanhamentos
    const prodCount = {};
    const extraCount = {};
    let pedidosComExtrasPagos = 0;
    let pedidosPix = 0;
    let pixAprovadosIA = 0;
    let pixDivergentesIA = 0;
    let pixPendentes = 0;

    pedidos.forEach(p => {
      if ((p.pagamento || '').toLowerCase().includes('pix')) {
        pedidosPix++;
        const st = p.comprovantePix && p.comprovantePix.status;
        if (st === 'aprovado' || st === 'aprovado_manual') pixAprovadosIA++;
        else if (st === 'divergente' || st === 'revisar') pixDivergentesIA++;
        else if (st === 'pendente_revisao') pixPendentes++;
      }
      let hasPaidExtra = false;
      safeArray(p.itens).forEach(it => {
        prodCount[it.name] = (prodCount[it.name] || 0) + (parseInt(it.qty, 10) || 1);
        if (it.obs && it.obs.includes('Extras:')) hasPaidExtra = true;
        if (it.obs && it.obs !== 'Sem acompanhamentos') {
          it.obs.split('|').forEach(sec => {
            const parts = sec.split(':');
            if (parts.length > 1) {
              parts[1].split(',').forEach(ex => {
                const clean = ex.trim();
                if (clean) extraCount[clean] = (extraCount[clean] || 0) + (parseInt(it.qty, 10) || 1);
              });
            }
          });
        }
      });
      if (hasPaidExtra) pedidosComExtrasPagos++;
    });

    const topProdutos = Object.entries(prodCount).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const topAcomps = Object.entries(extraCount).sort((a, b) => b[1] - a[1]).slice(0, 5);

    const esgotados = products.filter(p => p.available === false || (p.estoque !== null && p.estoque !== undefined && p.estoque <= 0));
    const estoqueBaixo = products.filter(p => p.available !== false && p.estoque !== null && p.estoque !== undefined && p.estoque > 0 && p.estoque <= 5);
    const extrasPagosDisponiveis = safeArray(config.adicionaisExtras).filter(e => e && e.available !== false);

    return {
      storeName: config.storeName || 'Prime Açaí',
      totalPedidos,
      faturamentoTotal,
      ticketMedio,
      pedidosHojeCount: pedidosHoje.length,
      faturamentoHoje,
      topProdutos,
      topAcomps,
      pedidosComExtrasPagos,
      taxaUpsell: totalPedidos > 0 ? Math.round((pedidosComExtrasPagos / totalPedidos) * 100) : 0,
      pedidosPix,
      pixAprovadosIA,
      pixDivergentesIA,
      pixPendentes,
      esgotados,
      estoqueBaixo,
      totalProdutos: products.length,
      extrasPagosDisponiveis,
      deliveryAtivo: config.deliveryAtivo === true
    };
  }

  function runLocalAdminCopilot(prompt, analytics) {
    const q = normalizeText(prompt);

    if (/(estoque|falta|reposicao|acabando|esgotado)/.test(q) && !/(venda|resumo|faturamento|ticket|pix)/.test(q)) {
      const esgTxt = analytics.esgotados.length > 0
        ? analytics.esgotados.map(p => `• ${p.name} (Esgotado/Pausado)`).join('\n')
        : '• Nenhum produto esgotado no momento ✅';
      const lowTxt = analytics.estoqueBaixo.length > 0
        ? analytics.estoqueBaixo.map(p => `• ${p.name}: apenas ${p.estoque} un`).join('\n')
        : '• Nenhum produto em alerta de estoque baixo ✅';
      return {
        mode: 'local',
        reply: `📦 **Raio-X de Estoque — ${analytics.storeName}**\n\n**Esgotados / Pausados:**\n${esgTxt}\n\n**Estoque Baixo (≤ 5 un):**\n${lowTxt}\n\n💡 *Dica:* O assistente do cardápio já oculta automaticamente itens esgotados e sugere alternativas disponíveis.`
      };
    }

    if (/(whatsapp|divulg|post|status|mensagem|campanha)/.test(q)) {
      const top = analytics.topProdutos[0] ? analytics.topProdutos[0][0] : 'Copo de Açaí 400ml';
      const extra = analytics.extrasPagosDisponiveis[0] ? analytics.extrasPagosDisponiveis[0].name : 'nossos adicionais especiais';
      return {
        mode: 'local',
        reply: `💬 **Texto pronto para WhatsApp / Status:**\n\n"💜 Deu vontade de açaí geladinho hoje?\nAgora no cardápio da *${analytics.storeName}* você tem nosso **Montador com IA**: é só dizer o que você quer (ex: _'400ml mais fit até R$ 25'_ ou _'bem caprichado'_) que ele monta seu copo em segundos!\n🔥 Destaque do dia: *${top}* + ${extra}!\n📲 Peça direto no nosso cardápio digital!"`
      };
    }

    if (/(promo|ideia|ticket|vender mais|upsell|combo)/.test(q)) {
      const topName = analytics.topProdutos[0] ? analytics.topProdutos[0][0] : 'Copo 400ml';
      const hasExtras = analytics.extrasPagosDisponiveis.length > 0;
      return {
        mode: 'local',
        reply: `🚀 **Ideias para Aumentar o Ticket Médio (atual: ${formatBRL(analytics.ticketMedio)})**\n\n` +
          `1. **Turbine o ${topName}:** ${hasExtras ? `Seus adicionais pagos (${analytics.extrasPagosDisponiveis.map(e => e.name).slice(0, 3).join(', ')}) estão presentes em ${analytics.taxaUpsell}% dos pedidos. Destaque combos com +1 adicional!` : 'Cadastre 3 a 5 adicionais pagos na aba "Adicionais (+$)" (ex: Nutella, Leite Ninho Extra, Granola Extra, Bis) — o Montador de Açaí IA oferece automaticamente no card!'}\n` +
          `2. **Combo Fim de Tarde:** Crie um cupom rápido de R$ 2,00 para pedidos acima de R$ 25,00 (puxa quem pede 300ml para o 400ml/500ml).\n` +
          `3. **Instrução na IA:** Use o campo "Instruções extras da IA" ao lado para mandar a IA sempre sugerir seus itens de maior margem!`
      };
    }

    // Resumo executivo padrão
    const topP = analytics.topProdutos.length > 0
      ? analytics.topProdutos.slice(0, 3).map((x, i) => `${i + 1}. ${x[0]} (${x[1]} un)`).join('\n')
      : 'Sem vendas registradas ainda.';

    return {
      mode: 'local',
      reply: `📊 **Resumo Operacional — ${analytics.storeName}**\n\n` +
        `• **Hoje:** ${analytics.pedidosHojeCount} pedido(s) • **${formatBRL(analytics.faturamentoHoje)}**\n` +
        `• **Histórico total:** ${analytics.totalPedidos} pedidos • **${formatBRL(analytics.faturamentoTotal)}**\n` +
        `• **Ticket Médio:** **${formatBRL(analytics.ticketMedio)}** (Adicionais pagos em ${analytics.taxaUpsell}% dos pedidos)\n` +
        `• **Pix:** ${analytics.pedidosPix} pedidos (${analytics.pixAprovadosIA} conferidos ✅, ${analytics.pixDivergentesIA} divergentes ⚠️, ${analytics.pixPendentes} aguardando)\n\n` +
        `🏆 **Mais Pedidos:**\n${topP}\n\n` +
        `📦 **Estoque:** ${analytics.esgotados.length} esgotado(s) • ${analytics.estoqueBaixo.length} em nível baixo.`
    };
  }

  async function askAdminCopilot({ prompt, adminState, iaConfig }) {
    const analytics = buildAdminAnalytics(adminState);
    if (hasRemoteAI(iaConfig)) {
      try {
        const contextPrompt = `Você é o Consultor IA do painel gerencial da açaiteria "${analytics.storeName}".
Responda de forma prática, objetiva e em português do Brasil usando EXCLUSIVAMENTE os dados reais abaixo:
- Hoje: ${analytics.pedidosHojeCount} pedidos, faturamento ${formatBRL(analytics.faturamentoHoje)}
- Total histórico: ${analytics.totalPedidos} pedidos, faturamento ${formatBRL(analytics.faturamentoTotal)}, ticket médio ${formatBRL(analytics.ticketMedio)}
- Pedidos com adicionais pagos: ${analytics.pedidosComExtrasPagos} (${analytics.taxaUpsell}%)
- Pedidos Pix: ${analytics.pedidosPix} (Conferidos IA: ${analytics.pixAprovadosIA}, Divergentes: ${analytics.pixDivergentesIA}, Pendentes: ${analytics.pixPendentes})
- Top Produtos: ${analytics.topProdutos.map(x => `${x[0]} (${x[1]}x)`).join(', ') || 'nenhum'}
- Top Acompanhamentos: ${analytics.topAcomps.map(x => `${x[0]} (${x[1]}x)`).join(', ') || 'nenhum'}
- Produtos esgotados/pausados: ${analytics.esgotados.map(p => p.name).join(', ') || 'nenhum'}
- Produtos com estoque baixo (<=5): ${analytics.estoqueBaixo.map(p => `${p.name} (${p.estoque} un)`).join(', ') || 'nenhum'}
- Adicionais pagos cadastrados: ${analytics.extrasPagosDisponiveis.map(e => `${e.name} (+${formatBRL(e.price)})`).join(', ') || 'nenhum'}
- Delivery ativo: ${analytics.deliveryAtivo ? 'Sim' : 'Não (apenas retirada)'}`;

        const res = await callGeminiInteraction({
          iaConfig,
          input: prompt,
          systemInstruction: contextPrompt,
          store: false,
          temperature: 0.5
        });
        if (res.text) {
          return { mode: 'gemini', reply: res.text };
        }
      } catch (err) {
        console.warn('[PrimeAI] Copilot Gemini falhou, usando análise local:', err);
      }
    }
    return runLocalAdminCopilot(prompt, analytics);
  }

  global.PrimeAI = {
    DEFAULT_MODEL,
    DEFAULT_LIMITS,
    normalizeText,
    formatBRL,
    hasRemoteAI,
    getRateLimits,
    checkRateLimit,
    resetRateLimits,
    testConnection,
    buildStoreSnapshot,
    sanitizeSuggestion,
    buildObsText,
    askStoreAssistant,
    compressImageForPix,
    verifyPixReceipt,
    buildAdminAnalytics,
    askAdminCopilot
  };
})(window);
