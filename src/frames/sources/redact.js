/**
 * Strip capability query values and known secrets from text that might be
 * logged or thrown. The secret itself is never written back.
 *
 * @param {string} text
 * @param {readonly string[]} secrets
 * @returns {string}
 */
export function redact(text, secrets) {
  let out = text
    .replace(/([?&#](?:amp;)?(?:key|password|token)=)[^&#\s'"]+/gi, "$1…")
    .replace(/\b(authorization:\s*basic\s+)\S+/gi, "$1…")
    .replace(/\b(x-api-key:\s*)\S+/gi, "$1…")
    .replace(/\b(x-immich-share-token:\s*)\S+/gi, "$1…")
    .replace(/\b(immich_shared_link_token=)[^;\s'"]+/gi, "$1…");
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 8) continue;
    if (out.includes(secret)) out = out.split(secret).join("…");
    const encoded = encodeURIComponent(secret);
    if (encoded.length >= 8 && encoded !== secret && out.includes(encoded))
      out = out.split(encoded).join("…");
  }
  return out;
}

/**
 * A message that is safe to throw. If redaction changed it, or a URL or a
 * credential query survived, the caller gets a fixed sentence instead.
 *
 * @param {string} label
 * @param {string} message
 * @param {readonly string[]} secrets
 * @returns {string}
 */
export function safeText(label, message, secrets) {
  const text = redact(message, secrets);
  if (
    text !== message ||
    /[?&#](?:key|password|token)=/i.test(text) ||
    /https?:\/\//i.test(text) ||
    /\bauthorization\b/i.test(text) ||
    /\bx-api-key\b/i.test(text) ||
    /\bx-immich-share-token\b/i.test(text) ||
    /immich_shared_link_token=/i.test(text)
  ) {
    return `${label}: the request failed`;
  }
  return text;
}
