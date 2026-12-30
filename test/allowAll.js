// An auth store that signs every request in, for tests about something else.
export const ALLOW_ALL = {
  log: null,
  ttlSeconds: 3600,
  async ready() {},
  async authenticate() {
    return { id: 1, role: 'admin', username: 'test', sessionHash: 'test' };
  },
};
