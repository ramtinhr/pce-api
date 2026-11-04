export const bearerToken = (request) =>
  /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
export function requireCustomer(auth) {
  return async (request, reply) => {
    const user = await auth.authenticate(bearerToken(request));
    if (!user)
      return reply
        .code(401)
        .send({ code: 'unauthorized', error: 'customer session required' });
    request.customer = user;
  };
}
