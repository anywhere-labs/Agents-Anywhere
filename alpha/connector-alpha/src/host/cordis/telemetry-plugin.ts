/**
 * `TelemetryService`: Cordis v4 service owning `TelemetryReporter`.
 *
 * Subscribes to `hostBus.on("settings:changed")` so disabling telemetry
 * clears any buffered events automatically, and flushes/stops cleanly on
 * Fiber teardown.
 */

import { Context, Service, type Disposable } from "cordis";

import {
  TelemetryReporter,
  isTelemetryDisabledByEnv,
  type TelemetryReporterOptions,
} from "../../runtime/telemetry/telemetry-reporter.js";
import "./host-bus.js";

export interface TelemetryServiceConfig {
  readonly reporterOptions: TelemetryReporterOptions;
}

export class TelemetryService extends Service {
  static readonly name = "telemetry";
  static readonly inject = ["hostBus"] as const;

  readonly reporter: TelemetryReporter;

  private readonly isEnabled: () => boolean;

  constructor(ctx: Context, config: TelemetryServiceConfig) {
    super(ctx, "telemetry");
    this.isEnabled = config.reporterOptions.isEnabled;
    this.reporter = new TelemetryReporter(config.reporterOptions);
  }

  [Service.init](): Disposable<Promise<void>> {
    this.ctx.hostBus.on("settings:changed", (changed) => {
      if (
        changed.telemetryEnabledChanged &&
        (!this.isEnabled() || isTelemetryDisabledByEnv(process.env))
      ) {
        this.reporter.clearBuffer();
      }
    });

    return async () => {
      await this.reporter.stop().catch(() => undefined);
    };
  }

  start(): void {
    this.reporter.start();
  }
}

declare module "cordis" {
  interface Context {
    telemetry: TelemetryService;
  }
}
