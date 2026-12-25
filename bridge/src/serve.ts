/**
 * Bridge entry point (Phase HA-3): wire config → watcher → HTTP server and listen.
 *
 * This is the runnable composition root. It is intentionally thin — the testable logic
 * lives in `config.ts`, `watcher.ts` and `server.ts`, each driven directly in-process by
 * the unit tests. Run it via the `serve.mjs` bootstrap (which registers the `@/` loader
 * and loads `.env`):
 *
 *   node bridge/serve.mjs
 *
 * Read-only throughout: the server only ever calls the HA-2 query core, whose SQL is the
 * parameterised `parseASTtoSQL`. Binds 127.0.0.1 by default; 0.0.0.0 LAN exposure is an
 * explicit, logged choice.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isLanExposed, loadConfig, type BridgeConfig, type Env } from './config.ts';
import {
  DEFAULT_BRIDGE_ID_FILE,
  parseBridgeId,
  resolveBridgeId,
  type ResolvedBridgeId,
} from './bridge-id.ts';
import { createBridgeServer } from './server.ts';
import { createRateLimiter } from './rate-limit.ts';
import { createWriteExecutor } from './write.ts';
import { ingestSnapshot } from './push.ts';
import { createSnapshotMutex } from './snapshot-io.ts';
import { detectSource, pushEnabledForSource, writesEnabledForSource } from './sqlite-source.ts';
import { createSnapshotWatcher, type SnapshotWatcher } from './watcher.ts';
import { summarizeSnapshotHealth } from './snapshot-health.ts';
import { BRIDGE_VERSION } from './version.ts';
import { createMdnsAdvertiser, type MdnsAdvertiser } from './mdns/advertise.ts';
import { pickAdvertisedAddress, resolveMdnsPlan, sanitizeHostLabel } from './mdns/records.ts';
import { discoverHomeAssistant } from './mdns/discover.ts';
import { resolveHaDiscoveryPlan } from './mdns/discovery.ts';
import { createHaClient, HaError, type HaClient } from './homeassistant/client.ts';
import { createScaleStreamHub } from './homeassistant/scale-stream.ts';
import { createEventPipeline, type EventSink } from './events/pipeline.ts';
import { createLookupObserver } from './events/lookup.ts';
import type { LookupObserver } from './query.ts';
import { createSseHub, type SseHub } from './events/sse.ts';
import { createWebhookDeliverer, parseWebhookTargets, type WebhookTarget } from './events/webhook.ts';
import {
  loadDatabaseWebhookTargets,
  parseWebhookSecrets,
  type WebhookSecrets,
} from './events/webhook-targets.ts';
import { createWebhookDeliveryLog, type WebhookDeliveryLog } from './events/webhook-log.ts';
import { createBlockedSubscriptionReporter } from './events/webhook-blocked.ts';
import { createWebhookTestFirer } from './events/webhook-test.ts';
import type { WebhookTestCapability } from './server.ts';
import { attachServerResilience, installProcessResilience, type ProcessResilience } from './resilience.ts';
import { errorDetail, errorMessage } from './errors.ts';
import { createMqttPublisher, type MqttPublisher } from './mqtt/publisher.ts';
import {
  DEFAULT_MQTT_STATE_FILE,
  parseRetainedLocations,
  serialiseRetainedLocations,
  type RetainedLocationsStore,
} from './mqtt/retained-locations.ts';
import { endpointLabel, parseMqttEndpoint, type MqttEndpoint } from './mqtt/client.ts';
import type { Server } from 'node:http';

export interface RunningBridge {
  readonly server: Server;
  readonly watcher: SnapshotWatcher;
  /** The mDNS advertiser, when LAN-exposed and opted in; otherwise `undefined`. */
  readonly mdns?: MdnsAdvertiser;
  /** The MQTT publisher, when `ITEMGUBBINS_BRIDGE_MQTT=on`; otherwise `undefined`. */
  readonly mqtt?: MqttPublisher;
}

/**
 * The process-wide fault handlers (issue #305), installed on first use and shared thereafter: the
 * server's own `'error'` listener counts into the same window as an uncaught exception, so "the
 * bridge is failing repeatedly" is judged once across every source rather than per-source.
 */
let processResilience: ProcessResilience | undefined;
function sharedResilience(): ProcessResilience {
  processResilience ??= installProcessResilience();
  return processResilience;
}

