export const ADMIN_API_KEY = "harbor-admin-key-2026";

export function isAdminRequest(apiKey: string | undefined): boolean {
  return apiKey === ADMIN_API_KEY;
}
