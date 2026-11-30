import { createHmac } from "node:crypto";

const supplyReadSignatureHeaders = [
  "x-assembly-v2-at",
  "x-assembly-v2-nonce",
  "x-assembly-v2-signature",
];

const hex = /^[a-f0-9]{64}$/;
export const isSupplyReadSecret = (secret) => typeof secret === "string" && hex.test(secret);

export function feedSignature(secret, { path, at, nonce }) {
  return createHmac("sha256", secret)
    .update(JSON.stringify([1, "GET", path, at, nonce]))
    .digest("hex");
}

export function hasSupplyReadSignature(request) {
  return supplyReadSignatureHeaders.some((name) => request.headers.has(name));
}

export function matchesSupplyReadSignature(request, secret, now) {
  if (request.method !== "GET" || !isSupplyReadSecret(secret)) return false;
  const [at, nonce, signature] = supplyReadSignatureHeaders.map((name) => request.headers.get(name) || "");
  if (!/^\d{13}$/.test(at) || Math.abs(now - Number(at)) > 120000 ||
      !/^[a-f0-9-]{36}$/i.test(nonce) || !hex.test(signature)) return false;
  const url = new URL(request.url);
  const expected = feedSignature(secret, { path: url.pathname + url.search, at, nonce });
  let mismatch = 0;
  for (let index = 0; index < 64; index++) mismatch |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  return mismatch === 0;
}
