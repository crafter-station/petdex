import {
  createOnRequestError,
  registerCrafterTelemetry,
} from "@crafter/telemetry/next";

export function register() {
  registerCrafterTelemetry({
    serviceName: process.env.VERCEL_PROJECT_NAME ?? "petdex",
  });
}

export const onRequestError = createOnRequestError({
  app: "petdex",
  repo: "crafter-station/petdex",
  release: process.env.VERCEL_GIT_COMMIT_SHA,
  ingestUrl: process.env.CRAFTER_TELEMETRY_INGEST_URL,
  ingestToken: process.env.CRAFTER_TELEMETRY_INGEST_TOKEN,
});
