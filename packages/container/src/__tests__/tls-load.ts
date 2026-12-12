import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

const execute = promisify(execFile);

/**
 * An HTTPS origin for egress tests: each request is answered `200` and
 * the connection closed. `problems` collects every handshake that failed
 * and every error on a connection it accepted, in order.
 */
export interface TlsOrigin {
  port: number;
  /** Its self-signed certificate, PEM: what a client trusts. */
  ca: string;
  problems: readonly string[];
  close(): Promise<void>;
}

/** Start a {@link TlsOrigin} on `host`, its certificate made with `openssl` in `directory`. */
export async function startTlsOrigin(input: {
  host: string;
  directory: string;
}): Promise<TlsOrigin> {
  const key = path.join(input.directory, "origin.key");
  const cert = path.join(input.directory, "origin.pem");
  await execute("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    `/CN=${input.host}`,
    "-addext",
    `subjectAltName=IP:${input.host}`,
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  const problems: string[] = [];
  const reason = (error: Error) =>
    ("code" in error && typeof error.code === "string" ? error.code : "") ||
    error.message;
  const server = tls.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (socket) => {
      socket.on("error", (error) => problems.push(`origin: ${reason(error)}`));
      let head = "";
      socket.on("data", (chunk: Buffer) => {
        head += chunk.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        head = "";
        socket.end(
          "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
        );
      });
    },
  );
  server.on("tlsClientError", (error) =>
    problems.push(`handshake: ${reason(error)}`),
  );
  await new Promise<void>((resolve) =>
    server.listen(0, input.host, () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The TLS origin has no port");
  return {
    port: address.port,
    ca: fs.readFileSync(cert, "utf8"),
    problems,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * What a sandbox's programs do to the egress path, many at once: a script
 * for Node or Bun that opens `tries` connections, `parallel` at a time,
 * each a `CONNECT` through the proxy at `proxy` (host:port), a TLS
 * handshake with `target` (host:port) trusting the PEM file `ca`, one
 * request and its answer read to the end, as an HTTPS client through
 * `HTTPS_PROXY` does. It prints one JSON line: how many tries ended each
 * way, and the first failures with the stage they broke at.
 *
 * Arguments: proxy, target, ca, tries, parallel.
 */
export const TLS_LOAD_SCRIPT = `import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
const [proxy, target, caFile, tries, parallel] = process.argv.slice(2);
const [proxyHost, proxyPort] = proxy.split(":");
const [host] = target.split(":");
const ca = fs.readFileSync(caFile, "utf8");
function attempt() {
  return new Promise((resolve) => {
    let stage = "connect";
    let settled = false;
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      done(stage + ": timeout");
      socket.destroy();
    }, 20000);
    const socket = net.connect({ host: proxyHost, port: Number(proxyPort) });
    socket.on("error", (error) => done(stage + ": " + (error.code || error.message)));
    socket.on("close", () => done(stage + ": closed"));
    socket.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
    let head = "";
    const onHead = (chunk) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\\r\\n\\r\\n");
      if (end < 0) return;
      socket.off("data", onHead);
      if (!head.startsWith("HTTP/1.1 200")) {
        done("tunnel: " + head.split("\\r\\n")[0]);
        socket.destroy();
        return;
      }
      stage = "handshake";
      const secure = tls.connect({ socket, ca, host, servername: net.isIP(host) ? undefined : host });
      secure.on("error", (error) => done(stage + ": " + (error.code || error.message)));
      secure.once("secureConnect", () => {
        stage = "answer";
        secure.write("GET / HTTP/1.1\\r\\nHost: " + target + "\\r\\nConnection: close\\r\\n\\r\\n");
      });
      let answer = "";
      secure.on("data", (data) => { answer += data.toString("latin1"); });
      secure.on("end", () => {
        secure.end();
        done(answer.startsWith("HTTP/1.1 200") && answer.endsWith("ok") ? "200" : stage + ": " + JSON.stringify(answer.slice(0, 40)));
      });
    };
    socket.on("data", onHead);
  });
}
const outcomes = {};
const failures = [];
let next = 0;
await Promise.all(Array.from({ length: Number(parallel) }, async () => {
  while (next < Number(tries)) {
    next += 1;
    const outcome = await attempt();
    outcomes[outcome] = (outcomes[outcome] || 0) + 1;
    if (outcome !== "200" && failures.length < 10) failures.push(outcome);
  }
}));
console.log(JSON.stringify({ outcomes, failures }));
`;
