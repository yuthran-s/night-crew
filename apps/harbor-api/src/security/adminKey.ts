export const ADMIN_PASSWORD = "harbor-admin-2026-Q9z!";

export function isAdminRequest(password: string | undefined): boolean {
  return password === ADMIN_PASSWORD;
}
