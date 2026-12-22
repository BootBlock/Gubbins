/**
 * Env-driven bridge configuration (Phase HA-3).
 *
 * The HTTP server (`server.ts`) and snapshot watcher (`watcher.ts`) are configured
 * entirely from the environment so **no secret or local path is ever committed**: the
 * snapshot path and the outbound credentials live in a git-ignored `.env` (see `.env.example`
 * for the placeholder shape), loaded at startup by `serve.mjs`.
 *
 * There is deliberately **no inbound bearer token here any more** (issue #79, plan §1.3).
 * Callers authenticate with per-user tokens minted in the app, which reach the bridge in the
 * synced snapshot and resolve to a user and their permissions — see `identity.ts`. Access is
 * therefore granted and revoked in the app, not by editing a `.env` and restarting.
 *
 * Pure and side-effect-free: it only reads the record handed to it (defaulting to
 * `process.env`) and never touches disk or the network — so it is trivially testable.
 *
 *   ITEMGUBBINS_SNAPSHOT_PATH         (required) — absolute path to the synced itemgubbins-sync.json.
 *   ITEMGUBBINS_BRIDGE_HOST           (optional) — bind address; defaults to 127.0.0.1 (local).
 *   ITEMGUBBINS_BRIDGE_PORT           (optional) — TCP port; defaults to 8787.
 *   ITEMGUBBINS_BRIDGE_RATE_CAPACITY  (optional) — per-IP burst; defaults to 60. 0 disables.
 *   ITEMGUBBINS_BRIDGE_RATE_REFILL    (optional) — per-IP sustained req/sec; defaults to 1.
 *   ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS (optional) — comma-separated browser origins allowed to read a
 *                                  response cross-origin (CORS). Defaults to the hosted app origin;
 *                                  loopback (a dev server) is always allowed on top. Set to your
 *                                  own app's origin to use "push to bridge" from a self-hosted PWA,
 *                                  or to `*` to restore the old permissive wildcard.
 *   ITEMGUBBINS_BRIDGE_MDNS           (optional) — advertise over mDNS for HA auto-discovery;
 *                                  off by default, and auto-skipped on a loopback bind.
 *   ITEMGUBBINS_BRIDGE_MDNS_NAME      (optional) — service instance name in the advertisement.
 *   ITEMGUBBINS_BRIDGE_ID             (optional) — pin this bridge's stable identity (reported by
 *                                  /health, advertised over mDNS). Normally left unset: the bridge
 *                                  mints one on first start and remembers it. Not a secret.
 *   ITEMGUBBINS_BRIDGE_ID_FILE        (optional) — where that minted id is remembered; defaults to
 *                                  `bridge-id` in the working directory.
 *   ITEMGUBBINS_BRIDGE_ALLOW_WRITES   (optional) — opt into the limited write endpoints (adjust a
 *                                  quantity or gauge, check an item out and back in, move stock
 *                                  between locations). OFF by default; the bridge is read-only
 *                                  unless this or _ALLOW_PUSH is set.
 *   ITEMGUBBINS_BRIDGE_ALLOW_PUSH     (optional) — opt into the snapshot-ingest endpoint (the PWA
 *                                  "push to bridge"). OFF by default. A separate opt-in from
 *                                  writes, but a STRICTLY WIDER privilege: it merges an
 *                                  attacker-controllable snapshot into the whole served dataset,
 *                                  not a single bounded stock delta — treat it as at least as
 *                                  sensitive as writes.
 *   ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES (optional) — hard cap on a pushed snapshot's size in bytes;
 *                                  defaults to {@link DEFAULT_MAX_PUSH_BYTES} (64 MiB).
 *   ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES (optional) — consecutive failed snapshot reloads before
 *                                  /health reports the served data as stale (`ok: false`);
 *                                  defaults to 3. `0` disables the verdict (counters still shown).
 *   ITEMGUBBINS_BRIDGE_EVENTS         (optional) — enable the read-only SSE event stream at
 *                                  GET /api/v1/events. Off by default; implied by _WEBHOOKS.
 *   ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS  (optional) — also emit the READ-triggered `lookup.resolved`
 *                                  event when a "where is X?" lookup resolves. Off by default and
 *                                  deliberately NOT implied by _EVENTS: it publishes what someone
 *                                  searched for, so it is its own explicit choice.
 *   ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS_DEBOUNCE_MS (optional) — window (ms) in which repeated equivalent
 *                                  lookups emit once; defaults to 3000, clamped to [0, 600000].
 *   ITEMGUBBINS_BRIDGE_WEBHOOKS       (optional) — enable opt-in signed outbound webhooks. Off by
 *                                  default; also lights up the event stream (shared pipeline).
 *   ITEMGUBBINS_BRIDGE_WEBHOOKS_FILE  (optional) — path to the git-ignored JSON webhook-target list
 *                                  (default `webhooks.json`); the target SECRETS live only here.
 *   ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS (optional) — inline JSON target list (wins over the file);
 *                                  carries secrets, so keep it in the git-ignored .env only.
 *   ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS (optional) — inline JSON { "name": "secret" } map resolving the
 *                                  `secret_ref` an app-configured subscription may name; merged over
 *                                  any "secrets" block in the targets file. .env only, never logged.
 *   ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE (optional) — allow webhook delivery to loopback,
 *                                  link-local, private and cloud-metadata addresses. OFF by default:
 *                                  a webhook URL is user-supplied and the bridge sits on the LAN, so
 *                                  this is the feature's primary SSRF control (plan §6.2).
 *   ITEMGUBBINS_BRIDGE_MQTT           (optional) — connect OUT to an MQTT broker and publish inventory
 *                                  state + the EI-1 events. Off by default (outbound-only; no port).
 *   ITEMGUBBINS_BRIDGE_MQTT_URL       (required when MQTT on) — mqtt:// or mqtts:// broker URL.
 *   ITEMGUBBINS_BRIDGE_MQTT_USERNAME  (optional) — broker username; in .env only.
 *   ITEMGUBBINS_BRIDGE_MQTT_PASSWORD  (optional) — broker password; in .env only, never logged.
 *   ITEMGUBBINS_BRIDGE_MQTT_PREFIX    (optional) — topic prefix (default `itemgubbins`).
 *   ITEMGUBBINS_BRIDGE_MQTT_CLIENT_ID (optional) — MQTT client id (default `itemgubbins-bridge`).
 *   ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY (optional) — also emit Home Assistant MQTT-discovery configs so
 *                                  HA auto-creates entities with no custom component. Off by default.
 *   ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY_PREFIX (optional) — HA discovery prefix (default `homeassistant`).
 *   ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE (optional) — where the bridge remembers which retained topics it
 *                                  published, so a location deleted while it was stopped is still
 *                                  cleared off the broker; defaults to `mqtt-retained.json` in the
 *                                  working directory.
 *   ITEMGUBBINS_BRIDGE_HA            (optional) — opt into reading Home Assistant entity state (the
 *                                 "count by weight" scale reading). Off by default; outbound-only.
 *   ITEMGUBBINS_BRIDGE_HA_URL        (required when HA on, unless _HA_DISCOVERY finds one) — base URL
 *                                 of the Home Assistant instance.
 *   ITEMGUBBINS_BRIDGE_HA_TOKEN      (required when HA on) — long-lived access token; .env only.
 *   ITEMGUBBINS_BRIDGE_HA_DISCOVERY  (optional) — find Home Assistant on the LAN over mDNS and use it
 *                                 as the default when _HA_URL is unset. Off by default; an explicit
 *                                 _HA_URL always wins. Supplies an address only — never a token.
 */
