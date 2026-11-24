import { describe, expect, it } from "vitest";
import { httpFallbackFor, normalizeBrowserUrl } from "./browserUrl";

describe("typed browser addresses", () => {
  it("defaults local addresses to http (the local boards are plain http behind Caddy)", () => {
    expect(normalizeBrowserUrl("erp.localhost")).toBe("http://erp.localhost/");
    expect(normalizeBrowserUrl("nexus.localhost/board")).toBe("http://nexus.localhost/board");
    expect(normalizeBrowserUrl("localhost")).toBe("http://localhost/");
    expect(normalizeBrowserUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeBrowserUrl("127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
    expect(normalizeBrowserUrl("[::1]:5173")).toBe("http://[::1]:5173/");
    expect(normalizeBrowserUrl("192.168.1.20")).toBe("http://192.168.1.20/");
    expect(normalizeBrowserUrl("10.0.0.2:9000")).toBe("http://10.0.0.2:9000/");
    expect(normalizeBrowserUrl("172.16.4.1")).toBe("http://172.16.4.1/");
  });

  it("keeps https for everything else, and never rewrites an explicit scheme", () => {
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com/");
    expect(normalizeBrowserUrl("172.32.0.1")).toBe("https://172.32.0.1/");
    expect(normalizeBrowserUrl("example.com:8443/a")).toBe("https://example.com:8443/a");
    expect(normalizeBrowserUrl("https://erp.localhost")).toBe("https://erp.localhost/");
    expect(normalizeBrowserUrl("http://example.com")).toBe("http://example.com/");
  });

  it("rejects other schemes and empty input", () => {
    for (const value of ["", "  ", "file:///tmp/x.html", "javascript:alert(1)", "mailto:a@b.c", "data:text/html,x"]) {
      expect(normalizeBrowserUrl(value)).toBeNull();
    }
  });

  it("offers http only for an https address on a local host", () => {
    expect(httpFallbackFor("https://erp.localhost/x?y=1")).toBe("http://erp.localhost/x?y=1");
    expect(httpFallbackFor("https://127.0.0.1:8443/")).toBe("http://127.0.0.1:8443/");
    expect(httpFallbackFor("https://example.com/")).toBeNull();
    expect(httpFallbackFor("http://erp.localhost/")).toBeNull();
  });
});
