import assert from "node:assert/strict";
import { test } from "node:test";

import { isAllowedHost, isAllowedOrigin } from "./middleware.ts";
import { matchRoute } from "./router.ts";

test("host validation allows loopback and configured hosts only", () => {
  assert.equal(isAllowedHost("127.0.0.1:8080", [], "127.0.0.1", 8080), true);
  assert.equal(isAllowedHost("localhost:8080", [], "127.0.0.1", 8080), true);
  assert.equal(
    isAllowedHost("evil.example:8080", ["http://127.0.0.1:8090"], "127.0.0.1", 8080),
    false,
  );
  assert.equal(isAllowedHost(undefined, [], "127.0.0.1", 8080), false);
  assert.equal(isAllowedHost("localhost:9999", [], "127.0.0.1", 8080), false);
  assert.equal(isAllowedHost("localhost", [], "127.0.0.1", 8080), false);
  assert.equal(
    isAllowedHost("127.0.0.1:18080", [], "127.0.0.1", 8080, ["127.0.0.1:18080"]),
    true,
  );
});

test("origin validation stays strict", () => {
  assert.equal(
    isAllowedOrigin("http://127.0.0.1:8090", ["http://127.0.0.1:8090"]),
    true,
  );
  assert.equal(
    isAllowedOrigin("http://evil.example", ["http://127.0.0.1:8090"]),
    false,
  );
});

test("route matching", () => {
  assert.equal(matchRoute("/healthz", "GET"), "healthz");
  assert.equal(matchRoute("/api/pairing/exchange", "POST"), "pairing");
  assert.equal(matchRoute("/api/workspaces", "GET"), "api");
  assert.equal(matchRoute("/nope", "GET"), "unknown");
});
