/** The private delivery relay renders and sends the signup code. */
export function createSignupEmail({ url, token, fetchImpl = fetch } = {}) {
  let endpoint;
  if (url) {
    endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new Error('CUSTOMER_EMAIL_OTP_URL must be an HTTPS relay URL without credentials, query or fragment');
  }
  return {
    configured: Boolean(endpoint && token),
    async sendCode(email, code) {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email, code, purpose: 'signup' }),
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('signup email relay rejected delivery');
    },
  };
}
