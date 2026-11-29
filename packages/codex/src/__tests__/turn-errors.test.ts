import { expect, it } from "vitest";
import { classifyTurnError } from "../adapter.js";

it("retries provider routing discovery after a restart only before any work", () => {
  const error = {
    message:
      "Error running remote compact task: workspace routing discovery failed",
    codexErrorInfo: "other",
  };
  expect(classifyTurnError(error, { workStarted: false })).toEqual({
    message: error.message,
    kind: "unavailable",
    retrySafe: true,
  });
  expect(classifyTurnError(error, { workStarted: true })).toEqual({
    message: error.message,
    kind: "unavailable",
  });
  expect(
    classifyTurnError(
      { message: "thread abc already has an active writer" },
      { workStarted: false },
    ),
  ).toEqual({ message: "thread abc already has an active writer" });
});

it.each([
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
])("explains %s as a limit the provider set", (codexErrorInfo) => {
  const error = {
    message: "Your API organization has reached its spend limit.",
    codexErrorInfo,
  };
  expect(classifyTurnError(error, { workStarted: false })).toEqual({
    message: error.message,
    kind: "rate_limit",
    retrySafe: true,
  });
  expect(classifyTurnError(error, { workStarted: true })).toEqual({
    message: error.message,
    kind: "rate_limit",
  });
});
