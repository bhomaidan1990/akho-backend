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

test("host validation rejects malformed authorities", () => {
  const bad = [
    "evil@localhost:8080",
    "user:pass@localhost:8080",
    "localhost:8080/path",
    "localhost:8080?x=1",
    "localhost:8080#frag",
    "localhost:8080\\@evil.example",
    " localhost:8080",
    "localhost:8080 ",
    "localhost:08080",
    "localhost:8080:9090",
    "localhost:",
    ":8080",
    "::1:8080",
    "[::1]8080",
    "[::1]:9999",
    "[evil]:8080",
    "local_host:8080",
    "localhost..:8080",
  ];
  for (const host of bad)
    assert.equal(isAllowedHost(host, [], "127.0.0.1", 8080), false, host);
  assert.equal(isAllowedHost("[::1]:8080", [], "127.0.0.1", 8080), true);
  assert.equal(
    isAllowedHost("[0:0:0:0:0:0:0:1]:8080", [], "127.0.0.1", 8080),
    true,
  );
  assert.equal(
    isAllowedHost("evil@127.0.0.1:18080", [], "127.0.0.1", 8080, [
      "127.0.0.1:18080",
    ]),
    false,
  );
  assert.equal(
    isAllowedHost("127.0.0.1:18080", [], "127.0.0.1", 8080, [
      "evil@127.0.0.1:18080",
    ]),
    false,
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
