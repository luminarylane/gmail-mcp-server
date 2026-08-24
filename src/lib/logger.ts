import pino from "pino";

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  formatters: {
    level: (label: string) => ({ level: label }),
  },
  base: {
    service: "gmail-mcp-server",
    environment: process.env.NODE_ENV || "development",
  },
  redact: {
    paths: [
      "*.password",
      "*.token",
      "*.apiKey",
      "*.secret",
      "*.accessToken",
      "*.refreshToken",
      "*.client_secret",
    ],
    censor: "[REDACTED]",
  },
});

export default logger;
