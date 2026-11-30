export function setHostMeter(handler: (action: string, input: Record<string, unknown>) => unknown): void;
export function meteredStream(base: any, owner: any, usingOAuth: (model: any) => boolean): any;
export function attachChildSession(session: any, launch: any, runtime: any): void;
export function watchdogStream(ctx: any, base: any): any;
import type { SettingsManager } from "@earendil-works/pi-coding-agent";

export function limitCacheWarmingMode(settingsManager: SettingsManager, maximumMode: "streaming" | "off"): void;
