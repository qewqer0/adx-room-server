const get = [
  /^\/library(?:\/fingerprint\.mjs)?$/,
  /^\/api\/ui\/room-bundle$/,
  /^\/api\/accounts\/(?:me|upload-requests)$/,
  /^\/api\/library\/charts(?:\/(?:duplicates|revision|[a-f0-9]{64}\/(?:download|thumbnail|transfer|identity)))?$/
];
const post = [
  /^\/api\/accounts\/(?:register|login|logout|display-name|change-password|upload-requests(?:\/[a-f0-9]{48}\/package)?)$/,
  /^\/api\/library\/charts(?:\/(?:upload-transfer(?:\/[a-f0-9]{48}\/complete)?|download-receipt\/[a-f0-9-]{36}))?$/
];
export function routed(method, path) {
  return (method === "GET" ? get : method === "POST" ? post : []).some(match => match.test(path));
}

// Shared by the edge and the opt-in library connector. A message is never a URL.
export const roomMatch = path => /^\/api\/bridge\/room-package\/[a-f0-9]{64}$/.test(path);
export const linkRoute = "/api/chart-link";
export const packetSize = 512 * 1024;
export const zipLimit = 24 * 1024 * 1024;
export function validRequest(method, path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.length > 4096 ||
      /[\\#\s\x00-\x1f\x7f]/.test(path)) return false;
  const key = path.split("?")[0];
  return routed(method, key) || (method === "GET" && roomMatch(path)) ||
    (method === "POST" && path === "/api/bridge/room-stats");
}
export function maxInput(method, path) {
  if (method !== "POST") return 0;
  const base = path.split("?")[0];
  return base === "/api/library/charts" || base.endsWith("/package") ? zipLimit : 8192;
}
export const requestNames = ["accept", "content-type", "authorization", "cookie", "x-adx-registration", "x-adx-room-stats", "x-adx-r2-read"];
export const responseNames = ["content-type", "content-disposition", "content-security-policy",
  "x-content-type-options", "x-frame-options", "set-cookie", "retry-after", "x-chart-storage",
  "x-chart-id", "x-chart-package", "x-chart-sha256", "x-chart-content", "x-archive-sha256", "etag"];