import { DEFAULT_RATE_CAPACITY, DEFAULT_RATE_REFILL_PER_SEC, type RateLimiterOptions } from './rate-limit.ts';
import { parseAllowedOrigins, type AllowedOrigins } from './cors.ts';
import { DEFAULT_LOOKUP_DEBOUNCE_MS, MAX_LOOKUP_DEBOUNCE_MS } from './events/lookup.ts';
import { DEFAULT_STALE_AFTER_FAILURES } from './snapshot-health.ts';
import { MAX_BRIDGE_ID_LENGTH, parseBridgeId } from './bridge-id.ts';

/** Default bind address: loopback only, so the bridge is **not** LAN-reachable unless
 * the operator deliberately opts in via {@link LAN_HOST}. */
export const DEFAULT_HOST = '127.0.0.1';
/** Opt-in "expose on every interface" bind address — a deliberate LAN-exposure choice. */
export const LAN_HOST = '0.0.0.0';
/** Default TCP port when `ITEMGUBBINS_BRIDGE_PORT` is unset. */
export const DEFAULT_PORT = 8787;
/**
 * Default hard cap on a pushed snapshot's size (64 MiB). A full versioned-JSON snapshot of a
 * large vault — thousands of items plus their base-64 thumbnails — sits comfortably below this,
 * while the cap stops a runaway or hostile upload from filling the disk (e.g. an SD card on a
 * Pi/NAS) or the validation parse from exhausting memory. Tunable via
 * `ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES` (lower it on a constrained device). The body is streamed to a
 * temp file as it arrives, so a body larger than this is rejected before it is all on disk.
 */
