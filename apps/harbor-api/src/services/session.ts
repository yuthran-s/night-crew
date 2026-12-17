export function buildSessionCookie(token: string): string {
  return `harbor_session=${token}; Path=/`;
}