/** Load config, hydrate the first snapshot, and start listening. Resolves once bound. */
export async function startBridge(env: Env = process.env): Promise<RunningBridge> {
  // First, before anything that can start async work of its own: the watcher's file/socket
  // handles and the MQTT publisher's connection are both live well before `listen` is reached,
  // so installing these after binding would leave the whole startup window unguarded (#305).
  const { tracker, onExit } = sharedResilience();
  const config = loadConfig(env);
  // Resolved before anything is served or advertised: `/health` and the mDNS TXT record must report
  // the same identity, and it is what lets a consumer follow this bridge across an address change.
  const bridgeId = resolveBridgeIdentity(config);

  // EI-1 events / webhooks / SSE (opt-in). The stream + webhooks share one event pipeline: the
  // SSE hub and the webhook deliverer are just sinks. When neither is enabled, nothing is wired
  // and `GET /api/v1/events` is a 404 (the feature is invisible).
  const sinks: EventSink[] = [];
  const sseHub: SseHub | undefined = config.events ? createSseHub() : undefined;
  if (sseHub) sinks.push(sseHub);
  // Webhooks (issue #87 `W5`). Targets come from two merged sources: the operator's git-ignored
  // file/env config (EI-1, still supported) and the app's `webhooks` table, read out of the DB the
  // bridge already hydrates — so a subscription created in the PWA becomes live on the next sync
  // with no new config endpoint, token or auth surface. The deliverer is wired whenever webhooks
  // are on, even with no file targets, because the DB may supply them later.
  const webhookConfig = config.webhooks ? loadWebhookConfig(config) : { targets: [], secrets: {} };
  const webhookDeliveryLog: WebhookDeliveryLog | undefined = config.webhooks
    ? createWebhookDeliveryLog()
    : undefined;
  if (config.webhooks) {
    // Warnings are per-subscription and re-derived every generation, so they are de-duplicated —
    // otherwise one missing `secret_ref` would print on every hydration for as long as the bridge runs.
    const reported = new Set<string>();
    // A dropped subscription never reaches the deliverer, so the delivery log the app polls would
    // otherwise say "nothing delivered yet" for a webhook that has stopped entirely (issue #643).
    // The reporter writes the `blocked` row the app's own copy promises, throttled so one
    // misconfiguration cannot bury the rest of the log.
    const blockedReporter = createBlockedSubscriptionReporter({ deliveryLog: webhookDeliveryLog });
    sinks.push(
      createWebhookDeliverer({
        targets: webhookConfig.targets,
        resolveTargets: async (driver) => {
          if (driver === undefined) return [];
          const { targets, warnings, blocked } = await loadDatabaseWebhookTargets(
            driver,
            webhookConfig.secrets,
          );
          for (const warning of warnings) {
            if (reported.has(warning)) continue;
            reported.add(warning);
            console.warn(warning);
          }
          blockedReporter.report(blocked);
          return targets;
        },
        ssrfPolicy: { allowPrivate: config.webhooksAllowPrivate },
        deliveryLog: webhookDeliveryLog,
      }),
    );
  }
  // "Send test event" (`W7`, §5.5). It gets its own short-lived deliverer per fire rather than
  // borrowing the pipeline's: the shared one fans an event out to *every* matching subscription,
  // and a test must reach exactly the one the user asked about. Everything that decides an outcome
  // — the matcher, the template engine, the SSRF guard, the delivery log — is the real thing.
  const webhookTest: WebhookTestCapability | undefined =
    config.webhooks && webhookDeliveryLog !== undefined
      ? {
          secrets: webhookConfig.secrets,
          deliver: createWebhookTestFirer({
            deliveryLog: webhookDeliveryLog,
            ssrfPolicy: { allowPrivate: config.webhooksAllowPrivate },
          }),
        }
      : undefined;
  // EI-5 outbound MQTT (opt-in). The publisher is another event sink (events → `…/event/<type>`)
  // AND publishes retained state per generation; enabling it turns the event pipeline on WITHOUT
  // exposing the SSE HTTP endpoint (that stays gated by `config.events`) — per-capability opt-in.
  // The URL is parsed to an endpoint ONCE here (a single validation/throw site), reused for the log.
  const mqttEndpoint = config.mqtt ? parseMqttEndpoint(config.mqttUrl!) : undefined;
  const mqtt = mqttEndpoint ? createMqttPublisherFromConfig(config, mqttEndpoint) : undefined;
  if (mqtt) sinks.push(mqtt);
  const pipeline = config.events || config.mqtt ? createEventPipeline({ sinks }) : undefined;
  // A2: the READ-triggered `lookup.resolved` event. Its own opt-in, never implied by
  // `ITEMGUBBINS_BRIDGE_EVENTS` — it publishes what someone searched for, not an inventory change.
  // It rides the same sinks, so a lookup reaches SSE / webhooks / MQTT exactly like any other
  // event; with no sink configured there is nowhere to publish, so it stays off.
  const lookup: LookupObserver | undefined =
    config.lookupEvents && sinks.length > 0
      ? createLookupObserver({
          deliver: (event) => {
            for (const sink of sinks) {
              try {
                // A sink may be async (the webhook deliverer is). `onLookupResolved` is a
                // synchronous read-path hook with nothing to await into, so the promise is
                // deliberately fire-and-forget — but it still needs its own rejection handler,
                // because this `try/catch` only ever sees a *synchronous* throw. No sink rejects
                // today (each swallows its own errors, as `EventSink` asks), so this is a guard
                // rather than a live fix; nothing enforces that contract, and an unhandled
                // rejection here would end the whole server, not just the delivery.
                const delivery = sink.deliver([event]);
                if (delivery) {
                  void delivery.catch((err: unknown) => {
                    console.error(`Lookup event delivery failed: ${errorDetail(err)}`);
                  });
                }
              } catch (err) {
                console.error(`Lookup event delivery failed: ${errorDetail(err)}`);
              }
            }
          },
          debounceMs: config.lookupEventsDebounceMs,
        })
      : undefined;

  const watcher = createSnapshotWatcher({
    snapshotPath: config.snapshotPath,
    onReload: async (state) => {
      console.log(`Snapshot loaded (generated ${state.snapshotGeneratedAt ?? 'unknown'}).`);
      // The pipeline reads the just-swapped driver (guaranteed live because the watcher awaits
      // this hook) and fans any new events to the sinks. It never throws.
      if (pipeline) await pipeline.onGeneration(state.driver);
      // Publish the retained inventory-state topics for this generation (best-effort; the client
      // buffers while offline). Guarded so an MQTT hiccup never disturbs the data-serving job.
      if (mqtt) {
        try {
          await mqtt.publishState(state.driver, state.snapshotGeneratedAt);
          // A successful reload clears any prior staleness — publish the fresh verdict so a broker
          // /HA that had gone stale flips back (issue #394). Same summariser as `/health`.
          mqtt.publishSnapshotHealth(
            summarizeSnapshotHealth(watcher.getReloadHealth(), config.staleAfterFailures),
          );
        } catch (err) {
          console.error(`MQTT state publish failed: ${errorDetail(err)}`);
        }
      }
    },
    // The count is what distinguishes a caught-mid-write blip from a reload that is genuinely
    // stuck, so it goes in the log line as well as in `/health`. Safe to read here: the watcher
    // binding is assigned before any hook can fire.
    onError: (error) => {
      const health = watcher.getReloadHealth();
      console.error(`Snapshot reload failed (${health.consecutiveFailures} in a row): ${error.message}`);
      // The failure path is the whole point of the separate staleness topic (issue #394): the
      // summary/location state froze at its last good values, so this is the only signal that tells
      // a broker/HA the data has gone stale. Best-effort; never disturbs the retained good data.
      if (mqtt) {
        try {
          mqtt.publishSnapshotHealth(summarizeSnapshotHealth(health, config.staleAfterFailures));
        } catch (err) {
          console.error(`MQTT staleness publish failed: ${errorDetail(err)}`);
        }
      }
    },
  });
  mqtt?.start();
  await watcher.start();

  const rateLimiter = config.rateLimit ? createRateLimiter(config.rateLimit) : undefined;
  // One single-flight shared by BOTH mutating surfaces (writes and push): each is a
  // read-modify-write on the same snapshot, so a write and a push must apply one-at-a-time or one
  // silently drops the other's change (issue #154). See snapshot-io.ts.
  const snapshotMutex = createSnapshotMutex();
  // Writes are off unless explicitly opted in; the executor serialises writes and round-trips
  // each through the §7.3 sync merge (the PWA picks them up on its next sync). See write.ts.
  // They are additionally refused for a raw `.sqlite` source, which has no sync channel to
  // round-trip through (the PWA never reads the exported `.sqlite` back) — see sqlite-source.ts.
  const source = await detectSource(config.snapshotPath);
  const writesEnabled = writesEnabledForSource(config.allowWrites, source);
  const write = writesEnabled
    ? { execute: createWriteExecutor(config.snapshotPath, undefined, snapshotMutex) }
    : undefined;
  // Push ("push to bridge") is an independent opt-in: it MERGES into the served snapshot via the
  // §7.3 reconcile (so a concurrent bridge write is never lost), and is likewise refused for a raw
  // `.sqlite` source (no JSON sync channel). See push.ts.
  const pushEnabled = pushEnabledForSource(config.allowPush, source);
  const push = pushEnabled
    ? {
        ingest: (body: AsyncIterable<Uint8Array>) =>
          ingestSnapshot({
            snapshotPath: config.snapshotPath,
            body,
            maxBytes: config.maxPushBytes,
            mutex: snapshotMutex,
          }),
      }
    : undefined;
  // Home Assistant reads (issue #122) — an independent, outbound-only opt-in: the bridge calls
  // HA, so this opens no port and is unrelated to the data source. Present only when configured;
  // otherwise `/api/v1/scale/*` is a 404. The HA token stays here and is never sent to the PWA.
  // Kept as one object so the URL travels with the client it belongs to — the startup probe below
  // logs that URL, and reaching for the resolved URL there would need an assertion that this
  // narrowing has already done properly.
  const haBaseUrl = await resolveHomeAssistantBaseUrl(config);
  const ha =
    config.homeAssistant && haBaseUrl && config.homeAssistantToken
      ? {
          baseUrl: haBaseUrl,
          client: createHaClient({ baseUrl: haBaseUrl, token: config.homeAssistantToken }),
        }
      : undefined;
  // The live-reading stream (issue #125) travels with the same opt-in and the same client, so
  // "count by weight" can watch a scale settle instead of pulling one reading at a time. It polls
  // Home Assistant only while a client is connected, once per watched entity.
  const scaleStreamHub = ha ? createScaleStreamHub({ readScale: ha.client.readScale }) : undefined;
  const scale = ha ? { client: ha.client, stream: scaleStreamHub } : undefined;

  const server = createBridgeServer({
    getState: () => watcher.getState(),
    // A failed re-hydrate keeps the last good snapshot serving, so `/health` reports the reload
    // tally and drops `ok` once it crosses the configured threshold — a consumer can then degrade
    // instead of trusting stale stock levels (issue #312).
    getSnapshotHealth: () => summarizeSnapshotHealth(watcher.getReloadHealth(), config.staleAfterFailures),
    // Who this bridge is, as opposed to where it answers (issue #672) — see `resolveBridgeIdentity`.
    bridgeId: bridgeId.id,
    rateLimiter,
    allowedOrigins: config.allowedOrigins,
    write,
    push,
    // Present only when events are enabled → `GET /api/v1/events` streams; otherwise a 404.
    events: sseHub,
    scale,
    lookup,
    webhookDeliveries: webhookDeliveryLog,
    webhookTest,
  });
  await new Promise<void>((resolve, reject) => {
    // One-shot on purpose: a failed *bind* must fail startup rather than be logged and shrugged
    // off. Once bound, `attachServerResilience` re-arms a persistent listener in its place —
    // without which the server would spend the rest of its life with no `'error'` listener, and
    // the next accept-time failure would be re-thrown and kill the process (issue #305).
    const onListenError = (err: Error): void => reject(err);
    server.once('error', onListenError);
    server.listen(config.port, config.host, () => {
      // Swapped synchronously inside the bind callback, not after the `await` resolves: detached
      // first (left attached it would still be first to fire on a *later* error, consuming it into
      // an already-settled promise — a silent no-op), then replaced in the same tick, so the bound
      // server is never left without an `'error'` listener even for a microtask.
      server.off('error', onListenError);
      attachServerResilience(server, tracker, onExit);
      resolve();
    });
  });

  if (isLanExposed(config.host)) {
    console.warn(`Bridge bound to ${config.host} — reachable from the LAN (a deliberate exposure choice).`);
  }
  console.log(`itemGubbins bridge listening on http://${config.host}:${config.port}`);
  console.log(
    config.rateLimit
      ? `Rate limit: ${config.rateLimit.capacity} burst, ${config.rateLimit.refillPerSec}/s sustained per client.`
      : 'Rate limit: disabled (deferring to the LAN/firewall).',
  );
  console.log(
    config.allowedOrigins.wildcard
      ? 'CORS: any origin (ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS=*) — a permissive choice; a listed allow-list is safer.'
      : `CORS: allowed browser origins: ${[...config.allowedOrigins.origins].join(', ')} (plus loopback). ` +
          'Set ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS to add your app’s origin.',
  );
  console.log(`Data source: ${source === 'sqlite' ? 'raw .sqlite export' : 'JSON sync snapshot'}.`);
  if (writesEnabled) {
    console.warn(
      'Writes ENABLED (ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on): POST /api/v1/items/{id}/' +
        'adjust-quantity|adjust-gauge|check-out|check-in|transfer-stock can mutate the snapshot. ' +
        'Each write round-trips through the sync merge.',
    );
  } else if (config.allowWrites && source === 'sqlite') {
    console.warn(
      'Writes requested but REFUSED: a raw .sqlite source has no sync channel to round-trip ' +
        'through, so writes would drift. Use a JSON sync snapshot to enable writes. (Read-only.)',
    );
  } else {
    console.log('Writes: disabled (read-only). Set ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on to enable.');
  }
  if (pushEnabled) {
    console.warn(
      'Snapshot push ENABLED (ITEMGUBBINS_BRIDGE_ALLOW_PUSH=on): POST /api/v1/snapshot merges a pushed ' +
        `snapshot into the served one via the sync reconcile (max ${config.maxPushBytes} bytes), so a ` +
        'concurrent write is not lost. The watcher re-hydrates each push.',
    );
  } else if (config.allowPush && source === 'sqlite') {
    console.warn(
      'Snapshot push requested but REFUSED: a raw .sqlite source is not the PWA sync channel, so a ' +
        'push there would not flow into the app. Use a JSON sync snapshot to enable push. (Read-only.)',
    );
  } else {
    console.log('Snapshot push: disabled. Set ITEMGUBBINS_BRIDGE_ALLOW_PUSH=on to enable.');
  }
  if (config.webhooks) {
    console.warn(
      `Webhooks ENABLED (ITEMGUBBINS_BRIDGE_WEBHOOKS=on): ${webhookConfig.targets.length} target(s) from ` +
        'bridge config, plus any subscriptions configured in the app (read from the hydrated ' +
        'snapshot on each generation, so a new one goes live on the next sync). A signed delivery ' +
        'carries an HMAC-SHA256 X-ItemGubbins-Signature; a GET delivery carries none (there is no body ' +
        'to sign).',
    );
    console.log(
      'Webhook delivery log available at GET /api/v1/webhooks/deliveries (same bearer token). ' +
        'It lives in memory and does not survive a restart.',
    );
    console.log(
      'Webhook test fire available at POST /api/v1/webhooks/test (same bearer token). It sends a ' +
        'synthetic event to one subscription through the real matcher, filter and SSRF guard, and ' +
        'records the result in the delivery log.',
    );
    if (config.webhooksAllowPrivate) {
      console.warn(
        'Webhook SSRF guard DISABLED (ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE=on): deliveries to ' +
          'loopback, link-local, private and cloud-metadata addresses are permitted. Only do this ' +
          'if you trust every webhook URL configured in the app — they arrive over sync.',
      );
    } else {
      console.log(
        'Webhook SSRF guard active: deliveries to loopback/link-local/private/metadata addresses ' +
          'are refused. Set ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE=on to allow them (e.g. to reach ' +
          'Home Assistant on your LAN).',
      );
    }
  }
  if (config.lookupEvents && lookup) {
    console.warn(
      'Lookup events ENABLED (ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on): each resolved "where is X?" lookup ' +
        `publishes a read-triggered lookup.resolved event (including the search text) to your ` +
        `configured sinks, debounced to one per ${config.lookupEventsDebounceMs}ms.`,
    );
  } else if (config.lookupEvents) {
    console.warn(
      'Lookup events are on but there is no sink to publish them to — enable the SSE stream, ' +
        'webhooks or MQTT, or nothing will be sent.',
    );
  } else {
    console.log(
      'Lookup events: disabled. Set ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on to publish a lookup.resolved ' +
        'event when a "where is X?" lookup resolves.',
    );
  }
  if (config.events) {
    console.log('Event stream available at GET /api/v1/events (SSE, read-only, same bearer token).');
  } else if (!config.mqtt) {
    console.log(
      'Events/webhooks: disabled. Set ITEMGUBBINS_BRIDGE_EVENTS=on for the SSE stream, or ' +
        'ITEMGUBBINS_BRIDGE_WEBHOOKS=on for outbound webhooks.',
    );
  }
  if (ha) {
    // The HA base URL is safe to log (it is a host the operator typed); the TOKEN never is.
    console.log(
      `Home Assistant reads ENABLED (ITEMGUBBINS_BRIDGE_HA=on): "count by weight" can read a scale ` +
        `entity from ${ha.baseUrl}. Outbound-only and read-only — the bridge cannot ` +
        'call a Home Assistant service.',
    );
    void probeHomeAssistant(ha.client, ha.baseUrl);
  } else if (config.homeAssistant) {
    // Opted in, but there is no address to call — discovery was on and found nothing (it already
    // said so), or discovery is off and the URL was never set.
    console.warn(
      'Home Assistant reads are on but no address is configured: set ITEMGUBBINS_BRIDGE_HA_URL in ' +
        '.env. "count by weight" cannot read a scale entity until it is.',
    );
  } else {
    console.log('Home Assistant reads: disabled. Set ITEMGUBBINS_BRIDGE_HA=on to enable a scale reading.');
  }
  if (mqttEndpoint) {
    // The endpoint label is safe to log (host/port only); the username/password are NEVER logged.
    console.warn(
      `MQTT ENABLED (ITEMGUBBINS_BRIDGE_MQTT=on): publishing state + events to ` +
        `${endpointLabel(mqttEndpoint)} under "${config.mqttPrefix}/". ` +
        (config.mqttDiscovery
          ? `Home Assistant discovery ON (prefix "${config.mqttDiscoveryPrefix}") — HA will auto-create entities.`
          : 'Home Assistant discovery off (set ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY=on to auto-create HA entities).'),
    );
  } else {
    console.log('MQTT publishing: disabled. Set ITEMGUBBINS_BRIDGE_MQTT=on to publish to a broker.');
  }

  const mdns = await maybeStartMdns(config, bridgeId.id);

  const shutdown = (): void => {
    void mdns?.stop();
    mqtt?.stop();
    sseHub?.close();
    scaleStreamHub?.close();
    void watcher.stop();
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { server, watcher, mdns, mqtt };
}

/**
 * Resolve the Home Assistant base URL to call: the operator's explicit `ITEMGUBBINS_BRIDGE_HA_URL`
 * whenever it is set, otherwise — and only when discovery is opted into — the first instance that
 * answers on the LAN (issue #126).
 *
 * Discovery is a convenience, not a trust decision: it supplies an *address*, never a credential.
 * The operator's own long-lived access token is still required, and the bridge's Home Assistant
 * access stays read-only however the address was found. Finding nothing is not fatal — the bridge
 * starts with the scale endpoints unavailable, exactly as it would with no URL configured.
 */
async function resolveHomeAssistantBaseUrl(
  config: Awaited<ReturnType<typeof loadConfig>>,
): Promise<string | undefined> {
  const plan = resolveHaDiscoveryPlan({
    homeAssistant: config.homeAssistant,
    enabled: config.homeAssistantDiscovery,
    configuredUrl: config.homeAssistantUrl,
  });
  if (!plan.discover) {
    if (plan.reason === 'configured') {
      console.log('Home Assistant discovery: skipped — ITEMGUBBINS_BRIDGE_HA_URL is set and always wins.');
    }
    return config.homeAssistantUrl;
  }

  console.log('Home Assistant discovery: looking for an instance on the LAN over mDNS…');
  const found = await discoverHomeAssistant();
  if (found === null) {
    console.warn(
      'Home Assistant discovery: nothing answered on the LAN. Set ITEMGUBBINS_BRIDGE_HA_URL in .env ' +
        'to point at it directly.',
    );
    return undefined;
  }
  // The discovered address is safe to log (it is a LAN host advertising itself); no secret is
  // involved — the access token is still the one the operator configured.
  console.log(`Home Assistant discovered on the LAN: "${found.name}" at ${found.url}.`);
  return found.url;
}

/**
 * Check the configured Home Assistant actually answers, and accepts the token — otherwise a wrong
 * URL or a revoked token stays silent until a user opens the weigh dialog and gets an error there.
 *
 * Deliberately **not awaited**: it is diagnostics, not a precondition. Home Assistant may well be
 * still booting alongside the bridge, and a bridge whose *other* capabilities are fine must not
 * wait on it — nor fail to start because of it. So this is fired after `listen`, and every outcome
 * is a log line. The base URL is safe to log; the token never appears here (or in `HaError`).
 */
async function probeHomeAssistant(client: HaClient, baseUrl: string): Promise<void> {
  try {
    await client.probe();
    console.log(`Home Assistant reachable at ${baseUrl} and the access token was accepted.`);
  } catch (err) {
    const code = err instanceof HaError ? err.code : undefined;
    if (code === 'home_assistant_unauthorised') {
      console.warn(
        `Home Assistant at ${baseUrl} REJECTED the access token — check ITEMGUBBINS_BRIDGE_HA_TOKEN ` +
          '(Profile → Security → Long-lived access tokens). Reading a scale will fail until it is fixed.',
      );
    } else if (code === 'home_assistant_unreachable') {
      console.warn(
        `Home Assistant at ${baseUrl} could not be reached — check ITEMGUBBINS_BRIDGE_HA_URL and that ` +
          'Home Assistant is running. Reading a scale will fail until it is reachable.',
      );
    } else {
      console.warn(`Home Assistant at ${baseUrl} did not answer as expected. Reading a scale may fail.`);
    }
  }
}

/** Build the MQTT publisher from config + the already-parsed broker endpoint. */
function createMqttPublisherFromConfig(config: BridgeConfig, endpoint: MqttEndpoint): MqttPublisher {
  return createMqttPublisher({
    retainedStore: createRetainedLocationsStore(config),
    endpoint,
    clientId: config.mqttClientId,
    ...(config.mqttUsername !== undefined ? { username: config.mqttUsername } : {}),
    ...(config.mqttPassword !== undefined ? { password: config.mqttPassword } : {}),
    prefix: config.mqttPrefix,
    discovery: config.mqttDiscovery,
    discoveryPrefix: config.mqttDiscoveryPrefix,
    version: BRIDGE_VERSION,
  });
}

/**
 * The file-backed memory of which retained topics this bridge has published (issue #565).
 *
 * The impure half of `mqtt/retained-locations.ts`, here with the composition root's other `node:`
 * wiring. Every filesystem failure is swallowed into "there is no record" / "it was not written":
 * the record makes a *removal* reach the broker, and a bridge that cannot keep it must still
 * publish. What it costs when it cannot be written is exactly the old behaviour — a location
 * deleted while the bridge was stopped is not retracted — announced once so the operator can point
 * `ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE` somewhere writable.
 *
 * The write goes to a sibling temp file and is renamed over the target, as the snapshot writes do
 * (`snapshot-io.ts`). A record truncated by a crash or a full disk parses to nothing, and losing the
 * whole memory is far worse than losing one generation of it — a rename keeps the previous record
 * intact until a complete one is ready to replace it.
 *
 * Mode `0o600` for tidiness rather than secrecy: the record holds location ids and topic prefixes,
 * both already on the wire.
 */
function createRetainedLocationsStore(config: BridgeConfig): RetainedLocationsStore {
  const filePath = config.mqttStateFile ?? DEFAULT_MQTT_STATE_FILE;
  let warned = false;
  return {
    load: () => {
      try {
        return parseRetainedLocations(readFileSync(filePath, 'utf8'));
      } catch {
        return undefined; // absent (the first ever start), unreadable, a directory.
      }
    },
    save: (record) => {
      const tempPath = `${filePath}.tmp`;
      try {
        writeFileSync(tempPath, serialiseRetainedLocations(record), { encoding: 'utf8', mode: 0o600 });
        renameSync(tempPath, filePath);
      } catch {
        // A temp file left by a failed write would otherwise sit beside the record for good.
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // Nothing further to try: the warning below already tells the operator the path is a problem.
        }
        if (warned) return;
        warned = true;
        console.warn(
          `MQTT: could not save ${filePath}, so a location deleted while this bridge is stopped will ` +
            'keep its retained topic and Home Assistant entity. Set ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE to ' +
            'a writable path.',
        );
      }
    },
  };
}