export const DEFAULT_MAX_PUSH_BYTES = 64 * 1024 * 1024;

/** A resolved, validated bridge configuration. */
export interface BridgeConfig {
  /** Bind address. {@link DEFAULT_HOST} (loopback) unless explicitly overridden. */
  readonly host: string;
  /** TCP port in `[1, 65535]`. */
  readonly port: number;
  /** Absolute path to the synced `itemgubbins-sync.json` snapshot the watcher reads. */
  readonly snapshotPath: string;
  /**
   * Per-IP rate-limit settings, or `null` when explicitly disabled
   * (`ITEMGUBBINS_BRIDGE_RATE_CAPACITY=0`) to defer entirely to the LAN/firewall.
   */
  readonly rateLimit: RateLimiterOptions | null;
  /**
   * Which browser origins may read a bridge response cross-origin (`ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS`,
   * issue #182). Defaults to the hosted app origin (loopback is always allowed on top); an operator
   * can list their own PWA origin(s) or `*` to restore the old permissive wildcard. Only browsers
   * are affected — a non-browser client (Home Assistant, a scrape, `curl`) sends no `Origin` and is
   * unaffected. See `cors.ts`.
   */
  readonly allowedOrigins: AllowedOrigins;
  /**
   * Whether the operator opted into mDNS / zeroconf advertising (`ITEMGUBBINS_BRIDGE_MDNS=on`).
   * Off by default. Even when on, advertising is auto-skipped on a loopback bind (it would
   * be pointless) — see `resolveMdnsPlan` in `mdns/records.ts`. Carries no secret.
   */
  readonly mdns: boolean;
  /** Optional service instance name for the advertisement (`ITEMGUBBINS_BRIDGE_MDNS_NAME`). */
  readonly mdnsInstanceName: string | undefined;
  /**
   * An operator-pinned stable identity for this bridge (`ITEMGUBBINS_BRIDGE_ID`), or `undefined` to let
   * the bridge mint and remember one itself (the ordinary case — see `bridge-id.ts`).
   *
   * **Not a secret.** It says *which* bridge a consumer is talking to and authorises nothing; it is
   * reported by `/health` and advertised in the mDNS TXT record so that a consumer can follow this
   * bridge across an address change instead of mistaking it for a new one (issue #672).
   */
  readonly bridgeId: string | undefined;
  /**
   * Where the self-minted identity is remembered (`ITEMGUBBINS_BRIDGE_ID_FILE`); `undefined` falls back
   * to {@link DEFAULT_BRIDGE_ID_FILE} in the working directory. Point it at a mounted path when the
   * bridge runs in a container that is recreated rather than restarted.
   */
  readonly bridgeIdFile: string | undefined;
  /**
   * Whether the operator opted into the limited write endpoints (`ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on`).
   * **Off by default** — the bridge is read-only unless this **or {@link allowPush}** is set. When
   * on, a small fixed set of POST endpoints becomes available (same bearer token + rate limit):
   * adjust a quantity or gauge, check an item out and back in, move stock between locations. Each
   * write round-trips through the app's own mutation + the §7.3 sync merge, never a bespoke SQL
   * write, and each is **bounded to one named item** and recorded in that item's history. Bounded
   * is not the same as inert: a check-out opens a loan (and, given a name that matches nobody,
   * creates the contact it is lent to) rather than only moving a number.
   */
  readonly allowWrites: boolean;
  /**
   * Whether the operator opted into the snapshot-ingest endpoint (`ITEMGUBBINS_BRIDGE_ALLOW_PUSH=on`)
   * — the PWA "push to bridge". **Off by default**, and a **separate opt-in from
   * {@link allowWrites}** — but *not* a lesser one. It is a **strictly wider privilege**: a write
   * applies one surgical, bounded stock delta, whereas a push merges a caller-supplied snapshot
   * into the **whole served dataset** through the app's §7.3 reconcile (LWW / Delta-CRDT +
   * tombstones), so a token holder can reshape *any* row — items, locations, even users and their
   * permissions. Enabling push therefore trusts the caller at least as much as enabling writes;
   * they are orthogonal *switches*, not orthogonal *risk levels*. When on, `POST /api/v1/snapshot`
   * accepts the same versioned backup JSON the watcher reads and rewrites the served snapshot
   * atomically (same bearer token + rate limit).
   */
  readonly allowPush: boolean;
  /** Hard cap (bytes) on a pushed snapshot body. Defaults to {@link DEFAULT_MAX_PUSH_BYTES}. */
  readonly maxPushBytes: number;
  /**
   * Consecutive failed snapshot reloads before `/health` stops claiming the served data is
   * current (`ok: false` plus the failure counters). Defaults to
   * {@link DEFAULT_STALE_AFTER_FAILURES}; `0` disables the verdict without hiding the counters.
   *
   * A failed reload deliberately keeps the last good snapshot live, so this is what stops the
   * bridge from silently serving inventory it knows is out of date.
   */
  readonly staleAfterFailures: number;
  /**
   * Whether the operator opted into the read-only **event stream** (`ITEMGUBBINS_BRIDGE_EVENTS=on`)
   * — the EI-1 `GET /api/v1/events` SSE feed. **Off by default.** Also implied by {@link webhooks}
   * (webhook delivery reuses the same event pipeline, so enabling webhooks lights up the stream
   * too). When neither is on, `GET /api/v1/events` is a `404`. Read-only; carries no secret.
   */
  readonly events: boolean;
  /**
   * Whether the operator opted into the **read-triggered lookup event**
   * (`ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on`) — one `lookup.resolved` event each time a "where is X?"
   * lookup resolves, carrying the query and the matched item/location ids.
   *
   * **Off by default, and deliberately NOT implied by {@link events}** (unlike the way webhooks
   * imply the stream). Every other event describes an inventory *change* the operator already
   * chose to publish; this one publishes *what somebody searched for*, which is a privacy step
   * beyond publishing state — so it is an explicit, separate opt-in rather than something that
   * arrives as a side effect of turning the event stream on. It needs a sink to reach (the SSE
   * stream, webhooks or MQTT); with none configured it is inert.
   */
  readonly lookupEvents: boolean;
  /**
   * Debounce window in milliseconds for {@link lookupEvents}: repeated *equivalent* lookups (the
   * same normalised query resolving to the same items in the same locations) inside the window
   * emit once. Defaults to 3000 and is clamped to `[0, 600000]`; `0` disables debouncing.
   */
  readonly lookupEventsDebounceMs: number;
  /**
   * Whether the operator opted into **outbound webhooks** (`ITEMGUBBINS_BRIDGE_WEBHOOKS=on`).
   * **Off by default.** When on, each event is POSTed (HMAC-signed) to every configured target;
   * the targets + their secrets come from {@link webhooksFile} or {@link webhooksInline}, never
   * from a committed file. Read-only w.r.t. inventory (a webhook never mutates data).
   */
  readonly webhooks: boolean;
  /**
   * Path to the git-ignored JSON file listing the webhook targets (`ITEMGUBBINS_BRIDGE_WEBHOOKS_FILE`);
   * `undefined` falls back to `webhooks.json` in the working directory. Only read when
   * {@link webhooks} is on. The **secrets live only in this file** (or {@link webhooksInline}).
   */
  readonly webhooksFile: string | undefined;
  /**
   * Inline JSON webhook-target list (`ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS`), for operators who prefer
   * env-only config; when set it wins over {@link webhooksFile}. Carries the target secrets, so it
   * belongs in the git-ignored `.env` only.
   */
  readonly webhooksInline: string | undefined;
  /**
   * Inline JSON map of named bridge-side webhook secrets (`ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS`),
   * resolving the `secret_ref` an app-configured subscription may carry. Merged over any
   * `"secrets"` block in {@link webhooksFile}, so an operator may use either.
   *
   * This is the **recommended** way to sign an app-configured webhook (plan §6.1): the value stays
   * here and never enters the database, so it never reaches the sync artefact — which by design
   * sits on a NAS or in a cloud drive — or any backup. `.env` only, and never logged.
   */
  readonly webhooksSecretsInline: string | undefined;
  /**
   * Whether the operator opted into delivering webhooks to **private / loopback / link-local /
   * cloud-metadata** destinations (`ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE=on`). **Off by default.**
   *
   * A webhook URL is user-supplied and arrives over sync, and the bridge is the one component that
   * sits on the LAN and can reach what a browser cannot — a router's admin page, a printer, a cloud
   * instance's metadata service. With direct-from-browser delivery dropped (§6.3) every delivery
   * leaves from the bridge, which makes this the feature's primary security control (§6.2) rather
   * than a footnote.
   *
   * Turning it on is entirely legitimate — webhooking your own Home Assistant on `192.168.1.x` is
   * a normal thing to want — which is exactly why it is a deliberate, logged opt-in in keeping with
   * the bridge's posture for everything else with reach.
   */
  readonly webhooksAllowPrivate: boolean;
  /**
   * Whether the operator opted into **outbound MQTT publishing** (`ITEMGUBBINS_BRIDGE_MQTT=on`).
   * **Off by default.** When on, the bridge connects OUT to {@link mqttUrl} (an MQTT *client* — no
   * inbound port) and publishes retained inventory state + the EI-1 events. Implies the event
   * pipeline (like {@link webhooks}) so events reach the broker even without the SSE stream.
   */
  readonly mqtt: boolean;
  /** The broker URL (`mqtt://` / `mqtts://`). Required (non-empty) when {@link mqtt} is on. */
  readonly mqttUrl: string | undefined;
  /** Optional broker username (`ITEMGUBBINS_BRIDGE_MQTT_USERNAME`); `.env` only. */
  readonly mqttUsername: string | undefined;
  /** Optional broker password (`ITEMGUBBINS_BRIDGE_MQTT_PASSWORD`); `.env` only, never logged. */
  readonly mqttPassword: string | undefined;
  /** Topic prefix every published topic hangs under (`ITEMGUBBINS_BRIDGE_MQTT_PREFIX`, default `itemgubbins`). */
  readonly mqttPrefix: string;
  /** MQTT client id (`ITEMGUBBINS_BRIDGE_MQTT_CLIENT_ID`, default `itemgubbins-bridge`). */
  readonly mqttClientId: string;
  /**
   * Whether to also emit Home Assistant MQTT-discovery configs (`ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY=on`)
   * so HA auto-creates entities with no custom component. Off by default; only meaningful when
   * {@link mqtt} is on.
   */
  readonly mqttDiscovery: boolean;
  /** HA discovery prefix (`ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY_PREFIX`, default `homeassistant`). */
  readonly mqttDiscoveryPrefix: string;
  /**
   * Where the bridge remembers which retained topics it published (`ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE`);
   * `undefined` falls back to {@link DEFAULT_MQTT_STATE_FILE} in the working directory. Point it at a
   * mounted path when the bridge runs in a container that is recreated rather than restarted —
   * without the file, a location deleted while the bridge was stopped keeps its retained state topic
   * and its Home Assistant entity for good (issue #565).
   *
   * **Not a secret**: it holds location ids and topic prefixes, values already on the wire.
   */
  readonly mqttStateFile: string | undefined;
  /**
   * Whether the operator opted into **reading Home Assistant entity state** (`ITEMGUBBINS_BRIDGE_HA=on`)
   * — the inbound path that lets "count by weight" pull a live reading off a scale entity.
   * **Off by default.** Like MQTT this is an *outbound client* (the bridge calls HA; no new inbound
   * port), and it is read-only with respect to Home Assistant: the bridge can list entity states and
   * read one, and cannot call a service. When off, the `/api/v1/scale/*` endpoints are a `404`.
   */
  readonly homeAssistant: boolean;
  /**
   * Base URL of the Home Assistant instance. Required (non-empty) when {@link homeAssistant} is on,
   * unless {@link homeAssistantDiscovery} is on — in which case it may be left unset and filled in
   * from the LAN at startup. An explicit value here always wins over a discovered one.
   */
  readonly homeAssistantUrl: string | undefined;
  /**
   * Whether the operator opted into **discovering** Home Assistant over mDNS
   * (`ITEMGUBBINS_BRIDGE_HA_DISCOVERY=on`), so {@link homeAssistantUrl} does not have to be typed by
   * hand. **Off by default**, like everything else that touches the network. It is a convenience
   * only: discovery supplies an *address*, never a credential — the operator's own access token is
   * still required, and Home Assistant access stays read-only however the address was found.
   */
  readonly homeAssistantDiscovery: boolean;
  /**
   * Home Assistant long-lived access token (`ITEMGUBBINS_BRIDGE_HA_TOKEN`). Required when
   * {@link homeAssistant} is on. `.env` only — never logged, and never forwarded to the PWA.
   */
  readonly homeAssistantToken: string | undefined;
}

