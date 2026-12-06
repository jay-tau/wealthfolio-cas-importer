import type { AddonContext } from "@wealthfolio/addon-sdk";

/** Logs rejections that escape work launched by synchronous callbacks. The work handles expected failures. */
export function start(logger: AddonContext["api"]["logger"], work: Promise<unknown>) {
  work.catch((e: unknown) => logger.error(`Unexpected failure: ${String(e)}`));
}

/** The iframe bridge returns a promise for invalidation even though the SDK declares it as void. */
export function invalidateQueries(api: AddonContext["api"], key: string) {
  start(api.logger, Promise.resolve(api.query.invalidateQueries([key])));
}
