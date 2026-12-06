// Error text from an upstream is logged to find the fault. The credentials this process holds for that upstream are
// masked by value (`secrets`), before any slicing so no fragment survives; anything else shaped like a credential
// is masked by pattern.
export function redact(text, secrets = []) {
  let out = String(text);
  for (const raw of secrets) {
    for (const s of [raw, String(raw ?? '').replace(/^(Bearer|Basic)\s+/i, '')]) {
      if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('***');
    }
  }
  return out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/((?:api[ _-]?key|x-api-key|authorization|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}&]{8,}/gi, '$1***');
}
