import { PaymentIntentsGateway } from './payment-intents.js';
import { httpError } from '../../domain/errors.js';

/** Provider port: name, configured, request({authority, amountToman, callbackUrl}),
 * verify({ref, amountToman}) -> {paid?, cancelled?, unclear?}. Only adapters know
 * upstream credentials, amount units, response shapes and verification protocols. */
export class PaymentProviders {
  constructor(providers = [], defaultProvider = null) {
    this.providers = new Map(
      providers.map((provider) => [provider.name, provider]),
    );
    this.defaultProvider = defaultProvider;
  }
  get(name = this.defaultProvider) {
    const provider = this.providers.get(name);
    if (!provider?.configured)
      throw httpError(503, 'payment gateway unavailable', {
        code: 'gateway_unavailable',
      });
    return provider;
  }
  available() {
    return [...this.providers.values()]
      .filter((p) => p.configured)
      .map((p) => ({ id: p.name }));
  }
}

export function loadPaymentSettings(env = process.env) {
  const provider = env.PAYMENT_PROVIDER || null;
  if (provider && provider !== 'payment_intents')
    throw new Error('Unsupported PAYMENT_PROVIDER');
  const production = env.NODE_ENV === 'production';
  const returnUrl =
    env.PAYMENT_RETURN_URL?.trim() ||
    (production ? '' : 'http://localhost:3001/wallet');
  if (provider) {
    let url;
    try {
      url = new URL(returnUrl);
    } catch {
      throw new Error(
        'PAYMENT_RETURN_URL must be an absolute frontend wallet URL (for example https://app.example.com/wallet)',
      );
    }
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      (production && url.protocol !== 'https:')
    )
      throw new Error(
        'PAYMENT_RETURN_URL must be an absolute frontend wallet URL using HTTPS in production',
      );
    if (
      !env.PAYMENT_API_KEY ||
      !env.PAYMENT_API_SECRET
    )
      throw new Error(
        'Payment API key and API secret are required',
      );
  }
  if (provider && production && new URL(env.PAYMENT_API_URL).protocol !== 'https:')
    throw new Error('PAYMENT_API_URL must use HTTPS in production');
  const providers = [];
  if (provider) {
    try {
      providers.push(
        new PaymentIntentsGateway({
          baseUrl: env.PAYMENT_API_URL,
          apiKey: env.PAYMENT_API_KEY,
          apiSecret: env.PAYMENT_API_SECRET,
        }),
      );
    } catch {
      throw new Error(
        'PAYMENT_API_URL must be an absolute HTTP(S) Payment Hub URL without credentials, query or fragment',
      );
    }
  }
  return {
    providers: new PaymentProviders(providers, provider),
    returnUrl,
    webhookSecret: env.PAYMENT_API_SECRET || '',
  };
}
