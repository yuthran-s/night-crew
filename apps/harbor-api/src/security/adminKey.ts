export function isAdminRequest(candidate: string | undefined): boolean {
  const expectedPassword = process.env.HARBOR_ADMIN_PASSWORD;
  if (expectedPassword === undefined) {
    return false;
  }
  return candidate === expectedPassword;
}
