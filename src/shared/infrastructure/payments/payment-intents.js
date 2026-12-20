import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { httpError as apiError } from '../../domain/errors.js';
const httpError = (status, code, message) =>
  apiError(status, message, { code });

/** Payment Hub adapter. Amounts in the Mini App are Toman; the Hub uses Rial. */
export class PaymentIntentsGateway {
  constructor({
    baseUrl,
    apiKey,
    apiSecret,
    method = 'kaino_deposit',
    fetchImpl = fetch,
  }) {
    const url = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        'PAYMENT_API_URL must be an HTTP(S) URL without credentials, query or fragment',
      );
    }
    if (method !== 'kaino_deposit')
      throw new Error('unsupported payment intent deposit method');
    this.baseUrl = url.href.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.method = method;
    this.fetch = fetchImpl;
    this.name = 'payment_intents';
  }

  get configured() {
    return Boolean(this.apiKey && this.apiSecret);
  }

  async call(path, body, context = {}) {
    if (!this.configured)
      throw httpError(
        503,
        'gateway_unavailable',
        'Payment Hub credentials are not configured',
      );
    const method = body === undefined ? 'GET' : 'POST';
    const requestPath = new URL(`${this.baseUrl}/api/v1/payment-intents${path}`).pathname;
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(24).toString('hex');
    const signature = createHmac('sha256', this.apiSecret)
      .update([method, requestPath, timestamp, nonce,
        createHash('sha256').update(rawBody).digest('hex')].join('\n'))
      .digest('hex');
    const diagnostic = {
      operation: body === undefined ? 'read' : path ? 'confirm' : 'create',
      reason: 'network_error',
    };
    const started = performance.now();
    const trace = {
      event: 'payment.gateway',
      callId: randomUUID(),
      paymentId: context.paymentId,
      operation: diagnostic.operation,
      httpMethod: method,
      endpoint: `/api/v1/payment-intents${path ? (body === undefined ? '/:id' : '/:id/confirm') : ''}`,
      requestTimestamp: timestamp,
      requestBodySha256: createHash('sha256').update(rawBody).digest('hex'),
      // Explicit fields only: never log auth headers, checkout URLs or raw bodies.
      ...(body?.idempotencyKey ? { idempotencyKey: body.idempotencyKey,
        amountRial: body.amount, paymentMethod: body.method } : {}),
    };
    context.log?.info({ ...trace, phase: 'started' }, 'payment gateway request');
    try {
      const response = await this.fetch(
        `${this.baseUrl}/api/v1/payment-intents${path}`,
        {
          method,
          headers: {
            'x-api-key': this.apiKey,
            'x-hub-timestamp': timestamp,
            'x-hub-nonce': nonce,
            'x-hub-signature': signature,
            Accept: 'application/json',
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: rawBody }),
          signal: AbortSignal.timeout(70_000),
          redirect: 'error',
        },
      );
      diagnostic.upstreamStatus = response.status;
      if (!response.ok) {
        diagnostic.reason = 'http_error';
        throw new Error('upstream HTTP error');
      }
      diagnostic.reason = 'invalid_response';
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new Error('invalid response');
      context.log?.info({ ...trace, phase: 'completed', upstreamStatus: response.status,
        durationMs: Math.round(performance.now() - started),
        intentStatus: ['created', 'pending', 'requires_action', 'paid', 'succeeded',
          'failed', 'cancelled'].includes(data.status) ? data.status : undefined,
      }, 'payment gateway response');
      return data;
    } catch (cause) {
      if (diagnostic.reason === 'network_error') {
        if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError')
          diagnostic.reason = 'timeout';
        // Only record known transport codes; exception text may contain secrets.
        const code = cause?.cause?.code ?? cause?.code;
        if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET',
          'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED',
          'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
          'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code))
          diagnostic.transportCode = code;
      }
      // Never expose the API key, customer data, or upstream response body.
      const error = httpError(
        502,
        'gateway_unavailable',
        'payment service request failed',
      );
      error.paymentGateway = diagnostic;
      context.log?.warn({ ...trace, phase: 'failed', ...diagnostic,
        durationMs: Math.round(performance.now() - started),
      }, 'payment gateway request failed');
      throw error;
    }
  }

  async request({ authority, amountToman, callbackUrl, log }) {
    const intent = await this.call('', {
      method: this.method,
      amount: (BigInt(amountToman) * 10n).toString(),
      idempotencyKey: authority,
      successUrl: callbackUrl,
      cancelUrl: callbackUrl,
    }, { log, paymentId: authority });
    let url;
    try {
      url = new URL(intent.paymentUrl);
    } catch {
      /* rejected below */
    }
    if (
      typeof intent.id !== 'string' ||
      !intent.id ||
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      throw httpError(
        502,
        'gateway_unavailable',
        'payment service returned no valid checkout URL or intent id',
      );
    }
    return { ref: intent.id, url: url.href };
  }

  async verify({ ref, amountToman, paymentId, log }) {
    const context = { log, paymentId };
    await this.call(`/${encodeURIComponent(ref)}/confirm`, {}, context);
    const intent = await this.call(`/${encodeURIComponent(ref)}`, undefined, context);
    // Only retain reconciliation fields, never arbitrary upstream/customer data.
    const raw = {
      id: intent.id,
      status: intent.status,
      amount: intent.amount,
      currency: intent.currency,
      method: intent.method,
    };
    if (
      intent.id !== ref ||
      intent.currency !== 'IRR' ||
      intent.method !== this.method ||
      typeof intent.amount !== 'string' ||
      !/^\d+(?:\.0+)?$/.test(intent.amount) ||
      BigInt(intent.amount.split('.')[0]) !== BigInt(amountToman) * 10n
    ) {
      return {
        unclear: true,
        reason: 'payment intent does not match the stored charge',
        raw,
      };
    }
    // No callback query parameter can establish payment success.
    // Confirm first, then read the authoritative intent. HTTP success alone is insufficient.
    if (intent.status === 'succeeded') {
      return { paid: true, refId: ref, cardPan: null, raw };
    }
    if (intent.status === 'failed' || intent.status === 'cancelled') {
      return {
        paid: false,
        cancelled: intent.status === 'cancelled',
        reason: `payment intent ${intent.status}`,
        raw,
      };
    }
    return {
      unclear: true,
      reason: `payment intent status: ${String(intent.status)}`,
      raw,
    };
  }
}