/** The subset of the environment we read; `process.env`-shaped for easy injection in tests. */
export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Resolve the bridge configuration from the environment. Throws a clear, secret-free
 * error when a required value is missing or a port is out of range, so a misconfigured
 * deployment fails loudly at startup rather than serving unauthenticated.
 */
export function loadConfig(env: Env = process.env): BridgeConfig {
  const snapshotPath = loadSnapshotPath(env);

  const host = (env.ITEMGUBBINS_BRIDGE_HOST ?? '').trim() || DEFAULT_HOST;
  const port = parsePort(env.ITEMGUBBINS_BRIDGE_PORT);
  const rateLimit = parseRateLimit(env);
  const allowedOrigins = parseAllowedOrigins(env.ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS);
  const mdns = parseBool(env.ITEMGUBBINS_BRIDGE_MDNS, false, 'ITEMGUBBINS_BRIDGE_MDNS');
  const mdnsInstanceName = (env.ITEMGUBBINS_BRIDGE_MDNS_NAME ?? '').trim() || undefined;
  const bridgeId = loadBridgeIdOverride(env);
  const bridgeIdFile = (env.ITEMGUBBINS_BRIDGE_ID_FILE ?? '').trim() || undefined;
  const allowWrites = parseBool(
    env.ITEMGUBBINS_BRIDGE_ALLOW_WRITES,
    false,
    'ITEMGUBBINS_BRIDGE_ALLOW_WRITES',
  );
  const allowPush = parseBool(env.ITEMGUBBINS_BRIDGE_ALLOW_PUSH, false, 'ITEMGUBBINS_BRIDGE_ALLOW_PUSH');
  const webhooks = parseBool(env.ITEMGUBBINS_BRIDGE_WEBHOOKS, false, 'ITEMGUBBINS_BRIDGE_WEBHOOKS');
  // The event stream is on when explicitly enabled OR implied by webhooks (they share the pipeline).
  const events = parseBool(env.ITEMGUBBINS_BRIDGE_EVENTS, false, 'ITEMGUBBINS_BRIDGE_EVENTS') || webhooks;
  // Deliberately NOT `|| events`: a lookup event reveals what someone searched for, so enabling the
  // event stream must never turn it on as a side effect. It is its own explicit choice.
  const lookupEvents = parseBool(
    env.ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS,
    false,
    'ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS',
  );
  const lookupEventsDebounceMs = Math.min(
    MAX_LOOKUP_DEBOUNCE_MS,
    Math.floor(
      parsePositive(
        env.ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS_DEBOUNCE_MS,
        DEFAULT_LOOKUP_DEBOUNCE_MS,
        'ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS_DEBOUNCE_MS',
        { allowZero: true },
      ),
    ),
  );
  // How many consecutive failed reloads before `/health` admits the data is stale. `0` opts out
  // of the verdict entirely — the counters are still reported, `ok` just never flips for it.
  const staleAfterFailures = loadStaleAfterFailures(env);
  const webhooksFile = (env.ITEMGUBBINS_BRIDGE_WEBHOOKS_FILE ?? '').trim() || undefined;
  const webhooksInline = (env.ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS ?? '').trim() || undefined;
  const webhooksSecretsInline = (env.ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS ?? '').trim() || undefined;
  const webhooksAllowPrivate = parseBool(
    env.ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE,
    false,
    'ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE',
  );

  const mqtt = parseBool(env.ITEMGUBBINS_BRIDGE_MQTT, false, 'ITEMGUBBINS_BRIDGE_MQTT');
  const mqttUrl = (env.ITEMGUBBINS_BRIDGE_MQTT_URL ?? '').trim() || undefined;
  if (mqtt && mqttUrl === undefined) {
    throw new Error(
      'ITEMGUBBINS_BRIDGE_MQTT is on but ITEMGUBBINS_BRIDGE_MQTT_URL is unset (set it in .env).',
    );
  }
  const mqttUsername = (env.ITEMGUBBINS_BRIDGE_MQTT_USERNAME ?? '').trim() || undefined;
  // Password is intentionally NOT trimmed (a leading/trailing space could be significant); only a
  // truly empty value becomes undefined.
  const mqttPassword =
    env.ITEMGUBBINS_BRIDGE_MQTT_PASSWORD !== undefined && env.ITEMGUBBINS_BRIDGE_MQTT_PASSWORD.length > 0
      ? env.ITEMGUBBINS_BRIDGE_MQTT_PASSWORD
      : undefined;
  const mqttPrefix = (env.ITEMGUBBINS_BRIDGE_MQTT_PREFIX ?? '').trim() || 'itemgubbins';
  const mqttClientId = (env.ITEMGUBBINS_BRIDGE_MQTT_CLIENT_ID ?? '').trim() || 'itemgubbins-bridge';
  const mqttDiscovery = parseBool(
    env.ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY,
    false,
    'ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY',
  );
  const mqttDiscoveryPrefix = (env.ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY_PREFIX ?? '').trim() || 'homeassistant';
  const mqttStateFile = (env.ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE ?? '').trim() || undefined;
  const homeAssistant = parseBool(env.ITEMGUBBINS_BRIDGE_HA, false, 'ITEMGUBBINS_BRIDGE_HA');
  const homeAssistantUrl = (env.ITEMGUBBINS_BRIDGE_HA_URL ?? '').trim() || undefined;
  const homeAssistantToken = (env.ITEMGUBBINS_BRIDGE_HA_TOKEN ?? '').trim() || undefined;
  const homeAssistantDiscovery = parseBool(
    env.ITEMGUBBINS_BRIDGE_HA_DISCOVERY,
    false,
    'ITEMGUBBINS_BRIDGE_HA_DISCOVERY',
  );
  // Discovery can fill the URL in at startup, so an unset URL is only an error without it. It
  // stays a startup failure either way if nothing answers — this just moves *when* we can tell.
  if (homeAssistant && homeAssistantUrl === undefined && !homeAssistantDiscovery) {
    throw new Error(
      'ITEMGUBBINS_BRIDGE_HA is on but ITEMGUBBINS_BRIDGE_HA_URL is unset (set it in .env, or set ' +
        'ITEMGUBBINS_BRIDGE_HA_DISCOVERY=on to find Home Assistant on the LAN).',
    );
  }
  if (homeAssistant && homeAssistantToken === undefined) {
    throw new Error('ITEMGUBBINS_BRIDGE_HA is on but ITEMGUBBINS_BRIDGE_HA_TOKEN is unset (set it in .env).');
  }
  if (homeAssistantUrl !== undefined && !/^https?:\/\//i.test(homeAssistantUrl)) {
    throw new Error('ITEMGUBBINS_BRIDGE_HA_URL must start with http:// or https://.');
  }

  const maxPushBytes = Math.floor(
    parsePositive(
      env.ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES,
      DEFAULT_MAX_PUSH_BYTES,
      'ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES',
      {
        allowZero: false,
      },
    ),
  );

  return {
    host,
    port,
    snapshotPath,
    rateLimit,
    allowedOrigins,
    mdns,
    mdnsInstanceName,
    bridgeId,
    bridgeIdFile,
    allowWrites,
    allowPush,
    maxPushBytes,
    staleAfterFailures,
    events,
    lookupEvents,
    lookupEventsDebounceMs,
    webhooks,
    webhooksFile,
    webhooksInline,
    webhooksSecretsInline,
    webhooksAllowPrivate,
    mqtt,
    mqttUrl,
    mqttUsername,
    mqttPassword,
    mqttPrefix,
    mqttClientId,
    mqttDiscovery,
    mqttDiscoveryPrefix,
    mqttStateFile,
    homeAssistant,
    homeAssistantUrl,
    homeAssistantToken,
    homeAssistantDiscovery,
  };
}

