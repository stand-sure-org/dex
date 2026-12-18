/**
 * Records every HTTP request to GitHub or Shortcut, so a test can prove that
 * none was made. Each trapped request gets a 599 reply.
 */

import nock from "nock";

const TRAPPED_HOSTS = [
  "https://api.github.com",
  "https://api.app.shortcut.com",
];
const METHODS = ["get", "post", "put", "patch", "delete"] as const;

export interface HttpTrap {
  /** "METHOD host/path" for every request made since the trap was set */
  calls: string[];
}

/**
 * Set a trap on the GitHub and Shortcut APIs. Call cleanupGitHubMock()
 * (nock.cleanAll) in afterEach to remove it.
 */
export function trapHttp(): HttpTrap {
  const trap: HttpTrap = { calls: [] };
  for (const host of TRAPPED_HOSTS) {
    const scope = nock(host).persist();
    for (const method of METHODS) {
      scope[method](/.*/).reply(function (uri) {
        trap.calls.push(`${method.toUpperCase()} ${host}${uri}`);
        return [599, { message: "trapped by test" }];
      });
    }
  }
  return trap;
}
