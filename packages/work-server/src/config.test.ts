import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { workServerConfigFromEnv } from "./config.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "work-config-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it("reads the webhook body maximum and rejects values the server cannot honor", () => {
  const env = { WORK_DATA_DIR: dir };
  expect(workServerConfigFromEnv(env).webhookMaxBodyBytes).toBeUndefined();
  expect(
    workServerConfigFromEnv({ ...env, WORK_WEBHOOK_MAX_BYTES: "4194304" })
      .webhookMaxBodyBytes,
  ).toBe(4_194_304);
  for (const value of ["0", "1.5", "lots", String(64 * 1024 * 1024 + 1)]) {
    expect(() =>
      workServerConfigFromEnv({ ...env, WORK_WEBHOOK_MAX_BYTES: value }),
    ).toThrow("WORK_WEBHOOK_MAX_BYTES");
  }
});

it("reads sign-in configuration files into typed config (ADR 0183)", () => {
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  // No file configures local sign-in with default policies.
  expect(workServerConfigFromEnv({ WORK_DATA_DIR: dataDir }).auth).toEqual({
    local: { enabled: true },
    providers: [],
    sessions: { accessTokenMinutes: 15, idleDays: 14, maxDays: 30 },
    directory: { checkMinutes: 5, graceMinutes: 30 },
  });
  fs.writeFileSync(
    path.join(dataDir, "auth-config.json"),
    JSON.stringify({ local: { enabled: false } }),
  );
  expect(
    workServerConfigFromEnv({ WORK_DATA_DIR: dataDir }).auth?.local,
  ).toEqual({ enabled: false });
  const configured = path.join(dir, "sign-in.json");
  fs.writeFileSync(
    configured,
    JSON.stringify({ sessions: { idleDays: 14, maxDays: 7 } }),
  );
  expect(() =>
    workServerConfigFromEnv({
      WORK_DATA_DIR: dataDir,
      WORK_AUTH_CONFIG: configured,
    }),
  ).toThrow(configured);
});

it("reads trusted proxies and the sign-in limit switch", () => {
  const env = { WORK_DATA_DIR: dir };
  const defaults = workServerConfigFromEnv(env);
  expect(defaults.trustedProxies).toBeUndefined();
  expect(defaults.authRateLimit).toBeUndefined();
  const configured = workServerConfigFromEnv({
    ...env,
    WORK_TRUSTED_PROXIES: " 10.0.0.0/8, fd00::/8 ,",
    WORK_AUTH_RATE_LIMIT: "off",
  });
  expect(configured.trustedProxies).toEqual(["10.0.0.0/8", "fd00::/8"]);
  expect(configured.authRateLimit).toBe(false);
  expect(() =>
    workServerConfigFromEnv({ ...env, WORK_TRUSTED_PROXIES: "10.0.0.0/40" }),
  ).toThrow("WORK_TRUSTED_PROXIES");
  expect(() =>
    workServerConfigFromEnv({ ...env, WORK_AUTH_RATE_LIMIT: "false" }),
  ).toThrow("WORK_AUTH_RATE_LIMIT");
});

it("reads how long waiting work waits for its machine, and no machine classes, cloud token or worker image (ADR 0349)", () => {
  const env = { WORK_DATA_DIR: dir };
  expect(workServerConfigFromEnv(env).machineWaitMinutes).toBeUndefined();
  expect(
    workServerConfigFromEnv({ ...env, WORK_MACHINE_WAIT_MINUTES: " 45 " })
      .machineWaitMinutes,
  ).toBe(45);
  for (const invalid of ["0", "soon", "1.5", "2000"])
    expect(() =>
      workServerConfigFromEnv({ ...env, WORK_MACHINE_WAIT_MINUTES: invalid }),
    ).toThrow("WORK_MACHINE_WAIT_MINUTES");
  // Machines are the host's code: the variables that configured them are
  // read no more, so a file that is not there is never opened.
  const configured = workServerConfigFromEnv({
    ...env,
    WORK_MACHINES_CONFIG: path.join(dir, "missing.json"),
    WORK_HETZNER_TOKEN: "hcloud-token",
    WORK_WORKER_IMAGE: "registry.example.com/work:pinned",
  });
  expect(Object.keys(configured)).not.toEqual(
    expect.arrayContaining(["machines", "hetznerToken", "workerImage"]),
  );
});

it("reads the bucket for origins' Git bytes, on network Postgres only (ADR 0376)", () => {
  const env = {
    WORK_DATA_DIR: dir,
    DATABASE_URL: "postgres://work@db/work",
  };
  expect(workServerConfigFromEnv(env).originBucket).toBeUndefined();
  const bucket = {
    ...env,
    WORK_ORIGIN_BUCKET: "work-origins",
    WORK_ORIGIN_BUCKET_ENDPOINT: "https://account.r2.cloudflarestorage.com",
    WORK_ORIGIN_BUCKET_ACCESS_KEY_ID: "key",
    WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY: "secret",
  };
  expect(workServerConfigFromEnv(bucket).originBucket).toEqual({
    bucket: "work-origins",
    endpoint: "https://account.r2.cloudflarestorage.com",
    accessKeyId: "key",
    secretAccessKey: "secret",
  });
  expect(
    workServerConfigFromEnv({ ...bucket, WORK_ORIGIN_BUCKET_PATH_STYLE: "on" })
      .originBucket?.forcePathStyle,
  ).toBe(true);
  expect(() =>
    workServerConfigFromEnv({ ...bucket, DATABASE_URL: undefined }),
  ).toThrow("needs DATABASE_URL");
  expect(() =>
    workServerConfigFromEnv({
      ...bucket,
      WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY: undefined,
    }),
  ).toThrow("WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY");
  expect(() =>
    workServerConfigFromEnv({ ...env, WORK_ORIGIN_BUCKET_REGION: "auto" }),
  ).toThrow("without WORK_ORIGIN_BUCKET");
});