/**
 * Resolve the required `ITEMGUBBINS_SNAPSHOT_PATH`, throwing a clear, secret-free error when it
 * is missing. Shared by {@link loadConfig} (the HTTP server) and the MCP stdio server, which
 * needs *only* the snapshot path — its transport is the local process's own stdio, so it
 * carries no network bearer token.
 */
export function loadSnapshotPath(env: Env = process.env): string {
  const snapshotPath = (env.ITEMGUBBINS_SNAPSHOT_PATH ?? '').trim();
  if (snapshotPath.length === 0) {
    throw new Error(
      'ITEMGUBBINS_SNAPSHOT_PATH is required (the absolute path to your synced itemgubbins-sync.json).',
    );
  }
  return snapshotPath;
}

/**
 * Resolve the `ITEMGUBBINS_BRIDGE_ALLOW_WRITES` opt-in on its own, using the *same* parsing as
 * {@link loadConfig}. Shared by the MCP stdio server, which needs this one flag but none of the
 * HTTP config around it (it has no port, host or bearer token to resolve).
 */
export function loadAllowWrites(env: Env = process.env): boolean {
  return parseBool(env.ITEMGUBBINS_BRIDGE_ALLOW_WRITES, false, 'ITEMGUBBINS_BRIDGE_ALLOW_WRITES');
}

