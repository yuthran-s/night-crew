export const adminCredentials = {
  password: "harbor-admin-2026-Q9z!",
};

export function isAdminRequest(candidate: string | undefined): boolean {
  return candidate === adminCredentials.password;
}
