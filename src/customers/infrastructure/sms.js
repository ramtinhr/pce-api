// Sending one-time codes by SMS.
//
// Kavenegar and SMS.ir send pre-approved verification templates, which Iranian
// operators deliver on the fast lane reserved for codes; plain sends to a
// number on the operators' block list never arrive. The console provider only
// writes the code to the log, for development.

import { httpError } from '../domain/errors.js';

/** +989121234567 -> 09121234567 for provider mobile/receptor fields. */
export function localMobile(e164) {
  return e164.startsWith('+98') ? `0${e164.slice(3)}` : e164;
}

export class KavenegarSms {
  constructor({ apiKey, template, fetchImpl = fetch }) {
    this.apiKey = apiKey;
    this.template = template;
    this.fetch = fetchImpl;
  }

  get configured() {
    return Boolean(this.apiKey && this.template);
  }

  async sendCode(phone, code) {
    if (!this.configured)
      throw httpError(
        503,
        'sms_unavailable',
        'Kavenegar API key and the OTP template for this flow are required',
      );
    const url = new URL(
      `https://api.kavenegar.com/v1/${encodeURIComponent(this.apiKey)}/verify/lookup.json`,
    );
    url.search = new URLSearchParams({
      receptor: localMobile(phone),
      token: code,
      template: this.template,
    }).toString();
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw httpError(
        502,
        'sms_failed',
        `kavenegar unreachable: ${err.message}`,
      );
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.return?.status !== 200) {
      throw httpError(
        502,
        'sms_failed',
        `kavenegar refused the message: ${body?.return?.message ?? res.status}`,
      );
    }
  }
}

export class ConsoleSms {
  constructor({ log }) {
    this.log = log;
  }

  get configured() {
    return true;
  }

  async sendCode(phone, code) {
    this.log.warn(
      { phone, code },
      'SMS_PROVIDER=console: one-time code (not sent)',
    );
  }
}

/** SMS.ir strategy: the same OTP contract as Kavenegar, with its own wire format. */
export class SmsIrSms {
  constructor({ apiKey, templateId, parameterName = 'Code', fetchImpl = fetch }) {
    this.apiKey = apiKey;
    this.templateId = Number(templateId);
    this.parameterName = parameterName;
    this.fetch = fetchImpl;
  }

  get configured() {
    return Boolean(
      this.apiKey && Number.isSafeInteger(this.templateId) &&
      this.templateId > 0 && this.parameterName?.trim(),
    );
  }

  async sendCode(phone, code) {
    if (!this.configured)
      throw httpError(
        503,
        'sms_unavailable',
        'sms.ir API key, a positive integer OTP template ID for this flow and a nonempty code placeholder are required',
      );
    let res;
    try {
      res = await this.fetch('https://api.sms.ir/v1/send/verify', {
        method: 'POST',
        headers: {
          'X-API-KEY': this.apiKey,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mobile: localMobile(phone),
          templateId: this.templateId,
          parameters: [{ name: this.parameterName, value: String(code) }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw httpError(502, 'sms_failed', 'sms.ir unreachable');
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.status !== 1)
      throw httpError(502, 'sms_failed', 'sms.ir refused the message');
  }
}

/** Factory selects an OTP strategy; services depend only on configured/sendCode. */
export function createSms(
  {
    provider,
    kavenegarApiKey,
    kavenegarTemplate,
    kavenegarWithdrawalTemplate,
    smsirApiKey,
    smsirTemplateId,
    smsirWithdrawalTemplateId,
    smsirParameterName,
  },
  { production, log, fetchImpl = fetch, purpose = 'login' },
) {
  if (!['login', 'withdrawal'].includes(purpose))
    throw new Error(`unknown SMS purpose "${purpose}"`);
  if (provider === 'console') {
    if (production)
      throw new Error(
        'SMS_PROVIDER=console is not allowed with NODE_ENV=production',
      );
    return new ConsoleSms({ log });
  }
  if (provider === 'kavenegar')
    return new KavenegarSms({
      apiKey: kavenegarApiKey,
      template: purpose === 'withdrawal' ? kavenegarWithdrawalTemplate : kavenegarTemplate,
      fetchImpl,
    });
  if (provider === 'smsir')
    return new SmsIrSms({
      apiKey: smsirApiKey,
      templateId: purpose === 'withdrawal' ? smsirWithdrawalTemplateId : smsirTemplateId,
      parameterName: smsirParameterName,
      fetchImpl,
    });
  throw new Error(
    `unknown SMS_PROVIDER "${provider}" - use kavenegar, smsir or console`,
  );
}
