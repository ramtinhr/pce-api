import { createSms } from './sms.js';
export function senders(env = process.env) {
  const smsSettings = {
    provider: env.SMS_PROVIDER || 'kavenegar',
    kavenegarApiKey: env.KAVENEGAR_API_KEY,
    kavenegarTemplate: env.KAVENEGAR_OTP_TEMPLATE,
    kavenegarWithdrawalTemplate: env.KAVENEGAR_WITHDRAWAL_OTP_TEMPLATE,
    smsirApiKey: env.SMSIR_API_KEY,
    smsirTemplateId: env.SMSIR_OTP_TEMPLATE_ID,
    smsirWithdrawalTemplateId: env.SMSIR_WITHDRAWAL_OTP_TEMPLATE_ID,
    smsirParameterName: env.SMSIR_OTP_PARAMETER,
  };
  const smsDependencies = { production: env.NODE_ENV === 'production', log: console };

  const names = [smsSettings.provider];
  if (env.SMS_FALLBACK_PROVIDER && env.SMS_FALLBACK_PROVIDER !== smsSettings.provider) {
    if (!['smsir', 'kavenegar'].includes(env.SMS_FALLBACK_PROVIDER)) throw Error('invalid SMS fallback');
    names.push(env.SMS_FALLBACK_PROVIDER);
  }
  const make = (purpose) =>
    names.map((name) => ({
      name,
      client: createSms({ ...smsSettings, provider: name }, { ...smsDependencies, purpose }),
    }));
  const login = make('login'),
    financial = make('withdrawal');
  return {
    login: login.filter((s) => s.client.configured),
    financial: financial.filter((s) => s.client.configured),
    customerSms: (login.find((s) => s.client.configured) ?? login[0]).client,
    withdrawalSms: (financial.find((s) => s.client.configured) ?? financial[0]).client,
  };
}