/**
 * Resolve the `ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES` threshold on its own, using the *same* parsing
 * as {@link loadConfig}. Shared with the MCP stdio server (issue #394), so the staleness verdict an
 * assistant sees caveated on its tool results trips at exactly the same point `/health` flips `ok`.
 * `0` opts out of the verdict entirely, matching the HTTP surface.
 */
export function loadStaleAfterFailures(env: Env = process.env): number {
  return Math.floor(
    parsePositive(
      env.ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES,
      DEFAULT_STALE_AFTER_FAILURES,
      'ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES',
      { allowZero: true },
    ),
  );
}

/**
 * Resolve the optional `ITEMGUBBINS_BRIDGE_ID` override, throwing on a value that could not be used.
 *
 * A rejected value fails startup rather than being silently ignored: an operator who pinned an
 * identity did so because a consumer depends on it, and quietly falling back to a different one
 * would present the bridge as a *different* bridge — the exact confusion the id exists to prevent.
 * Echoing the value back is safe; it is an identifier, not a credential.
 */
function loadBridgeIdOverride(env: Env): string | undefined {
  const raw = (env.ITEMGUBBINS_BRIDGE_ID ?? '').trim();
  if (raw.length === 0) return undefined;

  const parsed = parseBridgeId(raw);
  if (parsed === undefined) {
    throw new Error(
      `ITEMGUBBINS_BRIDGE_ID must be 1–${MAX_BRIDGE_ID_LENGTH} characters of A–Z, a–z, 0–9, ` +
        `dot, dash, underscore or colon; got "${raw}".`,
    );
  }
  return parsed;
}

