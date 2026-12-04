import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import { mcpRegistrationDeadline } from "../../lib/plugin-ui/registration.ts";

/** Local Streamable HTTP MCP endpoint, initially unauthorized or unavailable. */
async function serveMcp(initial: "needs-auth" | "failed") {
  let acceptConnections = false;
  let rejectedInitializations = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const rpc = JSON.parse(body);
    const unauthorized =
      initial === "needs-auth" && req.headers.authorization !== "Bearer local-test-token";
    if (unauthorized || (initial === "failed" && !acceptConnections)) {
      if (rpc.method === "initialize") rejectedInitializations++;
      res.writeHead(unauthorized ? 401 : 501).end();
      return;
    }
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "test-server", version: "1.0.0" },
      },
      "tools/list": {
        tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
      },
      "tools/call": { content: [{ type: "text", text: "pong after reconnect" }] },
    };
    const result = results[rpc.method];
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        ...(result === undefined
          ? { error: { code: -32601, message: "Unknown method" } }
          : { result }),
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    rejectedInitializations: () => rejectedInitializations,
    accept: () => {
      acceptConnections = true;
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

for (const initial of ["needs-auth", "failed"] as const) {
  // specs/plugin-ui.md#tool-proxy
  test(`the proxy recovers from ${initial} after startup without requiring another turn`, async (t) => {
    const mcp = await serveMcp(initial);
    const dir = mkdtempSync(join(tmpdir(), "pi-dent-ui-mcp-reconnect-"));
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const proxy = new PluginUiToolProxy({
      cwd: dir,
      isProjectTrusted: true,
      extensions: { sources: ["builtin:mcp"], tools: [] },
    });
    t.after(async () => {
      try {
        await proxy.dispose();
      } finally {
        mcp.close();
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    writeFileSync(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { "local-server": { url: mcp.url, exposure: "direct" } },
      }),
    );
    writeFileSync(join(dir, "ready.txt"), "ready");
    const { signal } = new AbortController();
    const tool = "mcp__local_server__ping";
    await proxy.warm();
    // The first turn waits for the direct server's initial connection attempt to settle.
    const read = await proxy.call("read", { path: "ready.txt" }, signal, undefined);
    assert.equal(read.isError, false);
    assert.ok(mcp.rejectedInitializations() > 0);

    if (initial === "needs-auth") {
      writeFileSync(
        join(agentDir, "mcp-auth.json"),
        JSON.stringify({
          [`mcp__local_server|${mcp.url}`]: {
            tokens: { access_token: "local-test-token", token_type: "Bearer" },
          },
        }),
      );
    } else {
      const before = mcp.rejectedInitializations();
      await assert.rejects(
        proxy.call(tool, {}, signal, performance.now() + 500),
        /MCP tool "mcp__local_server__ping" was not registered in the plugin UI proxy session/,
      );
      assert.equal(mcp.rejectedInitializations(), before + 1, "one reconnect per call");
      mcp.accept();
    }
    const result = await proxy.call(tool, {}, signal, mcpRegistrationDeadline());
    assert.equal(result.isError, false);
    assert.deepEqual(result.result.content, [{ type: "text", text: "pong after reconnect" }]);
  });
}