/**
 * Start the mDNS advertiser when the operator opted in *and* the bridge is actually
 * LAN-exposed (advertising a loopback bind is pointless). Best-effort and read-only — the
 * advertisement carries no secret, and a failure here never affects the HTTP server.
 */
async function maybeStartMdns(
  config: Awaited<ReturnType<typeof loadConfig>>,
  bridgeId: string,
): Promise<MdnsAdvertiser | undefined> {
  const plan = resolveMdnsPlan({ enabled: config.mdns, host: config.host });
  if (!plan.advertise) {
    if (config.mdns && plan.reason === 'loopback') {
      console.log('mDNS: requested but skipped (bridge is loopback-only — nothing to discover).');
    }
    return undefined;
  }

  const address = pickAdvertisedAddress(os.networkInterfaces(), config.host);
  if (address === null) {
    console.warn('mDNS: no routable IPv4 address found to advertise — skipping.');
    return undefined;
  }

  const advertiser = createMdnsAdvertiser({
    instanceName: config.mdnsInstanceName,
    hostLabel: sanitizeHostLabel(os.hostname()),
    port: config.port,
    address,
    // The id rides along so a discovering consumer can recognise this bridge before it holds a
    // token to call `/health` with — the whole point of issue #672.
    txt: { serverVersion: BRIDGE_VERSION, bridgeId },
  });
  await advertiser.start();
  return advertiser;
}

