/**
 * The secrets and variables that an operator sets, merged into the generated bindings of
 * `worker-configuration.d.ts`. All are optional: the Worker must answer safely without them.
 * docs/reference/configuration.md explains each one.
 */
declare namespace Cloudflare {
  interface Env {
    INGEST_TOKEN?: string
    READ_TOKEN?: string
    SIGNING_SECRETS?: string
    FACILITIES_JSON?: string
    MAX_BODY_BYTES?: string
    STRICT_REJECT?: string
    DEFAULT_MAX_EVENTS?: string
    DEFAULT_RETENTION_DAYS?: string
    ALLOW_CF_ACCESS_AUTH?: string
    CF_ACCESS_TEAM_DOMAIN?: string
    CF_ACCESS_AUD?: string
  }
}