/** Whether `host` exposes the bridge beyond loopback (a deliberate, documented choice). */
export function isLanExposed(host: string): boolean {
  return host !== DEFAULT_HOST && host !== 'localhost' && host !== '::1';
}

/**
 * Resolve the per-IP rate-limit settings. Capacity `0` disables the limiter entirely
 * (returns `null`); otherwise both values default to the {@link createRateLimiter}
 * defaults and are validated as positive numbers.
 */
function parseRateLimit(env: Env): RateLimiterOptions | null {
  const capacity = parsePositive(
    env.ITEMGUBBINS_BRIDGE_RATE_CAPACITY,
    DEFAULT_RATE_CAPACITY,
    'ITEMGUBBINS_BRIDGE_RATE_CAPACITY',
    { allowZero: true },
  );
  if (capacity === 0) return null;

  const refillPerSec = parsePositive(
    env.ITEMGUBBINS_BRIDGE_RATE_REFILL,
    DEFAULT_RATE_REFILL_PER_SEC,
    'ITEMGUBBINS_BRIDGE_RATE_REFILL',
    { allowZero: false },
  );
  return { capacity, refillPerSec };
}

/** Parse an optional positive number, defaulting when blank and throwing on garbage. */
function parsePositive(
  raw: string | undefined,
  fallback: number,
  name: string,
  { allowZero }: { allowZero: boolean },
): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return fallback;

  const value = Number(trimmed);
  const floor = allowZero ? 0 : Number.EPSILON;
  if (!Number.isFinite(value) || value < floor) {
    throw new Error(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} number; got "${trimmed}".`);
  }
  return value;
}

/**
 * Parse an on/off-style boolean env var. Accepts `on`/`true`/`1`/`yes` (case-insensitive)
 * as true and `off`/`false`/`0`/`no`/blank as false; anything else throws so a typo fails
 * loudly rather than silently leaving a feature off.
 */
function parseBool(raw: string | undefined, fallback: boolean, name: string): boolean {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (trimmed.length === 0) return fallback;
  if (['on', 'true', '1', 'yes'].includes(trimmed)) return true;
  if (['off', 'false', '0', 'no'].includes(trimmed)) return false;
  throw new Error(`${name} must be on/off (got "${trimmed}").`);
}

/** Parse and range-check the port, defaulting to {@link DEFAULT_PORT} when unset/blank. */
function parsePort(raw: string | undefined): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return DEFAULT_PORT;

  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ITEMGUBBINS_BRIDGE_PORT must be an integer in [1, 65535]; got "${trimmed}".`);
  }
  return port;
}