/**
 * Resolve this bridge's stable identity and say, once, where it came from.
 *
 * The impure half of `bridge-id.ts` lives here with the rest of the composition root's `node:`
 * wiring: a one-line text file, `crypto.randomUUID()` and the host's name. Every filesystem failure
 * is swallowed into "there is no persisted id" / "it was not written" — the identity is a
 * convenience for consumers and must never stop the bridge serving — and `resolveBridgeId` then
 * degrades to a *stable* derived value rather than a random one it could not remember.
 *
 * The file's mode is `0o600` for tidiness rather than secrecy: the id is not a credential, and it
 * is advertised over mDNS regardless.
 */
function resolveBridgeIdentity(config: BridgeConfig): ResolvedBridgeId {
  const filePath = config.bridgeIdFile ?? DEFAULT_BRIDGE_ID_FILE;
  const resolved = resolveBridgeId(config.bridgeId, config.port, {
    readPersisted: () => {
      try {
        return parseBridgeId(readFileSync(filePath, 'utf8'));
      } catch {
        return undefined; // absent, unreadable, a directory — all "no persisted id".
      }
    },
    persist: (id) => {
      try {
        writeFileSync(filePath, `${id}\n`, { encoding: 'utf8', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    },
    mint: () => randomUUID(),
    hostname: () => os.hostname(),
    warn: (message) => console.warn(message),
  });

  console.log(
    `Bridge identity: ${resolved.id} (${BRIDGE_ID_SOURCE_LABELS[resolved.source]}). Consumers use ` +
      'this to recognise the bridge after its address changes.',
  );
  return resolved;
}

/** How each resolution route is described in the startup log. */
const BRIDGE_ID_SOURCE_LABELS: Readonly<Record<ResolvedBridgeId['source'], string>> = {
  configured: 'set by ITEMGUBBINS_BRIDGE_ID',
  persisted: 'remembered from a previous start',
  minted: 'newly minted and saved',
  derived: 'derived from this machine — see the warning above',
};

/** The operator-supplied half of the webhook configuration: file/env targets plus named secrets. */
interface WebhookFileConfig {
  readonly targets: readonly WebhookTarget[];
  readonly secrets: WebhookSecrets;
}

/**
 * Load the operator's webhook config from the inline env JSON (`ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS`,
 * which wins for targets) and/or the git-ignored file (`ITEMGUBBINS_BRIDGE_WEBHOOKS_FILE`, default
 * `webhooks.json`).
 *
 * Two things come out of it. The **targets** are the EI-1 operator-configured destinations, still
 * fully supported alongside the app's synced subscriptions. The **secrets** are the named values a
 * subscription's `secret_ref` resolves against — the recommended way to sign an app-configured
 * webhook (plan §6.1), because the value stays here and never enters the database, and therefore
 * never reaches the sync artefact or a backup.
 *
 * Secrets merge across both sources (env over file) rather than the env replacing the file
 * wholesale: an operator keeping most secrets in `webhooks.json` while overriding one from the
 * environment is a reasonable thing to do, and silently dropping the rest would break signing in a
 * way that is very hard to see.
 *
 * A missing file is **not** an error — the app's subscriptions may be the only source of targets,
 * which is the expected setup for a user who never touches bridge config. Best-effort throughout: a
 * malformed list logs a **secret-free** message and yields nothing rather than aborting startup.
 * The file's contents are never logged (they carry secrets).
 */
function loadWebhookConfig(config: BridgeConfig): WebhookFileConfig {
  let targets: readonly WebhookTarget[] = [];
  let secrets: WebhookSecrets = {};

  // Default to `webhooks.json` in the bridge package (resolved from this module, not the cwd),
  // so it always lands in the git-ignored `bridge/webhooks.json` — never somewhere committable —
  // regardless of the directory the bridge is launched from. An explicit file path is honoured as-is.
  const file =
    config.webhooksFile !== undefined
      ? path.resolve(config.webhooksFile)
      : fileURLToPath(new URL('../webhooks.json', import.meta.url));

  let fileValue: unknown;
  try {
    fileValue = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fileValue = undefined; // absent or unreadable — fine; the app's subscriptions may be the source
  }

  if (fileValue !== undefined) {
    // Only when the env value is absent: with it set, the file's targets are overridden below, and
    // complaining about a stale file whose targets were never going to be used sends the operator
    // to debug a problem that does not exist. The file's *secrets* are still read either way.
    if (config.webhooksInline === undefined) {
      try {
        targets = parseWebhookTargets(fileValue);
      } catch (err) {
        console.error(
          `Failed to load webhook targets from ${file}: ${errorMessage(err)}. ` +
            'Its targets will not be used.',
        );
      }
    }
    try {
      const block =
        typeof fileValue === 'object' && fileValue !== null && !Array.isArray(fileValue)
          ? (fileValue as Record<string, unknown>).secrets
          : undefined;
      secrets = parseWebhookSecrets(block);
    } catch (err) {
      console.error(`Failed to load webhook secrets from ${file}: ${errorMessage(err)}.`);
    }
  }

  if (config.webhooksInline !== undefined) {
    try {
      targets = parseWebhookTargets(JSON.parse(config.webhooksInline));
    } catch (err) {
      console.error(
        `Failed to parse ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS: ${errorMessage(err)}. Its targets will not be used.`,
      );
    }
  }

  if (config.webhooksSecretsInline !== undefined) {
    try {
      secrets = { ...secrets, ...parseWebhookSecrets(JSON.parse(config.webhooksSecretsInline)) };
    } catch (err) {
      console.error(`Failed to parse ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS: ${errorMessage(err)}.`);
    }
  }

  return { targets, secrets };
}

startBridge().catch((error: unknown) => {
  console.error(`Bridge failed to start: ${errorDetail(error)}`);
  process.exitCode = 1;
});
