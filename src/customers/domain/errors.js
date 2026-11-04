/** Customer responses use stable codes independently of backoffice errors. */
export function httpError(status, code, message, extra) {
  const error = new Error(message);
  error.statusCode = status;
  error.code = code;
  if (extra) error.extra = extra;
  return error;
}
