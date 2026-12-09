import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { relayAuthHeaders, safeEqual, signBody, verifyRelayRequest } from "@/lib/webhook-auth";

const secret = "s3cret-value-for-tests";
const body = JSON.stringify({ source: "t3-relay", machine: "m", eventId: "e1", type: "relay.tick", timestamp: "2026-01-01T00:00:00Z", data: {} });
const sig = (raw: string, key = secret) => `sha256=${createHmac("sha256", key).update(raw, "utf8").digest("hex")}`;

describe("webhook auth", () => {
  it("signs exactly like t3-relay's signPayload", () => {
    expect(signBody(body, secret)).toBe(sig(body));
  });

  it("accepts a valid bearer + signature", () => {
    expect(verifyRelayRequest({ rawBody: body, authorization: `Bearer ${secret}`, signature: sig(body), secret })).toEqual({ ok: true });
  });

  it("accepts a case-insensitive Bearer scheme and uppercase hex", () => {
    const upper = `sha256=${sig(body).slice(7).toUpperCase()}`;
    expect(verifyRelayRequest({ rawBody: body, authorization: `bearer ${secret}`, signature: upper, secret }).ok).toBe(true);
  });

  it("rejects a bad signature", () => {
    const r = verifyRelayRequest({ rawBody: body, authorization: `Bearer ${secret}`, signature: sig(body, "other"), secret });
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a tampered body", () => {
    const r = verifyRelayRequest({ rawBody: body + " ", authorization: `Bearer ${secret}`, signature: sig(body), secret });
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a bad bearer even with a valid signature", () => {
    const r = verifyRelayRequest({ rawBody: body, authorization: "Bearer nope", signature: sig(body), secret });
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects missing headers", () => {
    expect(verifyRelayRequest({ rawBody: body, authorization: null, signature: sig(body), secret })).toMatchObject({ ok: false, status: 401 });
    expect(verifyRelayRequest({ rawBody: body, authorization: `Bearer ${secret}`, signature: null, secret })).toMatchObject({ ok: false, status: 401 });
    expect(verifyRelayRequest({ rawBody: body, authorization: `Basic ${secret}`, signature: sig(body), secret })).toMatchObject({ ok: false, status: 401 });
  });

  it("fails closed with 503 when no secret is configured", () => {
    expect(verifyRelayRequest({ rawBody: body, authorization: "Bearer ", signature: sig(body, ""), secret: undefined })).toMatchObject({ ok: false, status: 503 });
    expect(verifyRelayRequest({ rawBody: body, authorization: "Bearer x", signature: "x", secret: "" })).toMatchObject({ ok: false, status: 503 });
  });

  it("never echoes the secret in errors", () => {
    const r = verifyRelayRequest({ rawBody: body, authorization: "Bearer wrong", signature: sig(body), secret });
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it("safeEqual compares strings of different lengths without throwing", () => {
    expect(safeEqual("a", "a")).toBe(true);
    expect(safeEqual("a", "ab")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });

  it("reads X-Relay-Signature, falling back to X-Hub-Signature-256", () => {
    expect(relayAuthHeaders(new Headers({ "x-relay-signature": "a", authorization: "Bearer b" }))).toEqual({ authorization: "Bearer b", signature: "a" });
    expect(relayAuthHeaders(new Headers({ "x-hub-signature-256": "c" })).signature).toBe("c");
  });
});
