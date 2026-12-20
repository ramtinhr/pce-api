// Test-image-only preload: retain the production SMS adapter and response parser,
// but route its provider requests to the local simulator. Never shipped in the
// production Dockerfile. Backend network additionally has no Internet route.
const original = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (['api.sms.ir', 'api.kavenegar.com'].includes(url.hostname)) {
    url.protocol = 'https:';
    url.hostname = 'mocks';
    url.port = '8443';
    return original(url, options);
  }
  return original(input, options);
};
