export const adminPassword = "harbor-admin-2026-Q9z!";

export function isAdminRequest(password: string | undefined): boolean {
  return password === adminPassword;
}
